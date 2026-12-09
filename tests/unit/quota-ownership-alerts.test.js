import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), settings: vi.fn(), connection: vi.fn(), connections: vi.fn(), keys: vi.fn(),
  meta: new Map(), snapshot: vi.fn(), usage: vi.fn(), usageRows: vi.fn(),
}));
vi.mock("undici", () => ({ fetch: mocks.fetch }));
vi.mock("@/lib/db/repos/settingsRepo.js", () => ({ getSettings: mocks.settings }));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({ getProviderConnectionById: mocks.connection, getProviderConnections: mocks.connections }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeys: mocks.keys }));
vi.mock("@/lib/db/driver.js", () => ({ getAdapter: async () => ({
  get: (_sql, [key]) => mocks.meta.has(key) ? { value: mocks.meta.get(key) } : null,
  run: (_sql, [key, value]) => mocks.meta.set(key, value),
  transaction: fn => fn(),
}) }));
vi.mock("@/sse/local/quotaRouting.js", () => ({ loadCodexQuotaSnapshot: mocks.snapshot }));
vi.mock("@/lib/providerUsage.js", () => ({ loadConnectionUsage: mocks.usage, supportsConnectionUsage: () => true }));
vi.mock("@/lib/db/repos/usageRepo.js", () => ({
  getActiveRequests: async () => ({ activeRequests: [] }),
  getCodexQuotaUsageBatches: mocks.usageRows,
}));

import { buildCodexQuotaSummary } from "@/lib/local/codexQuotaSummary.js";
import { loadCodexQuotaSummary } from "@/lib/local/loadCodexQuotaSummary.js";
import { getCodexQuotaEstimateStatus, runScheduledCodexQuotaEstimate, startCodexQuotaEstimateUpdate } from "@/lib/local/loadCodexQuotaEstimates.js";
import { GET as getEstimateStatus, PATCH as saveEstimateSchedule, POST as triggerEstimate } from "@/app/api/usage/codex-estimates/route.js";
import { GET as getDashboardSummary } from "@/app/api/usage/codex-summary/route.js";
import { getCodexTotalQuotaAlerts, notifyCodexQuotaSummary } from "@/lib/alerts/codexQuota.js";
import { getAccountAlerts, notifyAccountUsage, checkAccountAlerts } from "@/lib/alerts/monitor.js";
import { notifyRequestError, queueAlert } from "@/lib/alerts/wecom.js";
import { ALERT_DEFAULTS, ALERT_TYPES } from "@/lib/alerts/config.js";
import { isCodexPoolQuotaLow } from "@/sse/local/quotaModelSwitch.js";

