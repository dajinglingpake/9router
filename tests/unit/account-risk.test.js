import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ settings: {}, meta: new Map(), post: vi.fn() }));
vi.mock("undici", () => ({ fetch: db.post }));
vi.mock("@/lib/db/repos/settingsRepo.js", () => ({
  getSettings: async () => db.settings,
  updateSettings: async value => Object.assign(db.settings, value),
}));
vi.mock("@/lib/db/driver.js", () => ({ getAdapter: async () => ({
  get: (_query, [key]) => db.meta.has(key) ? { value: db.meta.get(key) } : null,
  run: (_query, [key, value]) => db.meta.set(key, value),
}) }));

import { RISK_DEFAULTS, normalizeRiskConfig } from "@/shared/utils/accountRiskConfig.js";
import { GET, PATCH, DELETE } from "@/app/api/settings/account-risk/route.js";
import { configureAccountRisk, inspectAccountRisk, recordRiskResponse, waitForRiskInterval, getRiskGuards, releaseRiskGuard, getDriftOwnerCount, commitDriftOwner, flushDriftOwners, DRIFT_OWNER_MAX_ENTRIES, DRIFT_OWNER_TTL_MS, DRIFT_OWNER_TOUCH_INTERVAL_MS, DRIFT_OWNER_RETRY_BACKOFF_MS } from "@/sse/local/accountRisk.js";
import { getRequestErrorInfo } from "@/lib/requestErrorInfo.js";
import { queueAlert } from "@/lib/alerts/wecom.js";
import { getSessionRoutingKey } from "@/sse/services/sessionRouting.js";
import { handleComboChat } from "open-sse/services/combo.js";

const url = "http://localhost/api/settings/account-risk";
const ip1 = "192.0.2.1", ip2 = "192.0.2.2", ip3 = "192.0.2.3";
const cache = "private-cache-key";
const webhookUrl = "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=fixture";
const patch = body => PATCH(new Request(url, { method: "PATCH", body: JSON.stringify(body) }));
const flush = async () => {
  await Promise.resolve();
  await globalThis._wecomAlerts.drift?.pending;
  await globalThis._wecomAlerts.pending;
};
const messages = () => db.post.mock.calls.map(([, init]) => JSON.parse(init.body).text);
function configure(rules) {
  db.settings.accountRisk = normalizeRiskConfig(rules);
  configureAccountRisk(db.settings.accountRisk);
}

function visit({ id = "A", key = "K1", ip = ip1, level = "high", provider = "codex", session = cache, request = {} } = {}) {
  return inspectAccountRisk(db.settings, {
    request, provider, credentials: { connectionId: id, connectionName: "账号" + id, accessToken: "private-token" },
    caller: { apiKeyRecordId: key, apiKeyName: "李伟业", clientIp: ip, thinkingLevel: level, apiKeyMasked: "private-key" },
    sessionKey: getSessionRoutingKey({}, { prompt_cache_key: session }, key),
  });
}
const received = (result, options) => recordRiskResponse(visit(options).ctx, result);
const advance = ms => vi.setSystemTime(Date.now() + ms);

let tmpDataDir;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-27T08:00:00Z"));
  tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-risk-test-"));
  vi.stubEnv("DATA_DIR", tmpDataDir);
  db.meta.clear();
  db.post.mockReset().mockResolvedValue({ ok: true, json: async () => ({ errcode: 0 }) });
  db.settings = { wecomAlerts: { enabled: true, webhookUrl, cooldownMinutes: 10 } };
  configureAccountRisk({});
});
afterEach(async () => {
  await flush();
  await flushDriftOwners();
  configureAccountRisk({});
  vi.unstubAllEnvs();
  vi.useRealTimers();
  if (tmpDataDir) {
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
    tmpDataDir = null;
  }
});

describe("account risk settings", () => {
  it("starts disabled, validates independent changes and never returns a webhook", async () => {
    expect(configureAccountRisk(undefined)).toBe(false);
    expect(Object.values(RISK_DEFAULTS).every(rule => rule.mode === "off")).toBe(true);
    expect(await (await GET()).json()).toEqual({ config: RISK_DEFAULTS, notificationsEnabled: true });
    expect((await patch({ upstream: { mode: "alert", threshold: 8 } })).ok).toBe(true);
    expect((await patch({ multiIp: { mode: "protect", durationMinutes: 2 } })).ok).toBe(true);
    const data = await (await GET()).json();
    expect(data.config).toMatchObject({ upstream: { mode: "alert", threshold: 8 }, multiIp: { mode: "protect", durationMinutes: 2 } });
    expect(JSON.stringify(data)).not.toContain(webhookUrl);
    expect(db.settings.wecomAlerts.webhookUrl).toBe(webhookUrl);
  });

  it.each([null, [], { invalid: {} }, { drift: { action: "off" } }, { frequency: { scope: "all" } },
    { multiIp: { threshold: 1 } }, { upstream: { threshold: "3" } }, { frequency: { mode: "protected" } },
    { multiIp: { durationMinutes: 0 } }, { drift: { durationMinutes: 1441 } }, { frequency: { intervalMs: -1 } },
    { upstream: { windowSeconds: 1.5 } }, { drift: { durationMinutes: null } },
  ])("rejects invalid configuration %j without writing", async body => {
    expect((await patch(body)).status).toBe(400);
    expect(db.settings.accountRisk).toBeUndefined();
  });

  it("clears changed rules only, and a stale release cannot remove a subsequent protection", async () => {
    configure({ multiIp: { mode: "protect", threshold: 2 }, frequency: { mode: "protect", hourlyRequests: 2 } });
    visit(); visit(); visit({ ip: ip2 });
    const [slow, block] = getRiskGuards();
    await patch({ frequency: { mode: "alert" } });
    expect(getRiskGuards()).toEqual([block]);
    const remove = id => DELETE(new Request(url + "?id=" + id, { method: "DELETE" }));
    expect(await (await remove(block.id)).json()).toEqual({ riskGuards: [] });
    expect(visit({ ip: ip2 }).blocked).toBeUndefined();
    const replacement = visit().blocked;
    await remove(block.id);
    expect(getRiskGuards()).toEqual([replacement]);
    expect(replacement.id).not.toBe(slow.id);
    await patch({ multiIp: { mode: "off" } });
    expect(getRiskGuards()).toEqual([]);
  });
});