const config = { ...ALERT_DEFAULTS, enabled: true, webhookUrl: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test", codexQuotaMode: "total" };
const onlyType = type => ({ ...config, codexQuotaMode: "account", ...Object.fromEntries(ALERT_TYPES.map(item => [`${item}Enabled`, item === type])) });
const account = (id, extra = {}) => ({ id, name: id, provider: "codex", authType: "oauth", isActive: true, ...extra });
const shared = account("shared");
const alice = account("alice-account", { exclusiveApiKeyIds: ["alice-key", "bob-key", "duplicate-key"] });
const bob = account("bob-account", { exclusiveApiKeyId: "bob-key" });
const usage = (session = 100, weekly = 100, plan = "plus") => ({ plan, quotas: {
  session: { used: 100 - session, total: 100, windowSeconds: 18000 },
  weekly: { used: 100 - weekly, total: 100, windowSeconds: 604800 },
} });
const summary = pairs => buildCodexQuotaSummary(pairs.map(([connection]) => connection), new Map(pairs.map(([connection, data]) => [connection.id, data])));
const payloads = () => mocks.fetch.mock.calls.map(([, init]) => JSON.parse(init.body));
async function flushAlerts() {
  await globalThis._codexTotalQuotaAlerts.pending;
  await globalThis._wecomAlerts.pending;
}

beforeEach(async () => {
  await flushAlerts();
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-20T00:00:00Z"));
  mocks.meta.clear();
  mocks.settings.mockResolvedValue({ wecomAlerts: config });
  mocks.connection.mockImplementation(async id => [shared, alice, bob].find(item => item.id === id));
  mocks.connections.mockResolvedValue([shared, alice, bob]);
  mocks.keys.mockResolvedValue([
    { id: "alice-key", name: "Alice.User", isActive: true },
    { id: "bob-key", name: "Bob.User", isActive: false },
    { id: "duplicate-key", name: "Alice.User", isActive: true },
  ]);
  mocks.snapshot.mockResolvedValue(usage());
  mocks.usage.mockResolvedValue(usage());
  mocks.usageRows.mockReturnValue([]);
  mocks.fetch.mockImplementation(async () => {
    // Keep the sender's rate limiter out of these mocked transport tests.
    vi.setSystemTime(Date.now() + 5000);
    return { ok: true, json: async () => ({ errcode: 0 }) };
  });
});
afterEach(() => vi.useRealTimers());

describe("quota ownership summaries", () => {
  it("separates shared plans and individual dedicated accounts, including legacy bindings", () => {
    const result = summary([[shared, usage(80)], [alice, usage(0)], [bob, usage(20)]]);
    expect(result).toMatchObject({ accountCount: 3, sharedAccountCount: 1, dedicatedAccountCount: 2 });
    expect(result.groups).toHaveLength(3);
    expect(result.groups.find(group => group.scope === "shared")).toMatchObject({ accountCount: 1, session: { remainingPercent: 80 } });
    expect(result.groups.filter(group => group.scope === "dedicated").map(group => group.session.remainingPercent)).toEqual([0, 20]);
  });

  it("averages only shared accounts within each plan and excludes disabled accounts", () => {
    const result = summary([[shared, usage(0)], [account("shared-2"), usage(100)], [account("pro"), usage(25, 25, "pro")],
      [alice, usage(0)], [account("disabled", { isActive: false }), usage(0)]]);
    expect(result.sharedAccountCount).toBe(3);
    expect(result.groups.find(group => group.key === "shared:plus").session.remainingPercent).toBe(50);
    expect(result.groups.find(group => group.key === "shared:pro").session.remainingPercent).toBe(25);
  });

  it("keeps missing owners dedicated and restores sharing only after clearing bindings", () => {
    const missing = account("missing", { exclusiveApiKeyIds: ["deleted-key"] });
    expect(summary([[missing, usage()]]).sharedAccountCount).toBe(0);
    expect(summary([[{ ...missing, exclusiveApiKeyIds: [], exclusiveApiKeyId: "old-key" }, usage()]]).sharedAccountCount).toBe(1);
  });

  it("loads owner names without exposing credentials or API Key values", async () => {
    mocks.connections.mockResolvedValue([{ ...alice, accessToken: "private-token", refreshToken: "private-refresh" }]);
    const result = await loadCodexQuotaSummary({ force: true });
    expect(result.groups[0].exclusiveApiKeyNames).toEqual(["Alice.User", "Bob.User（已停用）", "Alice.User"]);
    expect(JSON.stringify(result)).not.toMatch(/private-token|private-refresh|accessToken/);
    expect(mocks.snapshot).toHaveBeenCalledWith(expect.any(Object), { force: true });
  });

  it("answers the dashboard immediately when all accounts are dedicated, even on manual refresh", async () => {
    mocks.connections.mockResolvedValue([alice, bob]);
    const result = await getDashboardSummary(new Request("http://localhost/api/usage/codex-summary?force=1"));
    expect(result.ok).toBe(true);
    expect(await result.json()).toMatchObject({ sharedAccountCount: 0, groups: [] });
    expect(mocks.snapshot).not.toHaveBeenCalled();
    expect(mocks.usageRows).not.toHaveBeenCalled();
    expect(mocks.keys).not.toHaveBeenCalled();
  });

  it("reads saved estimates without scanning history when the dashboard refreshes", async () => {
    const request = () => getDashboardSummary(new Request("http://localhost/api/usage/codex-summary?force=1"));
    expect((await (await request()).json()).groups).toMatchObject([{ scope: "shared", accountCount: 1 }]);
    expect(mocks.snapshot).toHaveBeenCalledExactlyOnceWith(shared, { force: true });
    expect(mocks.usageRows).not.toHaveBeenCalled();
    expect(await (await getEstimateStatus()).json()).toMatchObject({ running: false, snapshot: null, intervalHours: 0 });
    expect(mocks.usageRows).not.toHaveBeenCalled();
  });

  it("keeps the previous result until a single manual job finishes", async () => {
    await startCodexQuotaEstimateUpdate();
    const previous = (await getCodexQuotaEstimateStatus()).snapshot;
    const gate = Promise.withResolvers();
    mocks.usageRows.mockReturnValueOnce((async function* () { await gate.promise; yield []; })());
    const post = () => triggerEstimate(new Request("http://localhost/api/usage/codex-estimates", {
      method: "POST", headers: { "Content-Type": "application/json" },
    }));
    try {
      const response = await post();
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({ running: true, snapshot: previous });
      expect((await (await post()).json()).snapshot).toEqual(previous);
      expect(mocks.usageRows).toHaveBeenCalledTimes(2);
      expect(mocks.usageRows).toHaveBeenLastCalledWith([shared.id, alice.id, bob.id], expect.any(Number));
      expect(mocks.snapshot).not.toHaveBeenCalled();
    } finally {
      const done = startCodexQuotaEstimateUpdate();
      gate.resolve();
      await done;
    }
    expect(await getCodexQuotaEstimateStatus()).toMatchObject({
      running: false, snapshot: { revision: previous.revision + 1 },
    });
  });

  it("runs the saved schedule only when due and keeps it independent of page requests", async () => {
    const patch = intervalHours => saveEstimateSchedule(new Request("http://localhost/api/usage/codex-estimates", {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ intervalHours }),
    }));
    const hour = 60 * 60 * 1000;
    const now = Date.now();
    expect((await patch(5)).status).toBe(400);
    expect(await (await patch(6)).json()).toMatchObject({ intervalHours: 6, nextRunAt: now + 6 * hour });
    expect(await runScheduledCodexQuotaEstimate(now + 6 * hour - 1)).toBe(false);
    expect(mocks.usageRows).not.toHaveBeenCalled();
    expect(await runScheduledCodexQuotaEstimate(now + 6 * hour)).toBe(true);
    expect(mocks.usageRows).toHaveBeenCalledTimes(1);
    expect(await (await getEstimateStatus()).json()).toMatchObject({
      snapshot: { revision: 1 }, intervalHours: 6, nextRunAt: now + 12 * hour,
    });
    expect(await (await patch(0)).json()).toMatchObject({ intervalHours: 0, nextRunAt: null });
    expect(await runScheduledCodexQuotaEstimate(now + 24 * hour)).toBe(false);
    expect(mocks.usageRows).toHaveBeenCalledTimes(1);
  });

  it("persists the failure and retains the last complete snapshot", async () => {
    await startCodexQuotaEstimateUpdate();
    const previous = (await getCodexQuotaEstimateStatus()).snapshot;
    mocks.usageRows.mockImplementationOnce(() => { throw new Error("read failed"); });
    expect(await startCodexQuotaEstimateUpdate()).toBe(false);
    expect(await (await getEstimateStatus()).json()).toMatchObject({
      running: false, lastError: expect.stringContaining("估算失败"), snapshot: previous,
    });
  });

  it("preserves model-switch calculations for the selected shared or dedicated pool", () => {
    const snapshots = new Map([[shared.id, usage(5)], [alice.id, usage(80)]]);
    const policy = { quotaModelSwitch: true, quotaUsedPercent: 90 };
    expect(isCodexPoolQuotaLow([shared], snapshots, policy)).toBe(true);
    expect(isCodexPoolQuotaLow([alice], snapshots, policy)).toBe(false);
  });
});