describe.each(["alert", "protect"])("%s mode", mode => {
  const protect = mode === "protect";
  function expectTriggered(rule, action, text) {
    const [message] = messages();
    expect(db.post).toHaveBeenCalledOnce();
    expect(message.content).toContain(text);
    expect(message.content).toContain("API Key：@李伟业");
    expect(message.content).toContain("账号：账号");
    expect(message.content).toContain("来源 IP：192.0.2.");
    expect(message.content).toContain(protect ? (action === "block" ? "已限时拦截冲突请求 10 分钟" : "已限时降温 10 分钟") : "仅告警");
    expect(message).not.toHaveProperty("mentioned_list");
    expect(JSON.stringify([message, getRiskGuards()])).not.toMatch(/private-token|private-key|private-cache-key/);
    expect(getRiskGuards()).toEqual(protect ? [expect.objectContaining({ rule, action, expiresAt: Date.now() + 600000 })] : []);
  }

  it("recognizes a low burst across accounts for a single Key, ignoring gaps and mixed effort", async () => {
    configure({ frequency: { mode, scope: "apiKey", lowRequests: 3, maxGapSeconds: 2 } });
    const low = id => visit({ id, level: "low" });
    low("A"); low("B"); visit(); low("A"); advance(2001); low("B"); low("A");
    await flush();
    expect(db.post).not.toHaveBeenCalled();
    low("B");
    await flush();
    expectTriggered("frequency", "cooldown", "60 秒内连续 3 次 low");
  });

  it("counts hourly calls per account across keys using a sliding window", async () => {
    configure({ frequency: { mode, hourlyRequests: 3 } });
    visit(); advance(30000); visit({ key: "K2" }); advance(3570000); visit();
    await flush();
    expect(db.post).not.toHaveBeenCalled();
    visit({ key: "K3" });
    await flush();
    expectTriggered("frequency", "cooldown", "1 小时达到 3 次");
  });

  it("counts consecutive upstream 429 and route limits and resets after success or expiry", async () => {
    configure({ upstream: { mode, windowSeconds: 30, threshold: 2 } });
    received({ status: 429 }); received({ success: true }); received({ status: 429 });
    advance(30000);
    received({ status: 429 }, { id: "B" });
    received({ status: 503, error: "route_rate_limit_exceeded" });
    await flush();
    expect(db.post).not.toHaveBeenCalled();
    received({ status: 429 });
    await flush();
    expectTriggered("upstream", "cooldown", "30 秒内连续 2 次");
  });

  it("counts distinct IPs and preserves existing sources", async () => {
    configure({ multiIp: { mode, threshold: 3, windowSeconds: 20 } });
    visit(); visit({ ip: "unknown" }); visit({ ip: ip2 }); visit({ ip: ip2 });
    advance(20000); visit(); visit({ ip: ip2 });
    await flush();
    expect(db.post).not.toHaveBeenCalled();
    expect(!!visit({ ip: ip3 }).blocked).toBe(protect);
    expect(visit().blocked).toBeUndefined();
    await flush();
    expectTriggered("multiIp", "block", "20 秒内达到 3 个不同 IP");
    expect(messages()[0].content).toContain([ip1, ip2, ip3].join("、"));
  });

  it("isolates Codex sessions by caller, excludes unknown sessions and reports only the digest", async () => {
    configure({ drift: { mode } });
    visit(); visit({ id: "B", provider: "gemini" }); visit({ id: "B", session: null });
    visit({ id: "B", key: "other" }); visit({ id: "B", session: "other" });
    await flush();
    expect(db.post).not.toHaveBeenCalled();
    expect(!!visit({ id: "B" }).blocked).toBe(protect);
    expect(visit().blocked).toBeUndefined();
    await flush();
    expectTriggered("drift", "block", "账号A、账号B");
  });
});