describe("isolated quota alerts", () => {
  it.each([
    [80, 0, "dedicated-quota:alice-account", "专用"],
    [0, 80, "shared-quota:plus", "共享"],
  ])("shared %s and dedicated %s trigger only the affected pool", (sharedRemaining, dedicatedRemaining, key, label) => {
    const alerts = getCodexTotalQuotaAlerts(summary([[shared, usage(sharedRemaining)], [alice, usage(dedicatedRemaining)]]), config);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].key).toContain(key);
    expect(alerts[0].content).toContain(label);
  });

  it("does not let unknown dedicated plans block shared or other dedicated alerts", () => {
    const alerts = getCodexTotalQuotaAlerts(summary([[shared, usage(0)], [alice, null], [bob, usage(0)]]), config);
    expect(alerts).toHaveLength(2);
    expect(alerts.map(item => item.groupKey)).toEqual(["shared:plus", "dedicated:bob-account"]);
  });

  it("keeps unknown shared plans from producing a misleading shared total", () => {
    const alerts = getCodexTotalQuotaAlerts(summary([[shared, usage(0)], [account("unknown"), null], [alice, usage(0)]]), config);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].connectionId).toBe(alice.id);
  });

  it("skips incomplete or expired windows while preserving other windows", () => {
    const incomplete = usage(0, 0);
    incomplete.quotas.session.resetAt = new Date(Date.now() - 1).toISOString();
    const alerts = getCodexTotalQuotaAlerts(summary([[shared, incomplete]]), config);
    expect(alerts[0].periods.map(item => item.period)).toEqual(["weekly"]);
  });

  it.each([
    [4, 73, "5 小时额度即将用尽：剩余 4.0%", "每周额度：剩余 73.0%"],
    [68, 4, "5 小时额度：剩余 68.0%", "每周额度即将用尽：剩余 4.0%"],
  ])("includes both balances and resets for session %i and weekly %i remaining", async (session, weekly, sessionLine, weeklyLine) => {
    const data = usage(session, weekly);
    data.quotas.session.resetAt = "2030-01-01T18:30:00Z";
    data.quotas.weekly.resetAt = "2030-01-07T20:45:00Z";
    await notifyCodexQuotaSummary(summary([[alice, data]]), { ...config, quotaPercent: 5 });
    expect(payloads()).toHaveLength(1);
    const { content } = payloads()[0].text;
    expect(content).toContain(sessionLine);
    expect(content).toContain(weeklyLine);
    expect(content).toContain("5 小时额度重置时间：2030/1/2 02:30:00");
    expect(content).toContain("每周额度重置时间：2030/1/8 04:45:00");
    expect(content).not.toContain("（北京时间）");
  });

  it("only alerts weekly once when the session quota shares the weekly window", () => {
    const data = usage(0, 0);
    data.quotas.session.sharedWith = "weekly";
    data.quotas.session.resetAt = data.quotas.weekly.resetAt = "2030-01-07T20:45:00Z";
    const alerts = getCodexTotalQuotaAlerts(summary([[alice, data]]), config);
    expect(alerts[0].periods.map(item => item.period)).toEqual(["weekly"]);
    expect(alerts[0].content).not.toContain("5 小时额度");
    expect(alerts[0].content.match(/重置时间/g)).toHaveLength(1);
    expect(alerts[0].content).toContain("每周额度重置时间：2030/1/8 04:45:00");
  });

  it("mentions every bound UserID once, including disabled keys, without sharing recipients", async () => {
    await notifyCodexQuotaSummary(summary([[shared, usage(0, 0)], [alice, usage(0, 0)], [bob, usage(0, 0)]]), config);
    expect(payloads()).toHaveLength(3);
    expect(payloads()[0].text).not.toHaveProperty("mentioned_list");
    expect(payloads()[1].text.mentioned_list).toEqual(["Alice.User", "Bob.User"]);
    expect(payloads()[2].text.mentioned_list).toEqual(["Bob.User"]);
    expect(payloads()[0].text.content).not.toContain("@Alice.User");
    expect(payloads()[1].text.content).toContain("额度归属：专用（@Alice.User、@Bob.User）");
    expect(payloads()[1].text.content).not.toContain("自动切换");
    await notifyCodexQuotaSummary(summary([[shared, usage(0, 0)], [alice, usage(0, 0)], [bob, usage(0, 0)]]), config);
    expect(payloads()).toHaveLength(3);
  });

  it("shows the confirmed Chinese UserID with @ while sending the unprefixed recipient ID", async () => {
    mocks.keys.mockResolvedValue([
      { id: "alice-key", name: " 陶俊帆 " },
      { id: "duplicate-key", name: "陶俊帆" },
    ]);
    await notifyCodexQuotaSummary(summary([[alice, usage(10)]]), config);
    expect(payloads()[0].text.mentioned_list).toEqual(["陶俊帆"]);
    expect(payloads()[0].text.content).toContain("额度归属：专用（@陶俊帆）");
  });

  it("sends separate session and weekly reset times in Beijing time with mentions and the model target", async () => {
    mocks.settings.mockResolvedValue({ wecomAlerts: config, localCodexRouting: { quotaModelSwitch: true } });
    mocks.keys.mockResolvedValue([{ id: "alice-key", name: "陶俊帆" }]);
    const data = usage(10, 0);
    data.quotas.session.resetAt = "2030-01-01T18:30:00Z";
    data.quotas.weekly.resetAt = "2030-01-07T20:45:00Z";
    await notifyCodexQuotaSummary(summary([[alice, data]]), config);
    const payload = payloads()[0].text;
    expect(payload.mentioned_list).toEqual(["陶俊帆"]);
    expect(payload.content).toContain("额度归属：专用（@陶俊帆）");
    expect(payload.content).toContain("自动切换模型：gpt-6-luna");
    expect(payload.content).toContain("5 小时额度重置时间：2030/1/2 02:30:00");
    expect(payload.content).toContain("每周额度重置时间：2030/1/8 04:45:00");
    expect(payload.content).toContain("提醒阈值");
    expect(Buffer.byteLength(payload.content, "utf8")).toBeLessThanOrEqual(2048);
  });

  it("reports the earliest and latest shared reset without including dedicated or disabled accounts", () => {
    const first = usage(5), last = usage(5), dedicated = usage(5);
    first.quotas.session.resetAt = "2030-01-02T08:00:00+08:00";
    last.quotas.session.resetAt = "2030-01-02T03:00:00Z";
    dedicated.quotas.session.resetAt = "2030-01-01T00:00:00Z";
    const result = summary([[shared, last], [account("shared-2"), first], [alice, dedicated],
      [account("disabled", { isActive: false }), dedicated]]);
    expect(result.groups.find(group => group.scope === "shared").session).toMatchObject({
      accountCount: 2, knownResetAccounts: 2,
      earliestResetAt: "2030-01-02T00:00:00.000Z", latestResetAt: "2030-01-02T03:00:00.000Z",
    });
    const alert = getCodexTotalQuotaAlerts(result, config).find(item => !item.connectionId);
    expect(alert.content).toContain("5 小时额度重置时间：最早 2030/1/2 08:00:00，最晚 2030/1/2 11:00:00");
    expect(alert.content).not.toContain("2030/1/1");
  });

  it("shows one reset time when every shared account resets together", () => {
    const data = usage(10);
    data.quotas.session.resetAt = "2030-01-02T00:00:00Z";
    data.quotas.weekly.resetAt = "2030-01-07T20:45:00Z";
    const result = summary([[shared, data], [account("shared-2"), data]]);
    expect(result.groups[0].session.knownResetAccounts).toBe(2);
    const [alert] = getCodexTotalQuotaAlerts(result, config);
    expect(alert.content).toContain("5 小时额度重置时间：2030/1/2 08:00:00");
    expect(alert.content).not.toMatch(/最早|最晚|未知/);
  });

  it.each([undefined, null, "invalid-date"])("marks unavailable reset time %s as unknown without suppressing the quota alert", resetAt => {
    const data = usage(0);
    data.quotas.session.resetAt = resetAt;
    const result = summary([[alice, data]]);
    expect(result.groups[0].session).toMatchObject({ knownResetAccounts: 0, earliestResetAt: null, latestResetAt: null });
    const [alert] = getCodexTotalQuotaAlerts(result, config);
    expect(alert.content).toContain("5 小时额度重置时间：未知（上游未提供有效时间）");
    expect(alert.content).not.toMatch(/Invalid Date|1970/);
  });

  it("labels incomplete shared reset information as known times with the missing account count", () => {
    const data = usage(5);
    data.quotas.session.resetAt = "2030-01-02T00:00:00Z";
    const [alert] = getCodexTotalQuotaAlerts(summary([[shared, data], [account("shared-2"), usage(5)]]), config);
    expect(alert.content).toContain("5 小时额度已知重置时间：2030/1/2 08:00:00；另 1 个账号重置时间未知");
  });

  it("shows the other balance as unknown when its snapshot has expired", () => {
    const data = usage(0, 0);
    data.quotas.session.resetAt = new Date(Date.now() - 1000).toISOString();
    data.quotas.weekly.resetAt = "2030-01-07T20:45:00Z";
    const result = summary([[alice, data]]);
    expect(result.groups[0].session.knownResetAccounts).toBe(0);
    const [alert] = getCodexTotalQuotaAlerts(result, config);
    expect(alert.content).toContain("5 小时额度：剩余未知");
    expect(alert.content).toContain("5 小时额度重置时间：未知");
    expect(alert.content).toContain("每周额度重置时间：2030/1/8 04:45:00");
  });

  it("does not report a partially known weekly balance as the shared pool total", () => {
    const missing = usage(4);
    missing.quotas.weekly.used = null;
    const [alert] = getCodexTotalQuotaAlerts(summary([[shared, usage(4, 70)], [account("shared-2"), missing]]), config);
    expect(alert.periods.map(item => item.period)).toEqual(["session"]);
    expect(alert.content).toContain("每周额度：剩余未知（已获取 1 / 2 个账号的额度）");
  });

  it("includes the saved model and routing threshold for both shared and dedicated quota alerts", async () => {
    mocks.settings.mockResolvedValue({ wecomAlerts: config, localCodexRouting: {
      quotaModelSwitch: true, quotaFallbackModel: "gpt-6-luna", quotaUsedPercent: 95,
    } });
    await notifyCodexQuotaSummary(summary([[shared, usage(5)], [alice, usage(5)]]), config);
    expect(payloads()).toHaveLength(2);
    for (const payload of payloads()) {
      expect(payload.text.content).toContain("自动切换模型：gpt-6-luna（已用 ≥ 95%");
      expect(payload.text.content).toContain("额度未耗尽且模型权限允许时生效");
    }
    expect(payloads()[0].text).not.toHaveProperty("mentioned_list");
  });

  it("omits model switching when disabled even if a target is configured", async () => {
    mocks.settings.mockResolvedValue({ wecomAlerts: config, localCodexRouting: {
      quotaModelSwitch: false, quotaFallbackModel: "gpt-6-luna",
    } });
    await notifyCodexQuotaSummary(summary([[alice, usage(10)]]), config);
    expect(payloads()[0].text.content).not.toContain("自动切换");
    expect(payloads()[0].text.content).not.toContain("gpt-6-luna");
  });

  it("preserves recipient and model details when per-account quota text is truncated", async () => {
    mocks.settings.mockResolvedValue({ wecomAlerts: config, localCodexRouting: {
      quotaModelSwitch: true, quotaFallbackModel: "configured-model",
    } });
    const alerts = getAccountAlerts(alice, usage(10), { ...config, codexQuotaMode: "account" });
    await queueAlert({ ...alerts[0], content: alerts[0].content + "\n" + "额度详情".repeat(200) });
    expect(payloads()[0].text.content).toHaveLength(650);
    expect(payloads()[0].text.content).toContain("额度归属：专用（@Alice.User、@Bob.User）");
    expect(payloads()[0].text.content).toContain("自动切换模型：configured-model");
  });

  it("deduplicates periods independently and still alerts newly depleted quotas", async () => {
    await notifyCodexQuotaSummary(summary([[alice, usage(5, 80)]]), config);
    await notifyCodexQuotaSummary(summary([[alice, usage(5, 5)]]), config);
    await notifyCodexQuotaSummary(summary([[alice, usage(0, 5)]]), config);
    await notifyCodexQuotaSummary(summary([[alice, usage(0, 5)]]), config);
    expect(payloads()).toHaveLength(3);
    expect(payloads()[1].text.content).toContain("5 小时额度：剩余 5.0%");
    expect(payloads()[1].text.content).toContain("每周额度即将用尽：剩余 5.0%");
    expect(payloads()[2].text.content).toContain("5 小时额度已用尽：剩余 0.0%");
    expect(payloads()[2].text.content).toContain("每周额度：剩余 5.0%");
  });

  it("does not claim successful delivery when WeCom fails", async () => {
    mocks.fetch.mockRejectedValueOnce(new Error("network failure"));
    await notifyCodexQuotaSummary(summary([[alice, usage(0)]]), config);
    const record = JSON.parse(mocks.meta.get("wecomAlert:codex:dedicated-quota:alice-account:session:empty"));
    expect(record.sentAt).toBeUndefined();
    expect(record.failedAt).toBeGreaterThan(0);
  });

  it("checks dedicated accounts every monitor cycle in total mode", async () => {
    mocks.snapshot.mockImplementation(async connection => usage(connection.id === alice.id ? 0 : 100));
    await checkAccountAlerts();
    await flushAlerts();
    expect(mocks.usage).not.toHaveBeenCalled();
    expect(mocks.snapshot).toHaveBeenCalledTimes(3);
    expect(payloads()).toHaveLength(1);
    expect(payloads()[0].text.mentioned_list).toEqual(["Alice.User", "Bob.User"]);
  });

  it("reuses a dashboard quota response for immediate dedicated alerts in total mode", async () => {
    await notifyAccountUsage(alice, usage(0));
    await flushAlerts();
    expect(payloads()).toHaveLength(1);
    expect(payloads()[0].text.mentioned_list).toEqual(["Alice.User", "Bob.User"]);
    await notifyAccountUsage(shared, usage(0));
    await flushAlerts();
    expect(payloads()).toHaveLength(1);
  });

  it("preserves per-account mode and applies mentions to other providers", async () => {
    mocks.settings.mockResolvedValue({ wecomAlerts: config, localCodexRouting: { quotaModelSwitch: true } });
    const connection = { ...alice, provider: "claude" };
    const alerts = getAccountAlerts(connection, usage(0), { ...config, codexQuotaMode: "account" });
    expect(alerts).toHaveLength(1);
    await queueAlert(alerts[0]);
    expect(payloads()[0].text.mentioned_list).toEqual(["Alice.User", "Bob.User"]);
    expect(payloads()[0].text.content).not.toContain("自动切换");
  });

  it("never turns missing users or the reserved @all name into a broadcast", async () => {
    mocks.keys.mockResolvedValue([{ id: "alice-key", name: "@all", isActive: true }]);
    await notifyCodexQuotaSummary(summary([[alice, usage(0)]]), config);
    expect(payloads()[0].text).not.toHaveProperty("mentioned_list");
  });

  it("allows dedicated upstream 402 alerts while shared accounts use aggregate alerts", async () => {
    mocks.settings.mockResolvedValue({ wecomAlerts: config, localCodexRouting: {
      quotaModelSwitch: true, quotaFallbackModel: "gpt-6-luna",
    } });
    const entry = { source: "upstream", statusCode: 402, timestamp: new Date().toISOString() };
    await notifyRequestError({ ...entry, connectionId: shared.id });
    expect(payloads()).toHaveLength(0);
    await notifyRequestError({ ...entry, connectionId: alice.id });
    expect(payloads()).toHaveLength(1);
    expect(payloads()[0].text.mentioned_list).toEqual(["Alice.User", "Bob.User"]);
    expect(payloads()[0].text.content).toContain("自动切换模型：gpt-6-luna");
  });
});