describe("temporary protection", () => {
  it("counts executor retries and replaces the HTTP 200 handshake with a single SSE rate limit", () => {
    configure({ upstream: { mode: "protect", threshold: 3 } });
    const first = visit();
    first.onUpstreamStatus(429);
    first.onUpstreamStatus(429);
    first.onResult({ status: 429 });
    expect(getRiskGuards()).toHaveLength(0);
    const next = visit();
    next.onUpstreamStatus(200);
    next.onUpstreamStatus(429, true);
    next.onResult({ status: 503 });
    expect(getRiskGuards()).toMatchObject([{ rule: "upstream", action: "cooldown" }]);
  });

  it("uses the actual retry time for the rolling 429 window", () => {
    configure({ upstream: { mode: "protect", threshold: 2, windowSeconds: 10 } });
    const first = visit();
    first.onUpstreamStatus(429);
    advance(11000);
    first.onUpstreamStatus(429);
    first.onResult({ status: 429 });
    expect(getRiskGuards()).toHaveLength(0);
  });

  it("applies the stricter of simultaneous intervals and releases each independently", async () => {
    db.settings.wecomAlerts.enabled = false;
    configure({
      frequency: { mode: "protect", scope: "apiKey", hourlyRequests: 2, intervalMs: 500 },
      upstream: { mode: "protect", threshold: 1, intervalMs: 2000 },
    });
    visit();
    const { ctx } = visit();
    recordRiskResponse(ctx, { status: 429 });
    const ready = vi.fn();
    const pending = waitForRiskInterval(ctx, null, Date.now() + 10000).then(ready);
    await vi.advanceTimersByTimeAsync(500);
    expect(ready).not.toHaveBeenCalled();
    releaseRiskGuard(getRiskGuards().find(item => item.rule === "upstream").id);
    await pending;
    expect(getRiskGuards()).toMatchObject([{ rule: "frequency", scope: "apiKey" }]);
  });

  it("evaluates account and key IP windows independently without cross-scope pollution", () => {
    db.settings.wecomAlerts.enabled = false;
    configure({ multiIp: { mode: "protect", threshold: 2, scope: "both" } });
    visit();
    expect(visit({ ip: ip2, id: "B" }).blocked.scope).toBe("apiKey");
    // K1 was rejected and never reached account B, so ip2 must not pollute account B's window.
    expect(visit({ ip: ip3, key: "K2", id: "B" }).blocked).toBeUndefined();
    expect(visit({ ip: ip2, key: "K3", id: "B" }).blocked.scope).toBe("account");
    expect(visit({ ip: ip1, id: "A" }).blocked).toBeUndefined();
    expect(getRiskGuards()).toHaveLength(2);
  });

  it("prevents an already-blocked or newly-blocked key from poisoning a shared account window", () => {
    db.settings.wecomAlerts.enabled = false;
    configure({ multiIp: { mode: "protect", threshold: 3, scope: "both" } });
    // Shared account B already has two normal keys on ip1 and ip2.
    expect(visit({ id: "B", key: "K2", ip: ip1 }).blocked).toBeUndefined();
    expect(visit({ id: "B", key: "K3", ip: ip2 }).blocked).toBeUndefined();
    // Abusive K1 reaches threshold 3 on ip3 while also targeting account B.
    expect(visit({ id: "C", key: "K1", ip: ip1 }).blocked).toBeUndefined();
    expect(visit({ id: "D", key: "K1", ip: ip2 }).blocked).toBeUndefined();
    expect(visit({ id: "B", key: "K1", ip: ip3 }).blocked.scope).toBe("apiKey");
    // Account B must still not be guarded; an already-blocked K1 retry with another IP also must not poison B.
    expect(getRiskGuards().map(g => `${g.scope}:${g.rule}`)).toEqual(["apiKey:multiIp"]);
    expect(visit({ id: "B", key: "K1", ip: "192.0.2.4" }).blocked.scope).toBe("apiKey");
    expect(getRiskGuards()).toHaveLength(1);
    expect(visit({ id: "B", key: "K4", ip: ip1 }).blocked).toBeUndefined();
    expect(visit({ id: "B", key: "K4", ip: ip3 }).blocked.scope).toBe("account");
  });

  it("continues evaluating drift and frequency when multiIp reaches MAX_GUARDS_PER_RULE", () => {
    db.settings.wecomAlerts.enabled = false;
    configure({
      multiIp: { mode: "protect", threshold: 2, durationMinutes: 1 },
      drift: { mode: "protect", durationMinutes: 1 },
      frequency: { mode: "protect", scope: "apiKey", hourlyRequests: 2, durationMinutes: 1 },
    });
    for (let i = 0; i < 256; i++) {
      visit({ id: `acc-${i}`, key: `fill-${i}`, ip: ip1, session: `s-${i}` });
      visit({ id: `acc-${i}`, key: `fill-${i}`, ip: ip2, session: `s-${i}` });
    }
    expect(getRiskGuards().filter(g => g.rule === "multiIp")).toHaveLength(256);

    // Seed an overflow account and session, then trigger multiIp (at capacity -> fail open)
    // and verify drift is not skipped.
    visit({ id: "ov-a", key: "ov-k", ip: ip1, session: "ov-s" });
    const res = visit({ id: "ov-b", key: "ov-k", ip: ip2, session: "ov-s" });
    expect(res.blocked).toMatchObject({ rule: "drift", scope: "session" });

    // Without drift blocking, verify frequency also still runs when multiIp is at capacity.
    visit({ id: "ov-a", key: "ov-k2", ip: ip1, session: "ov-s2" });
    visit({ id: "ov-a", key: "ov-k2", ip: ip2, session: "ov-s2" });
    expect(getRiskGuards().some(g => g.rule === "frequency" && g.scope === "apiKey")).toBe(true);
  });

  it("splits waitForRiskInterval into preSlot (apiKey/session) and postSlot (account)", async () => {
    db.settings.wecomAlerts.enabled = false;
    configure({
      frequency: { mode: "protect", scope: "apiKey", hourlyRequests: 2, intervalMs: 1000 },
      upstream: { mode: "protect", threshold: 1, intervalMs: 1000 },
    });
    visit();
    const { ctx } = visit();
    recordRiskResponse(ctx, { status: 429 });
    // postSlot ignores apiKey cooldown; preSlot ignores account upstream cooldown.
    const preDone = vi.fn();
    const preWait = waitForRiskInterval(ctx, null, Date.now() + 10000, "preSlot").then(preDone);
    await vi.advanceTimersByTimeAsync(999);
    expect(preDone).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await preWait;
    expect(preDone).toHaveBeenCalledOnce();

    const postDone = vi.fn();
    const postWait = waitForRiskInterval(ctx, null, Date.now() + 10000, "postSlot").then(postDone);
    await vi.advanceTimersByTimeAsync(1000);
    await postWait;
    expect(postDone).toHaveBeenCalledOnce();
  });

  it("keeps the same expiry through blocked retries, then admits and starts from a clean window", () => {
    configure({ multiIp: { mode: "protect", threshold: 2, scope: "apiKey", durationMinutes: 1 } });
    visit();
    const first = visit({ ip: ip2, id: "B" }).blocked;
    expect(first).toMatchObject({ rule: "multiIp", scope: "apiKey", expiresAt: Date.now() + 60000 });
    expect(visit({ ip: ip3, key: "K2" }).blocked).toBeUndefined();
    advance(59999);
    expect(visit({ ip: ip3 }).blocked).toEqual(first);
    advance(1);
    expect(visit({ ip: ip2 }).blocked).toBeUndefined();
    expect(getRiskGuards()).toEqual([]);
  });

  it.each(["frequency", "upstream", "drift"])("paces %s until expiry and never delays past the cutoff", async rule => {
    const options = { frequency: { hourlyRequests: 2 }, upstream: { threshold: 1 }, drift: { action: "cooldown" } };
    configure({ [rule]: { mode: "protect", durationMinutes: 1, intervalMs: 1000, ...options[rule] } });
    visit();
    const { ctx } = visit({ id: rule === "drift" ? "B" : "A" });
    if (rule === "upstream") recordRiskResponse(ctx, { status: 429 });
    const wait = () => waitForRiskInterval(ctx, null, Date.now() + 60000);
    const done = vi.fn();
    const pending = Promise.all([wait().then(done), wait().then(done)]);
    await vi.advanceTimersByTimeAsync(999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    await pending;
    expect(done).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(57500);
    await wait();
    const last = wait();
    await vi.advanceTimersByTimeAsync(500);
    await last;
    expect(getRiskGuards()).toEqual([]);
    await wait();
  });

  it("wakes interval waiters on release, client abort and configuration change", async () => {
    configure({ frequency: { mode: "protect", hourlyRequests: 2, intervalMs: 60000 } });
    visit();
    const { ctx } = visit();
    const abort = new AbortController();
    const wait = signal => waitForRiskInterval(ctx, signal, Date.now() + 60000);
    const cancelled = wait(abort.signal);
    abort.abort();
    await cancelled;
    const waiting = wait();
    releaseRiskGuard(getRiskGuards()[0].id);
    await waiting;
    visit();
    expect(getRiskGuards()).toEqual([]);
    visit();
    const next = wait();
    configure({});
    await next;
    expect(getRiskGuards()).toEqual([]);
  });

  it("does not count a combo retry twice per key, and never falls back after a guard 429", async () => {
    configure({ frequency: { mode: "protect", scope: "apiKey", hourlyRequests: 2 } });
    const request = {};
    visit({ request }); visit({ request, id: "B" });
    expect(getRiskGuards()).toEqual([]);
    const rejected = new Response(null, { status: 429, headers: { "x-9router-risk-rule": "multiIp", "Retry-After": "30" } });
    const handleSingleModel = vi.fn().mockResolvedValue(rejected);
    expect(await handleComboChat({ body: {}, models: ["a", "b"], handleSingleModel, log: { info: vi.fn() } })).toBe(rejected);
    expect(handleSingleModel).toHaveBeenCalledOnce();
  });

  it("does not penalize a busy developer with 652 medium/high requests per hour", async () => {
    configure(Object.fromEntries(Object.keys(RISK_DEFAULTS).map(rule => [rule, { mode: "protect" }])));
    for (let i = 0; i < 652; i++) {
      received({ success: true }, { level: i % 2 ? "medium" : "high" });
      advance(5521);
    }
    await flush();
    expect(getRiskGuards()).toEqual([]);
    expect(db.post).not.toHaveBeenCalled();
  });

  it("uses the server-stamped peer IP when available and normalizes ::FFFF: and IPv6 case", () => {
    vi.stubEnv("NINEROUTER_PEER_TOKEN", "test-peer");
    configure({ multiIp: { mode: "alert" } });
    const lower = new Request(url, { headers: { "x-9r-peer-token": "test-peer", "x-9r-real-ip": "::ffff:" + ip1 } });
    const upper = new Request(url, { headers: { "x-9r-peer-token": "test-peer", "x-9r-real-ip": "::FFFF:" + ip1 } });
    const ipv6 = new Request(url, { headers: { "x-9r-peer-token": "test-peer", "x-9r-real-ip": "2001:DB8::1" } });
    expect(visit({ request: lower, ip: ip2 }).ctx.ip).toBe(ip1);
    expect(visit({ request: upper, ip: ip2 }).ctx.ip).toBe(ip1);
    expect(visit({ request: ipv6, ip: ip2 }).ctx.ip).toBe("2001:db8::1");
  });
});

describe("drift bursts", () => {
  function drift(session, key = "K1") {
    visit({ session, key });
    return visit({ session, key, id: "B" });
  }

  it("keeps independent session guards but only queues and stores one notification per Key", async () => {
    configure({ drift: { mode: "protect" } });
    for (let i = 0; i < 16; i++) drift("chat-" + i);
    await vi.advanceTimersByTimeAsync(0);
    const pending = globalThis._wecomAlerts.queued.size;
    await vi.advanceTimersByTimeAsync(64000);
    await flush();
    expect(getRiskGuards()).toHaveLength(16);
    expect(pending).toBe(0);
    expect(db.post).toHaveBeenCalledOnce();
    expect([...db.meta.keys()].filter(k => k.startsWith("wecomAlert:"))).toEqual(["wecomAlert:risk:drift:apiKey:K1"]);
    expect(messages()[0].content).toContain(getRiskGuards()[0].session);
    drift("next");
    drift("another", "K2");
    await flush();
    expect(db.post).toHaveBeenCalledTimes(2);
    advance(600000);
    drift("after-cooldown");
    await flush();
    expect(db.post).toHaveBeenCalledTimes(3);
  });

  it("groups anonymous sessions and never persists session identifiers", async () => {
    configure({ drift: { mode: "alert" } });
    drift("first", null);
    drift("second", null);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(messages()).toHaveLength(1);
    expect([...db.meta.keys()].filter(k => k.startsWith("wecomAlert:"))).toEqual(["wecomAlert:risk:drift:anonymous"]);
  });

  it("allows critical alerts to pass a burst across many Keys", async () => {
    configure({ drift: { mode: "alert" } });
    for (let i = 0; i < 48; i++) drift("chat-" + i, "key-" + i);
    await vi.advanceTimersByTimeAsync(0);
    const queued = globalThis._wecomAlerts.queued.size;
    const critical = queueAlert({ key: "auth-account", type: "auth", content: "critical auth alert" });
    await vi.advanceTimersByTimeAsync(200000);
    expect(await critical).toBe(true);
    expect(queued).toBeLessThanOrEqual(1);
    expect(messages().slice(0, 3).map(m => m.content)).toContain("critical auth alert");
    expect(messages()).toHaveLength(33);
    expect(globalThis._wecomAlerts.drift.queued.size).toBe(0);
    drift("retry", "key-47");
    await flush();
    expect(db.meta.has("wecomAlert:risk:drift:apiKey:key-47")).toBe(true);
  });

  it("limits live drift guards without evicting active sessions or crowding out other rules", () => {
    db.settings.wecomAlerts.enabled = false;
    configure({ drift: { mode: "protect", durationMinutes: 1 }, upstream: { mode: "protect", threshold: 1 } });
    const original = drift("original").blocked;
    for (let i = 1; i < 256; i++) drift("chat-" + i);
    expect(drift("overflow").blocked).toBeUndefined();
    expect(getRiskGuards()).toHaveLength(256);
    expect(visit({ session: "original", id: "B" }).blocked.id).toBe(original.id);
    received({ status: 429 });
    expect(getRiskGuards().some(g => g.rule === "upstream")).toBe(true);
    releaseRiskGuard(original.id);
    expect(drift("next").blocked).toBeTruthy();
    advance(60000);
    expect(drift("recovered").blocked).toBeTruthy();
    expect(getRiskGuards().filter(g => g.rule === "drift")).toHaveLength(1);
  });
});

describe("WeCom delivery and fail-open", () => {
  it("reuses the channel cooldown per rule and subject even after a manual release", async () => {
    configure({ frequency: { mode: "protect", hourlyRequests: 2 } });
    visit(); visit(); await flush();
    releaseRiskGuard(getRiskGuards()[0].id);
    visit(); visit(); await flush();
    expect(db.post).toHaveBeenCalledOnce();
    advance(5000);
    visit({ id: "B" }); visit({ id: "B" }); await flush();
    expect(db.post).toHaveBeenCalledTimes(2);
    advance(595000);
    visit(); visit(); await flush();
    expect(db.post).toHaveBeenCalledTimes(3);
  });

  it("delivers asynchronously, caps transport time and survives a failed send", async () => {
    configure({ frequency: { mode: "alert", hourlyRequests: 2 } });
    let rejectPost;
    db.post.mockImplementation(() => new Promise((_, reject) => { rejectPost = reject; }));
    visit(); visit();
    await vi.advanceTimersByTimeAsync(0);
    expect(db.post.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    expect(visit().blocked).toBeUndefined();
    expect(getRiskGuards()).toEqual([]);
    rejectPost(new Error("timeout " + webhookUrl));
    await flush();
    expect(db.meta.get("wecomAlertStatus")).not.toContain(webhookUrl);
    expect(visit().blocked).toBeUndefined();
  });

  it("retries on the next eligible event after the one-minute failure backoff", async () => {
    configure({ frequency: { mode: "alert", hourlyRequests: 2 } });
    db.post.mockRejectedValueOnce(new Error("timeout"));
    visit(); visit(); await flush();
    const key = "wecomAlert:risk:frequency:account:A";
    expect(JSON.parse(db.meta.get(key))).toEqual({ failedAt: Date.now() });
    advance(59999);
    visit(); await flush();
    expect(db.post).toHaveBeenCalledOnce();
    advance(1);
    visit(); await flush();
    expect(db.post).toHaveBeenCalledTimes(2);
    expect(JSON.parse(db.meta.get(key))).toEqual({ sentAt: Date.now() });
    advance(60000);
    visit(); await flush();
    expect(db.post).toHaveBeenCalledTimes(2);
  });

  it("applies protections without WeCom and fails open on malformed input", async () => {
    db.settings.wecomAlerts.enabled = false;
    configure({ multiIp: { mode: "protect", threshold: 2 } });
    visit();
    expect(visit({ ip: ip2 }).blocked).toBeTruthy();
    await flush();
    expect(db.post).not.toHaveBeenCalled();
    expect(configureAccountRisk({ drift: { mode: "unknown" } })).toBe(false);
    expect(inspectAccountRisk(db.settings, { get credentials() { throw new Error("unexpected"); } })).toBeUndefined();
    expect(() => recordRiskResponse(visit().ctx, { get status() { throw new Error("unexpected"); } })).not.toThrow();
  });
});

describe("protectOnly mode and persistent drift reopen", () => {
  const ownerFile = () => path.join(tmpDataDir, "drift-session-owners.json");

  it("enforces protectOnly for all rules with zero WeCom notifications even when alerts are enabled", async () => {
    configure({
      frequency: { mode: "protectOnly", scope: "apiKey", hourlyRequests: 2 },
      upstream: { mode: "protectOnly", threshold: 1 },
      multiIp: { mode: "protectOnly", threshold: 2 },
      drift: { mode: "protectOnly", action: "block" },
    });
    visit({ id: "A", ip: ip1 });
    expect(visit({ id: "A", ip: ip2 }).blocked).toMatchObject({ rule: "multiIp", action: "block" });
    expect(visit({ id: "B", session: "s-drift", key: "K2" }).blocked).toBeUndefined();
    expect(visit({ id: "C", session: "s-drift", key: "K2" }).blocked).toMatchObject({ rule: "drift", action: "block" });
    visit({ id: "A", ip: ip1, key: "K4", session: "s-freq-1" });
    visit({ id: "A", ip: ip1, key: "K4", session: "s-freq-2" });
    received({ status: 429 }, { id: "D", key: "K3", session: "s-up" });
    await flush();
    expect(getRiskGuards().map(g => g.rule).sort()).toEqual(["drift", "frequency", "multiIp", "upstream"]);
    expect(db.post).not.toHaveBeenCalled();
    // Direct queueAlert double-check also refuses protectOnly rules.
    expect(await queueAlert({ key: "risk:drift:direct", type: "risk", riskRule: "drift", content: "should not send" })).toBe(false);
    expect(db.post).not.toHaveBeenCalled();
  });

  it("accepts protectOnly and reopen, keeps old configs 100% compatible", async () => {
    expect((await patch({ drift: { mode: "protect" } })).ok).toBe(true);
    expect((await (await GET()).json()).config.drift).toMatchObject({ mode: "protect", action: "block" });
    expect((await patch({ drift: { mode: "protectOnly", action: "reopen" } })).ok).toBe(true);
    expect((await (await GET()).json()).config.drift).toMatchObject({ mode: "protectOnly", action: "reopen" });
    expect((await patch({ drift: { mode: "off" } })).ok).toBe(true);
    expect((await (await GET()).json()).config.drift).toMatchObject({ mode: "off", action: "reopen" });
    expect((await patch({ frequency: { mode: "protectOnly" } })).ok).toBe(true);
    expect((await (await GET()).json()).config.frequency.mode).toBe("protectOnly");
  });

  it("persists first-owner digest, blocks after 5m/10m/restart, allows new session and original account, and never leaks raw ids", async () => {
    configure({ drift: { mode: "protectOnly", action: "reopen" } });
    // First-turn inspect alone is read-only until upstream succeeds (prevents retry self-kill).
    const first = visit({ id: "A", session: cache });
    expect(first.blocked).toBeUndefined();
    expect(getDriftOwnerCount()).toBe(0);
    // Retrying on B before A succeeds is allowed.
    const retryOnB = visit({ id: "B", session: cache });
    expect(retryOnB.blocked).toBeUndefined();
    // Commit on A (simulating A succeeded upstream).
    expect(commitDriftOwner(first.ctx)).toBe(true);
    await flushDriftOwners();
    expect(getDriftOwnerCount()).toBe(1);
    const rawDisk = fs.readFileSync(ownerFile(), "utf8");
    expect(rawDisk).not.toContain(cache);
    expect(rawDisk).not.toContain("private-token");
    expect(rawDisk).not.toContain("private-key");
    const parsed = JSON.parse(rawDisk);
    expect(parsed.version).toBe(1);
    expect(Object.keys(parsed.entries)).toEqual([getSessionRoutingKey({}, { prompt_cache_key: cache }, "K1")]);
    expect(Object.values(parsed.entries)[0]).toMatchObject({ c: "A" });

    // Non-digest raw session string passed directly is hashed before persistence and guard labeling.
    const rawRes = inspectAccountRisk(db.settings, {
      request: {}, provider: "codex",
      credentials: { connectionId: "A", connectionName: "账号A" },
      caller: { apiKeyRecordId: "K1", apiKeyName: "测试", clientIp: ip1, thinkingLevel: "high" },
      sessionKey: "raw-unhashed-session-secret",
    });
    commitDriftOwner(rawRes.ctx);
    await flushDriftOwners();
    expect(fs.readFileSync(ownerFile(), "utf8")).not.toContain("raw-unhashed-session-secret");
    const rawBlocked = inspectAccountRisk(db.settings, {
      request: {}, provider: "codex",
      credentials: { connectionId: "B", connectionName: "账号B" },
      caller: { apiKeyRecordId: "K1", apiKeyName: "测试", clientIp: ip1, thinkingLevel: "high" },
      sessionKey: "raw-unhashed-session-secret",
    });
    expect(rawBlocked.blocked).toMatchObject({ rule: "drift", action: "reopen" });
    expect(rawBlocked.blocked.session).not.toContain("raw-unhashed");
    releaseRiskGuard(rawBlocked.blocked.id);
    await flushDriftOwners();
    const rawRebind = inspectAccountRisk(db.settings, {
      request: {}, provider: "codex",
      credentials: { connectionId: "A", connectionName: "账号A" },
      caller: { apiKeyRecordId: "K1", apiKeyName: "测试", clientIp: ip1, thinkingLevel: "high" },
      sessionKey: "raw-unhashed-session-secret",
    });
    commitDriftOwner(rawRebind.ctx);
    await flushDriftOwners();

    // Past 5 minutes and 10 minutes: still blocked on account B.
    advance(5 * 60 * 1000 + 1000);
    expect(visit({ id: "B", session: cache }).blocked).toMatchObject({ rule: "drift", action: "reopen", expiresAt: null });
    advance(10 * 60 * 1000);
    expect(visit({ id: "B", session: cache }).blocked).toMatchObject({ rule: "drift", action: "reopen", expiresAt: null });
    // Original account A remains allowed.
    expect(visit({ id: "A", session: cache }).blocked).toBeUndefined();
    // New session works immediately on account B.
    expect(visit({ id: "B", session: "brand-new-chat" }).blocked).toBeUndefined();
    await flush();
    expect(db.post).not.toHaveBeenCalled();

    // Simulate container restart by dropping in-memory state and re-importing module.
    await flushDriftOwners();
    delete globalThis.__ninerouterAccountRisk;
    vi.resetModules();
    const restarted = await import("@/sse/local/accountRisk.js");
    restarted.configureAccountRisk(db.settings.accountRisk);
    expect(restarted.getDriftOwnerCount()).toBe(2);
    const blockedAfterRestart = restarted.inspectAccountRisk(db.settings, {
      request: {}, provider: "codex",
      credentials: { connectionId: "B", connectionName: "账号B", accessToken: "private-token" },
      caller: { apiKeyRecordId: "K1", apiKeyName: "李伟业", clientIp: ip1, thinkingLevel: "high" },
      sessionKey: getSessionRoutingKey({}, { prompt_cache_key: cache }, "K1"),
    });
    expect(blockedAfterRestart.blocked).toMatchObject({ rule: "drift", action: "reopen", expiresAt: null });
    expect(restarted.getRiskGuards()).toHaveLength(1);

    // Switching between protect and protectOnly preserves persisted owners.
    db.settings.accountRisk = normalizeRiskConfig({ drift: { mode: "protect", action: "reopen" } });
    restarted.configureAccountRisk(db.settings.accountRisk);
    expect(restarted.getDriftOwnerCount()).toBe(2);
    const alertBlocked = restarted.inspectAccountRisk(db.settings, {
      request: {}, provider: "codex",
      credentials: { connectionId: "B", connectionName: "账号B" },
      caller: { apiKeyRecordId: "K1", apiKeyName: "李伟业", clientIp: ip1, thinkingLevel: "high" },
      sessionKey: getSessionRoutingKey({}, { prompt_cache_key: cache }, "K1"),
    });
    expect(alertBlocked.blocked).toMatchObject({ rule: "drift", action: "reopen", expiresAt: null });
    await flush();
    expect(db.post).toHaveBeenCalledOnce();
    expect(messages()[0].content).toContain("强制重开新对话");

    // Manual release clears both the active guard and persisted owner binding.
    restarted.releaseRiskGuard(alertBlocked.blocked.id);
    await restarted.flushDriftOwners();
    expect(restarted.getRiskGuards()).toEqual([]);
    expect(restarted.getDriftOwnerCount()).toBe(1);
    const rebound = restarted.inspectAccountRisk(db.settings, {
      request: {}, provider: "codex",
      credentials: { connectionId: "B", connectionName: "账号B" },
      caller: { apiKeyRecordId: "K1", apiKeyName: "李伟业", clientIp: ip1, thinkingLevel: "high" },
      sessionKey: getSessionRoutingKey({}, { prompt_cache_key: cache }, "K1"),
    });
    expect(rebound.blocked).toBeUndefined();
    restarted.commitDriftOwner(rebound.ctx);
    await restarted.flushDriftOwners();
    expect(restarted.getDriftOwnerCount()).toBe(2);
  });

  it("enforces bounded LRU capacity, 7-day TTL expiration, and synced reopen guard cleanup", async () => {
    const base = Date.now() - 10 * 60 * 1000;
    const entries = {};
    for (let i = 0; i < DRIFT_OWNER_MAX_ENTRIES; i++) {
      const digest = getSessionRoutingKey({}, { prompt_cache_key: `sess-${i}` }, "K1");
      entries[digest] = { c: "A", b: base + i, u: base + i };
    }
    fs.writeFileSync(ownerFile(), JSON.stringify({ version: 1, entries }), "utf8");
    delete globalThis.__ninerouterAccountRisk;
    vi.resetModules();
    const fresh = await import("@/sse/local/accountRisk.js");
    fresh.configureAccountRisk(normalizeRiskConfig({ drift: { mode: "protectOnly", action: "reopen" } }));
    const sendAs = (id, session) => fresh.inspectAccountRisk(db.settings, {
      request: {}, provider: "codex",
      credentials: { connectionId: id, connectionName: "账号" + id },
      caller: { apiKeyRecordId: "K1", apiKeyName: "李伟业", clientIp: ip1, thinkingLevel: "high" },
      sessionKey: getSessionRoutingKey({}, { prompt_cache_key: session }, "K1"),
    });
    expect(fresh.getDriftOwnerCount()).toBe(DRIFT_OWNER_MAX_ENTRIES);
    // Trigger a reopen guard for sess-1 (the next LRU eviction victim).
    expect(sendAs("B", "sess-1").blocked).toMatchObject({ rule: "drift", action: "reopen" });
    expect(fresh.getRiskGuards()).toHaveLength(1);
    // Keep sess-0 hot before committing one more session, so sess-1 AND its guard are evicted.
    expect(sendAs("A", "sess-0").blocked).toBeUndefined();
    const overflow = sendAs("A", "sess-overflow");
    expect(overflow.blocked).toBeUndefined();
    fresh.commitDriftOwner(overflow.ctx);
    await fresh.flushDriftOwners();
    expect(fresh.getDriftOwnerCount()).toBe(DRIFT_OWNER_MAX_ENTRIES);
    expect(fresh.getRiskGuards()).toEqual([]);
    const saved = JSON.parse(fs.readFileSync(ownerFile(), "utf8"));
    expect(Object.keys(saved.entries)).toHaveLength(DRIFT_OWNER_MAX_ENTRIES);
    // Hot sess-0 still blocks switching to B; evicted sess-1 can bind fresh to B.
    expect(sendAs("B", "sess-0").blocked).toMatchObject({ rule: "drift", action: "reopen" });
    expect(fresh.getRiskGuards()).toHaveLength(1);
    expect(sendAs("B", "sess-1").blocked).toBeUndefined();

    // After 7 days idle, sess-0 and its guard both expire and flush cleanly to disk.
    advance(DRIFT_OWNER_TTL_MS + 1);
    expect(fresh.getRiskGuards()).toEqual([]);
    await fresh.flushDriftOwners();
    expect(sendAs("B", "sess-0").blocked).toBeUndefined();
    expect(fresh.getDriftOwnerCount()).toBe(0);
    expect(JSON.parse(fs.readFileSync(ownerFile(), "utf8")).entries).toEqual({});
  });

  it("refreshes savedU during frequent active turns, flushes empty map on final expiry, and backs off on write errors", async () => {
    configure({ drift: { mode: "protectOnly", action: "reopen" } });
    const digest = getSessionRoutingKey({}, { prompt_cache_key: "active-chat" }, "K1");
    const t0 = Date.now();
    commitDriftOwner(visit({ id: "A", session: "active-chat" }).ctx);
    await flushDriftOwners();
    expect(JSON.parse(fs.readFileSync(ownerFile(), "utf8")).entries[digest].u).toBe(t0);

    // Send messages every 60s (< 5m interval) for 6 minutes.
    for (let i = 1; i <= 4; i++) {
      advance(60 * 1000);
      visit({ id: "A", session: "active-chat" });
      await flushDriftOwners();
    }
    expect(JSON.parse(fs.readFileSync(ownerFile(), "utf8")).entries[digest].u).toBe(t0);
    advance(60 * 1000); // 5 minutes since savedU
    visit({ id: "A", session: "active-chat" });
    await flushDriftOwners();
    expect(JSON.parse(fs.readFileSync(ownerFile(), "utf8")).entries[digest].u).toBe(t0 + DRIFT_OWNER_TOUCH_INTERVAL_MS);

    // Write failure backoff: force write error and confirm no write storm within 60s.
    const writeSpy = vi.spyOn(fs.promises, "writeFile").mockRejectedValue(new Error("ENOSPC"));
    advance(DRIFT_OWNER_TOUCH_INTERVAL_MS);
    visit({ id: "A", session: "active-chat" });
    await flushDriftOwners();
    expect(writeSpy).toHaveBeenCalledTimes(1);
    visit({ id: "A", session: "active-chat" });
    await flushDriftOwners();
    expect(writeSpy).toHaveBeenCalledTimes(1);
    // In-memory protection continues working despite disk failure.
    expect(visit({ id: "B", session: "active-chat" }).blocked).toMatchObject({ rule: "drift", action: "reopen" });
    // After backoff expires, disk write resumes and succeeds.
    writeSpy.mockRestore();
    advance(DRIFT_OWNER_RETRY_BACKOFF_MS);
    visit({ id: "A", session: "active-chat" });
    await flushDriftOwners();
    expect(JSON.parse(fs.readFileSync(ownerFile(), "utf8")).entries[digest].u).toBe(t0 + 2 * DRIFT_OWNER_TOUCH_INTERVAL_MS + DRIFT_OWNER_RETRY_BACKOFF_MS);

    // Final expiry via sweep() flushes an empty entries map to disk.
    advance(DRIFT_OWNER_TTL_MS + 1);
    visit({ id: "A", session: null });
    await flushDriftOwners();
    expect(JSON.parse(fs.readFileSync(ownerFile(), "utf8")).entries).toEqual({});
  });

  it("classifies router HTTP 400 drift reopen rejections as client risk blocks", () => {
    const info = getRequestErrorInfo({
      status: "FAILED 400",
      source: "router",
      message: "当前对话对应的账号已切换，为避免旧会话跨账号续聊触发风控降智，请直接新开一个对话继续使用。",
    });
    expect(info).toEqual({
      category: "client",
      summary: "风控拦截：旧会话跨账号，请新开对话",
      statusCode: 400,
    });
    expect(getRequestErrorInfo({ status: "FAILED 400", source: "router", message: "other" })).toMatchObject({
      category: "client",
      summary: "请求被路由策略拒绝",
    });
  });

  it("continues rejecting old sessions past MAX_GUARDS_PER_RULE and fails open on corrupt store", async () => {
    configure({ drift: { mode: "protectOnly", action: "reopen" } });
    for (let i = 0; i < 260; i++) {
      const first = visit({ id: "A", session: `mass-${i}` });
      commitDriftOwner(first.ctx);
      expect(visit({ id: "B", session: `mass-${i}` }).blocked).toMatchObject({ rule: "drift", action: "reopen" });
    }
    await flushDriftOwners();
    expect(getRiskGuards()).toHaveLength(256);

    // Corrupt store on restart fails open cleanly.
    fs.writeFileSync(ownerFile(), "{not-valid-json", "utf8");
    delete globalThis.__ninerouterAccountRisk;
    vi.resetModules();
    const restarted = await import("@/sse/local/accountRisk.js");
    expect(restarted.configureAccountRisk(db.settings.accountRisk)).toBe(true);
    expect(restarted.getDriftOwnerCount()).toBe(0);
    expect(restarted.inspectAccountRisk(db.settings, {
      request: {}, provider: "codex",
      credentials: { connectionId: "B", connectionName: "账号B" },
      caller: { apiKeyRecordId: "K1", apiKeyName: "李伟业", clientIp: ip1, thinkingLevel: "high" },
      sessionKey: getSessionRoutingKey({}, { prompt_cache_key: "mass-0" }, "K1"),
    }).blocked).toBeUndefined();
  });

  it("never falls back across combo models on a drift HTTP 400 response", async () => {
    const rejected = new Response(null, { status: 400, headers: { "x-9router-risk-rule": "drift" } });
    const handleSingleModel = vi.fn().mockResolvedValue(rejected);
    expect(await handleComboChat({ body: {}, models: ["a", "b"], handleSingleModel, log: { info: vi.fn() } })).toBe(rejected);
    expect(handleSingleModel).toHaveBeenCalledOnce();
  });
});