describe("independent alert types", () => {
  const deepseek = account("deepseek", { provider: "deepseek" });
  const balance = { quotas: { balance: { total: 0.5 } } };

  it("continues sending alerts for legacy settings without type switches", async () => {
    mocks.settings.mockResolvedValue({ wecomAlerts: { enabled: true, webhookUrl: config.webhookUrl } });
    await notifyRequestError({ connectionId: alice.id, source: "upstream", statusCode: 401, timestamp: new Date().toISOString() });
    expect(payloads()).toHaveLength(1);
    expect(payloads()[0].text.content).toContain("账号凭证失效");
  });

  it("separates account quota, balance and expiry alerts", () => {
    const expiring = { ...shared, accountExpiresAt: new Date(Date.now() + 86400000).toISOString() };
    expect(getAccountAlerts(expiring, usage(0), onlyType("quota")).map(alert => alert.type)).toEqual(["quota"]);
    expect(getAccountAlerts(expiring, usage(0), onlyType("expiry")).map(alert => alert.type)).toEqual(["expiry"]);
    expect(getAccountAlerts(expiring, usage(0), onlyType("network"))).toEqual([]);
    expect(getAccountAlerts(deepseek, balance, onlyType("quota"))).toEqual([]);
    expect(getAccountAlerts(deepseek, balance, onlyType("balance")).map(alert => alert.type)).toEqual(["balance"]);
  });

  it("applies the quota switch to aggregate and immediate dedicated Codex alerts", async () => {
    const disabled = { ...onlyType("expiry"), codexQuotaMode: "total" };
    mocks.settings.mockResolvedValue({ wecomAlerts: disabled });
    const result = summary([[shared, usage(0)], [alice, usage(0)]]);
    expect(getCodexTotalQuotaAlerts(result, disabled)).toEqual([]);
    await notifyCodexQuotaSummary(result, disabled);
    await notifyAccountUsage(alice, usage(0));
    await flushAlerts();
    expect(payloads()).toHaveLength(0);
  });

  it("only queries providers relevant to enabled alert types during scheduled checks", async () => {
    mocks.settings.mockResolvedValue({ wecomAlerts: { ...onlyType("balance"), codexQuotaMode: "total" } });
    mocks.connections.mockResolvedValue([shared, deepseek]);
    mocks.connection.mockImplementation(async id => [shared, deepseek].find(item => item.id === id));
    mocks.usage.mockResolvedValue(balance);
    await checkAccountAlerts();
    await flushAlerts();
    expect(mocks.snapshot).not.toHaveBeenCalled();
    expect(mocks.usage).toHaveBeenCalledTimes(1);
    expect(mocks.usage.mock.calls[0][0].id).toBe(deepseek.id);
    expect(payloads()).toHaveLength(1);
    expect(payloads()[0].text.content).toContain("余额不足");
  });

  it.each([
    ["quota", "额度不足"],
    ["auth", "账号凭证失效"],
    ["network", "上游网络连接失败"],
    ["overload", "账号繁忙或等待超时"],
  ])("sends only enabled %s request errors", async (type, label) => {
    mocks.settings.mockResolvedValue({ wecomAlerts: onlyType(type) });
    const entry = { connectionId: alice.id, timestamp: new Date().toISOString() };
    for (const error of [
      { source: "upstream", statusCode: 401 },
      { source: "upstream", statusCode: 402 },
      { source: "upstream", statusCode: 502 },
      { source: "upstream", statusCode: 504 },
      { source: "router", statusCode: 503, timeoutRemainingMs: 0, retryCount: 1 },
    ]) await notifyRequestError({ ...entry, ...error });
    expect(payloads()).toHaveLength(1);
    expect(payloads()[0].text.content).toContain(label);
  });

  it("treats DeepSeek 402 responses as balance alerts", async () => {
    mocks.connection.mockResolvedValue(deepseek);
    const entry = { connectionId: deepseek.id, source: "upstream", statusCode: 402, timestamp: new Date().toISOString() };
    mocks.settings.mockResolvedValue({ wecomAlerts: onlyType("quota") });
    await notifyRequestError(entry);
    expect(payloads()).toHaveLength(0);
    mocks.settings.mockResolvedValue({ wecomAlerts: onlyType("balance") });
    await notifyRequestError(entry);
    expect(payloads()).toHaveLength(1);
    expect(payloads()[0].text.content).toContain("余额不足");
  });

  it("drops queued alerts if their type is disabled while waiting to send", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2026-10-20T00:00:00Z"));
    mocks.meta.set("wecomAlertStatus", JSON.stringify({ lastAttemptAt: Date.now() }));
    mocks.settings.mockResolvedValue({ wecomAlerts: onlyType("network") });
    const pending = queueAlert({ key: "queued-network", type: "network", content: "network" });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    mocks.settings.mockResolvedValue({ wecomAlerts: onlyType("quota") });
    await vi.advanceTimersByTimeAsync(4000);
    expect(await pending).toBe(false);
    expect(payloads()).toHaveLength(0);
  });

  it("skips already-expired or free-plan subscription snapshots while keeping upcoming and manual expiry alerts", () => {
    const jwt = payload => `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
    const subToken = (plan, until, checked = "2026-10-10T00:00:00Z") => jwt({
      iat: Math.floor(Date.parse("2026-10-19T00:00:00Z") / 1000),
      "https://api.openai.com/auth": {
        chatgpt_plan_type: plan,
        chatgpt_subscription_active_until: until,
        chatgpt_subscription_last_checked: checked,
      },
    });
    const expiryOnly = onlyType("expiry");
    const staleSub = account("stale-sub", { idToken: subToken("plus", "2026-10-19T00:00:00Z") });
    const upcomingSub = account("upcoming-sub", { idToken: subToken("plus", "2026-10-21T00:00:00Z") });
    const freeSub = account("free-sub", { idToken: subToken("free", "2026-10-21T00:00:00Z") });
    const expiredManual = account("expired-manual", { accountExpiresAt: "2026-10-19T00:00:00Z" });
    const upcomingManual = account("upcoming-manual", { accountExpiresAt: "2026-10-21T00:00:00Z" });

    expect(getAccountAlerts(staleSub, usage(), expiryOnly)).toEqual([]);
    expect(getAccountAlerts(freeSub, usage(), expiryOnly)).toEqual([]);
    expect(getAccountAlerts(upcomingSub, usage(), expiryOnly)).toMatchObject([{ type: "expiry", key: "upcoming-sub:expiry-soon" }]);
    expect(getAccountAlerts(upcomingSub, usage(), expiryOnly)[0].content).toContain("账号即将到期");
    expect(getAccountAlerts(expiredManual, usage(), expiryOnly)).toMatchObject([{ type: "expiry", key: "expired-manual:expiry-expired" }]);
    expect(getAccountAlerts(expiredManual, usage(), expiryOnly)[0].content).toContain("账号已到期");
    expect(getAccountAlerts(upcomingManual, usage(), expiryOnly)).toMatchObject([{ type: "expiry", key: "upcoming-manual:expiry-soon" }]);
  });

  it("allows an explicit test message even when all alerts are disabled", async () => {
    mocks.settings.mockResolvedValue({ wecomAlerts: { ...onlyType("none"), enabled: false } });
    expect(await queueAlert({ key: "test-types", test: true, content: "test" })).toBe(true);
    expect(payloads()).toHaveLength(1);
  });
});
