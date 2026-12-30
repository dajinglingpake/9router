import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { upstream, refresh, usage, liveCodexUsage } = vi.hoisted(() => ({
  upstream: vi.fn(), refresh: vi.fn(), usage: vi.fn(), liveCodexUsage: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: upstream }));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: refresh,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("@/lib/providerUsage.js", () => ({
  loadConnectionUsage: usage,
  refreshAndUpdateCredentials: async connection => ({ connection }),
}));
vi.mock("open-sse/services/usage.js", async importOriginal => ({
  ...await importOriginal(),
  getCodexUsage: liveCodexUsage,
}));
vi.mock("@/sse/utils/logger.js", () => ({
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), maskKey: () => "test-key",
}));

const originalDataDir = process.env.DATA_DIR;
const MODEL = "gpt-6.1-sol";
const OVERLOAD = "Our servers are currently overloaded. Please try again later.";
let tempDir, db, routing, sessions, selection, limiter, loads, listeners, heldPermits;

beforeEach(async () => {
  heldPermits = [];
  listeners = Object.fromEntries(["beforeExit", "exit", "SIGINT", "SIGTERM"].map(event => [event, new Set(process.rawListeners(event))]));
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-session-failover-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
  upstream.mockReset();
  usage.mockReset().mockResolvedValue(null);
  liveCodexUsage.mockReset().mockResolvedValue({ limitReached: true });
  refresh.mockReset().mockImplementation(async (_provider, credentials) => credentials);
  db = await import("@/lib/db/index.js");
  await db.initDb();
  await db.updateSettings({ localCodexRouting: { accountStrategy: "least-loaded", quotaFailover: false } });
  routing = await import("@/sse/local/modelRouting.js");
  sessions = await import("@/sse/services/sessionRouting.js");
  selection = await import("@/sse/local/accountSelection.js");
  limiter = await import("@/sse/services/concurrencyLimiter.js");
  loads = await import("@/sse/local/accountLoad.js");
  limiter.__test__.reset();
  global.__ninerouterAccountSelection.cursors.clear();
  global.__ninerouterAccountSelection.reservations.clear();
  global.__ninerouterAccountRoutingLoads.clear();
});

afterEach(async () => {
  await global._requestErrorWrites?.pending;
  heldPermits.forEach(permit => permit.release());
  limiter?.__test__.reset();
  global._dbAdapter?.instance?.close?.();
  delete global._dbAdapter;
  for (const [event, original] of Object.entries(listeners)) {
    for (const listener of process.rawListeners(event)) {
      if (!original.has(listener)) process.removeListener(event, listener);
    }
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

async function account(name, maxConcurrency = 1) {
  const connection = await db.createProviderConnection({ provider: "codex", authType: "oauth", name, accessToken: "test-token", isActive: true });
  return db.updateProviderConnection(connection.id, { maxConcurrency });
}

async function occupy(connection, count = 1) {
  for (let i = 0; i < count; i++) {
    heldPermits.push(await loads.acquireAccountSlot({ scope: "account", id: connection.id, limit: connection.maxConcurrency, deadline: Date.now() + 1500 }));
  }
}

function sessionKey(sessionId = "failover-session") {
  return sessions.getSessionRoutingKey({ "x-session-id": sessionId }, {}, "test-caller");
}

function send(sessionId = "failover-session", clientIp = "unknown") {
  const body = { model: `cx/${MODEL}`, input: "hello", stream: false };
  const request = new Request("http://localhost/v1/responses", {
    method: "POST", headers: { "Content-Type": "application/json", ...(sessionId ? { "x-session-id": sessionId } : {}) }, body: JSON.stringify(body),
  });
  const caller = { headers: Object.fromEntries(request.headers), body, endpoint: "/v1/responses", apiKeyRecordId: "test-caller", clientIp };
  return routing.handleSingleModelChat(body, body.model, caller, request, null, new Set(), new Set(), Date.now() + 1500);
}

function overloaded() {
  return { success: false, status: 503, error: OVERLOAD, response: Response.json({ error: OVERLOAD }, { status: 503 }) };
}

function success() {
  return { success: true, response: Response.json({ ok: true }) };
}

describe("risk protection in the Codex dispatch path", () => {
  it("rejects conflicts before the account queue, leaves the account usable and never counts a local 429", async () => {
    const a = await account("risk-account");
    const { getModelRequestStats } = await import("@/lib/runtimeModelStats.js");
    const modelCalls = () => getModelRequestStats().find(item => item.connectionId === a.id)?.requests;
    const { getRiskGuards, releaseRiskGuard } = await import("@/sse/local/accountRisk.js");
    await db.updateSettings({ accountRisk: {
      multiIp: { mode: "protect", threshold: 2, durationMinutes: 1 },
      upstream: { mode: "protect", threshold: 1 },
    } });
    upstream.mockResolvedValue(success());
    expect((await send("one", "192.0.2.1")).status).toBe(200);
    await occupy(a);
    const blocked = await send("one", "192.0.2.2");
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("x-9router-error-source")).toBe("router");
    expect(blocked.headers.get("x-9router-risk-rule")).toBe("multiIp");
    expect(blocked.headers.get("retry-after")).toBe("60");
    expect((await blocked.json()).error.message.split("\n")[0]).toBe(
      "检测到当前共享账号同时在过多设备上使用，为避免触发上游风控，已临时暂停当前新增设备的请求（约 1 分钟后自动恢复）。请稍后再试。"
    );
    expect(upstream).toHaveBeenCalledOnce();
    expect(modelCalls()).toBe(1);
    expect(getRiskGuards().map(guard => guard.rule)).toEqual(["multiIp"]);
    expect(global.__ninerouterAccountSelection.reservations.size).toBe(0);
    expect((await db.getProviderConnectionById(a.id)).errorCode).toBeFalsy();
    heldPermits.pop().release();
    releaseRiskGuard(getRiskGuards()[0].id);
    expect((await send("one", "192.0.2.2")).status).toBe(200);
    expect(modelCalls()).toBe(2);
    expect((await db.getProviderConnectionById(a.id)).maxConcurrency).toBe(1);
  });

  it("shows the Key-specific device guidance and keeps Retry-After in seconds across the minute boundary", async () => {
    await account("key-risk");
    await db.updateSettings({ accountRisk: {
      multiIp: { mode: "protect", scope: "apiKey", threshold: 2, durationMinutes: 2 },
    } });
    upstream.mockResolvedValue(success());
    await send("one", "192.0.2.1");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const expiresAt = Date.now() + 120000;
      for (const [seconds, waitText] of [[120, "2 分钟"], [61, "2 分钟"], [60, "1 分钟"], [59, "59 秒"], [1, "1 秒"]]) {
        vi.setSystemTime(expiresAt - seconds * 1000);
        const blocked = await send("one", "192.0.2.2");
        expect(blocked.status).toBe(429);
        expect(blocked.headers.get("x-9router-error-source")).toBe("router");
        expect(blocked.headers.get("x-9router-risk-rule")).toBe("multiIp");
        expect(blocked.headers.get("retry-after")).toBe(String(seconds));
        expect((await blocked.json()).error.message).toBe(
          `检测到你的 API Key 同时在多台设备上使用，为避免触发上游风控，已临时暂停当前新增设备的请求（约 ${waitText}后自动恢复）。请先在原设备继续使用，避免同一 Key 多机同时运行。\n提示：请求频率受限。 请在 ${seconds} 秒后重试。`
        );
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("protects a session that is reassigned after account removal without blocking other sessions", async () => {
    const a = await account("original");
    const { getRiskGuards } = await import("@/sse/local/accountRisk.js");
    await db.updateSettings({ accountRisk: { drift: { mode: "protect" } } });
    upstream.mockResolvedValue(success());
    expect((await send("session-a")).status).toBe(200);
    await account("replacement");
    await db.updateProviderConnection(a.id, { isActive: false });
    const blocked = await send("session-a");
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("x-9router-risk-rule")).toBe("drift");
    expect(blocked.headers.get("x-9router-error-source")).toBe("router");
    expect(blocked.headers.get("retry-after")).toBe("600");
    expect((await blocked.json()).error.message.split("\n")[0]).toBe(
      "当前对话对应的账号已变更，为避免同一对话跨账号续聊触发风控，本次请求已暂停（约 10 分钟后自动恢复）。请直接新开一个对话继续使用即可。"
    );
    expect((await send("session-b")).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(getRiskGuards()[0].session).toBe(sessionKey("session-a").slice(0, 12));
  });

  it("blocks old sessions with non-retryable HTTP 400 in protectOnly reopen mode without calling the new account", async () => {
    const a = await account("strict-original");
    const { getRiskGuards, getDriftOwnerCount, releaseRiskGuard, flushDriftOwners } = await import("@/sse/local/accountRisk.js");
    const { getSessionBinding } = await import("@/sse/services/sessionRouting.js");
    await db.updateSettings({ accountRisk: { drift: { mode: "protectOnly", action: "reopen" } } });
    upstream.mockResolvedValue(success());
    expect((await send("strict-session-a")).status).toBe(200);
    await flushDriftOwners();
    await account("strict-replacement");
    await db.updateProviderConnection(a.id, { isActive: false });
    const blocked = await send("strict-session-a");
    expect(blocked.status).toBe(400);
    expect(blocked.headers.get("retry-after")).toBeNull();
    expect(blocked.headers.get("x-9router-risk-rule")).toBe("drift");
    expect(blocked.headers.get("x-9router-error-source")).toBe("router");
    expect((await blocked.json()).error.message).toBe(
      "当前对话对应的账号已切换，为避免旧会话跨账号续聊触发风控降智，请直接新开一个对话继续使用。"
    );
    // Original SQLite session binding must stay pinned to A while reopen blocks B.
    expect((await getSessionBinding(sessionKey("strict-session-a"), "codex"))?.connectionId).toBe(a.id);
    expect(upstream).toHaveBeenCalledOnce();
    // Re-enabling original account A resumes the session seamlessly.
    await db.updateProviderConnection(a.id, { isActive: true });
    expect((await send("strict-session-a")).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(2);
    // Disabling A again blocks B; brand-new session B succeeds immediately on B.
    await db.updateProviderConnection(a.id, { isActive: false });
    expect((await send("strict-session-b")).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(3);
    expect(getRiskGuards()).toMatchObject([{ rule: "drift", action: "reopen", expiresAt: null, session: sessionKey("strict-session-a").slice(0, 12) }]);
    expect(getDriftOwnerCount()).toBeGreaterThanOrEqual(2);
    releaseRiskGuard(getRiskGuards()[0].id);
    await flushDriftOwners();
  });

  it("does not self-block a brand-new session when its first account fails and retries onto another account", async () => {
    const a = await account("retry-first");
    const b = await account("retry-second");
    const { getDriftOwner, flushDriftOwners } = await import("@/sse/local/accountRisk.js");
    await db.updateSettings({
      accountRisk: { drift: { mode: "protectOnly", action: "reopen" } },
      localCodexRouting: { accountStrategy: "least-loaded", quotaFailover: true },
    });
    // First attempt picks A, hits quota exhaustion, retries onto B -> succeeds and locks to B.
    upstream
      .mockResolvedValueOnce({ status: 429, error: "You hit your usage limit", response: new Response(null, { status: 429 }) })
      .mockResolvedValueOnce(success());
    expect((await send("retry-new-session")).status).toBe(200);
    await flushDriftOwners();
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(getDriftOwner(sessionKey("retry-new-session"))).toBe(b.id);
    // Later switching away from B to a healthy replacement C is blocked with HTTP 400.
    await account("retry-third");
    await db.updateProviderConnection(b.id, { isActive: false });
    const blocked = await send("retry-new-session");
    expect(blocked.status).toBe(400);
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(a.id).not.toBe(b.id);
  });

  it("distinguishes an upstream 429 from the subsequent account cooldown response", async () => {
    await account("limited");
    const { getRiskGuards } = await import("@/sse/local/accountRisk.js");
    await db.updateSettings({ accountRisk: { upstream: { mode: "protect", threshold: 2 } } });
    upstream.mockImplementationOnce(async args => {
      args.onUpstreamStatus(429);
      return { status: 429, error: "route_rate_limit_exceeded", response: new Response(null, { status: 429 }), resetsAtMs: Date.now() + 60000 };
    });
    expect((await send()).status).toBe(429);
    expect((await send()).status).toBe(429);
    expect(upstream).toHaveBeenCalledOnce();
    expect(getRiskGuards()).toHaveLength(0);
  });
});

describe("credits policy during account routing", () => {
  it.each([false, true])("enforces the credits opt-in with the inherited strategy (allowed: %s)", async allowCredits => {
    const connection = await account("credits-account", 0);
    await db.updateSettings({ localCodexRouting: { accountStrategy: "inherit", allowCredits } });
    const { loadConnectionUsage } = await import("@/lib/providerUsage.js");
    loadConnectionUsage.mockResolvedValue({
      limitReached: true,
      credits: { hasCredits: true, unlimited: false, balance: 10 },
      quotas: { session: { used: 100, total: 100, resetAt: "2030-01-01T00:00:00Z" } },
    });
    upstream.mockResolvedValue(success());
    const response = await send(null);
    expect(response.status).toBe(allowCredits ? 200 : 429);
    if (allowCredits) expect(upstream).toHaveBeenCalledWith(expect.objectContaining({ credentials: expect.objectContaining({ connectionId: connection.id }) }));
    else expect(upstream).not.toHaveBeenCalled();
    loadConnectionUsage.mockResolvedValue(null);
  });

  it("selects an account with included quota when credits are disabled", async () => {
    const spent = await account("spent", 0), fresh = await account("fresh", 0);
    await db.updateSettings({ localCodexRouting: { accountStrategy: "inherit", allowCredits: false } });
    const { loadConnectionUsage } = await import("@/lib/providerUsage.js");
    loadConnectionUsage.mockImplementation(async connection => ({
      credits: { hasCredits: true, unlimited: false, balance: 10 },
      quotas: { session: { used: connection.id === spent.id ? 100 : 10, total: 100, resetAt: "2030-01-01T00:00:00Z" } },
    }));
    const selected = await selection.getProviderCredentials("codex", null, MODEL);
    expect(selected.connectionId).toBe(fresh.id);
    selected.releaseSelection?.();
    loadConnectionUsage.mockResolvedValue(null);
  });
});

describe("Gemini model-scoped availability", () => {
  const sendModel = model => {
    const body = { model: `gemini/${model}`, messages: [{ role: "user", content: "hi" }], stream: false };
    const request = new Request("http://localhost/v1/chat/completions", { method: "POST", body: JSON.stringify(body) });
    return routing.handleSingleModelChat(body, body.model, { body, headers: {}, endpoint: "/v1/chat/completions" }, request);
  };
  const create = () => db.createProviderConnection({ provider: "gemini", authType: "apikey", name: "Google", apiKey: "fixture", isActive: true });

  it("keeps model high demand isolated and preserves the upstream error after exhausting fallback accounts", async () => {
    const conn = await create();
    upstream.mockResolvedValueOnce({ success: false, status: 503, error: "This model is currently experiencing high demand.", response: new Response(null, { status: 503 }) });
    const busy = await sendModel("gemma-4-31b-it");
    expect(busy.status).toBe(503);
    expect(busy.headers.get("x-9router-error-source")).toBe("upstream");
    const saved = await db.getProviderConnectionById(conn.id);
    expect(Date.parse(saved["modelLock_gemma-4-31b-it"])).toBeGreaterThan(Date.now());
    expect(saved.modelLock___all).toBeFalsy();
    const cooldown = await sendModel("gemma-4-31b-it");
    expect(cooldown.headers.get("x-9router-error-source")).toBe("router");
    upstream.mockResolvedValueOnce(success());
    expect(await (await sendModel("gemini-3.8-flash")).json()).toEqual({ ok: true });
    const message = "This model is no longer available to new users. " + "Detail ".repeat(45) + "end of upstream error";
    upstream.mockResolvedValueOnce({ success: false, status: 404, error: message, response: new Response(null, { status: 404 }) });
    const missing = await sendModel("gemini-2.5-flash");
    expect(missing.status).toBe(404);
    expect(missing.headers.get("x-9router-error-source")).toBe("upstream");
    expect((await missing.json()).error.message).toContain("end of upstream error");
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it("still respects a general Google outage across models", async () => {
    await create();
    upstream.mockResolvedValueOnce(overloaded());
    expect((await sendModel("gemma-4-31b-it")).status).toBe(503);
    const blocked = await sendModel("gemini-3.8-flash");
    expect(blocked.headers.get("x-9router-error-source")).toBe("router");
    expect(upstream).toHaveBeenCalledTimes(1);
  });
});

describe("stable account bindings during overload", () => {
  it("continues a trial request after cooldown without changing its account, model or conversation", async () => {
    await db.updateSettings({ customPromptEnabled: true, customPrompt: "A normal chat-only instruction." });
    const connection = await account("trial-account");
    await db.updateProviderConnection(connection.id, { isActive: false, accountCooldownMinMs: 1000, accountCooldownMaxMs: 1000 });
    await account("other-account");
    const { createTrialSession } = await import("@/sse/local/codexTrialSession.js");
    const { handleChat } = await import("@/sse/local/chat.js");
    const job = createTrialSession(connection.id, MODEL, "xhigh");
    const input = [{ type: "function_call_output", call_id: "existing-work", output: "index.html already written; continue the animation" }];
    upstream.mockResolvedValueOnce(overloaded()).mockImplementationOnce(async args => {
      await args.onRequestSuccess();
      return { success: true, response: new Response('event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","model":"gpt-6.1-sol"}}\n\n', {
        headers: { "Content-Type": "text/event-stream" },
      }) };
    });
    try {
      const response = await handleChat(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { Authorization: `Bearer ${job.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: MODEL, input, stream: true }),
      }));
      expect(job.session.cooldown.until).toBeGreaterThan(Date.now());
      expect(loads.getAccountActiveCount(connection.id)).toBe(0);
      expect(await response.text()).toContain("response.completed");
      expect(upstream).toHaveBeenCalledTimes(2);
      for (const [args] of upstream.mock.calls) {
        expect(args.customPromptEnabled).toBe(false);
        expect(args.connectionId).toBe(connection.id);
        expect(args.modelInfo).toEqual({ provider: "codex", model: MODEL });
        expect(args.body.input).toEqual(input);
        expect(args.body.reasoning.effort).toBe("xhigh");
      }
      expect(job.session).toMatchObject({ requests: 2, errors: 1, cooldownRetries: 1, cooldown: null });
      expect(loads.getAccountActiveCount(connection.id)).toBe(0);
      expect((await db.getProviderConnectionById(connection.id)).isActive).toBe(false);
    } finally { job.revoke(); }
  });

  it.each(["inherit", "quota-priority", "fill-first", "least-loaded", "round-robin"])("balances new sessions but preserves busy bindings with %s", async accountStrategy => {
    const busy = await account("busy-high-quota", 0), idle = await account("idle-overload-history", 0);
    await db.updateSettings({ localCodexRouting: { accountStrategy, quotaFailover: false } });
    await db.updateProviderConnection(idle.id, { errorCode: 503, lastErrorAt: new Date().toISOString() });
    await occupy(busy, 4);
    const { loadConnectionUsage } = await import("@/lib/providerUsage.js");
    loadConnectionUsage.mockImplementation(async connection => ({ quotas: { session: { used: connection.id === busy.id ? 0 : 80, total: 100 } } }));

    for (const bound of [false, true]) {
      const key = sessionKey(`idle-first-${bound}`);
      if (bound) await sessions.bindSession(key, "codex", busy.id);
      const selected = await selection.getProviderCredentials("codex", null, MODEL, { sessionKey: key });
      expect(selected.connectionId).toBe(bound ? busy.id : idle.id);
      expect((await sessions.getSessionBinding(key, "codex")).connectionId).toBe(bound ? busy.id : idle.id);
      selected.releaseSelection?.();
    }
  });

  it("spreads ten simultaneous selections across ten unlimited accounts even when eight have overload history", async () => {
    await db.updateSettings({ localCodexRouting: { accountStrategy: "quota-priority", quotaFailover: true } });
    const accounts = [];
    for (let i = 0; i < 10; i++) {
      const connection = await account(`account-${i}`, 0);
      accounts.push(connection);
      if (i < 8) await db.updateProviderConnection(connection.id, { errorCode: 503, lastErrorAt: new Date().toISOString() });
    }
    const selected = await Promise.all(accounts.map((_, i) => selection.getProviderCredentials("codex", null, MODEL, { sessionKey: sessionKey(`parallel-${i}`) })));
    expect(new Set(selected.map(item => item.connectionId))).toEqual(new Set(accounts.map(item => item.id)));
    for (const credentials of selected) {
      heldPermits.push(await loads.acquireAccountSlot({ scope: "account", id: credentials.connectionId, limit: 0 }, credentials.releaseSelection));
    }
    expect(accounts.map(connection => loads.getAccountActiveCount(connection.id))).toEqual(Array(10).fill(1));
    expect(global.__ninerouterAccountSelection.reservations.size).toBe(0);
  });

  it("keeps a busy binding even when another account has less work", async () => {
    const busy = await account("busy", 0), lessBusy = await account("less-busy", 0);
    await db.updateSettings({ localCodexRouting: { accountStrategy: "quota-priority", quotaFailover: false } });
    await db.updateProviderConnection(lessBusy.id, { errorCode: 503, lastErrorAt: new Date().toISOString() });
    await occupy(busy, 4);
    await occupy(lessBusy, 1);
    await sessions.bindSession(sessionKey(), "codex", busy.id);
    const selected = await selection.getProviderCredentials("codex", null, MODEL, { sessionKey: sessionKey() });
    expect(selected.connectionId).toBe(busy.id);
    expect((await sessions.getSessionBinding(sessionKey(), "codex")).connectionId).toBe(busy.id);
    selected.releaseSelection?.();
  });

  it("keeps an equally loaded healthy binding instead of moving it just for a higher quota", async () => {
    const a = await account("a", 0), b = await account("b", 0);
    await db.updateSettings({ localCodexRouting: { accountStrategy: "quota-priority", quotaFailover: false } });
    await occupy(a);
    await occupy(b);
    await sessions.bindSession(sessionKey(), "codex", a.id);
    const { loadConnectionUsage } = await import("@/lib/providerUsage.js");
    loadConnectionUsage.mockImplementation(async connection => ({ quotas: { session: { used: connection.id === a.id ? 80 : 0, total: 100 } } }));
    const selected = await selection.getProviderCredentials("codex", null, MODEL, { sessionKey: sessionKey() });
    expect(selected.connectionId).toBe(a.id);
    selected.releaseSelection?.();
  });

  it("does not use an idle cooling account even when the healthy account is busy", async () => {
    const cooling = await account("cooling", 0), busy = await account("busy", 0);
    limiter.pauseAccountQueue(cooling.id, Date.now() + 30_000);
    await occupy(busy, 4);
    const selected = await selection.getProviderCredentials("codex", null, MODEL, { sessionKey: sessionKey() });
    expect(selected.connectionId).toBe(busy.id);
    selected.releaseSelection?.();
  });

  it("chooses the shorter queue when all limited accounts are full, even with overload history", async () => {
    const a = await account("queued"), b = await account("not-queued");
    await occupy(a);
    await occupy(b);
    await db.updateProviderConnection(b.id, { errorCode: 503, lastErrorAt: new Date().toISOString() });
    const abort = new AbortController();
    const waiting = loads.acquireAccountSlot({ scope: "account", id: a.id, limit: 1, deadline: Date.now() + 1500, signal: abort.signal });
    waiting.catch(() => {});
    try {
      expect(limiter.__test__.snapshot("account", a.id).queued).toBe(1);
      const selected = await selection.getProviderCredentials("codex", null, MODEL, { sessionKey: sessionKey() });
      expect(selected.connectionId).toBe(b.id);
      selected.releaseSelection?.();
    } finally {
      abort.abort();
      await expect(waiting).rejects.toMatchObject({ code: "queue_aborted" });
    }
  });

  it.each(["inherit", "quota-priority", "fill-first", "least-loaded", "round-robin"])("deprioritizes recovered overload accounts ahead of the %s strategy", async accountStrategy => {
    const a = await account("overloaded-high-quota"), b = await account("healthy-low-quota");
    await db.updateSettings({ localCodexRouting: { accountStrategy, quotaFailover: false }, fallbackStrategy: "round-robin" });
    await db.updateProviderConnection(a.id, { errorCode: 503, lastErrorAt: new Date().toISOString() });
    await db.updateProviderConnection(a.id, { testStatus: "active" });
    const { loadConnectionUsage } = await import("@/lib/providerUsage.js");
    loadConnectionUsage.mockImplementation(async connection => ({ quotas: { session: { used: connection.id === a.id ? 0 : 80, total: 100 } } }));
    for (let i = 0; i < 3; i++) {
      const selected = await selection.getProviderCredentials("codex", null, MODEL, { sessionKey: sessionKey(`new-${i}`) });
      expect(selected.connectionId).toBe(b.id);
      selected.releaseSelection?.();
    }
  });

  it("keeps a recovered binding despite its overload history", async () => {
    const a = await account("a");
    await account("b");
    await sessions.bindSession(sessionKey(), "codex", a.id);
    await db.updateProviderConnection(a.id, { errorCode: 503, lastErrorAt: new Date().toISOString() });
    await db.updateProviderConnection(a.id, { testStatus: "active" });
    const selected = await selection.getProviderCredentials("codex", null, MODEL, { sessionKey: sessionKey() });
    expect(selected.connectionId).toBe(a.id);
    expect((await sessions.getSessionBinding(sessionKey(), "codex")).connectionId).toBe(a.id);
    selected.releaseSelection?.();
  });

  it("uses an overload account as fallback but never while it is cooling down", async () => {
    const a = await account("a"), b = await account("b");
    await db.updateProviderConnection(a.id, { errorCode: 503, lastErrorAt: new Date().toISOString() });
    await db.updateProviderConnection(b.id, { errorCode: 429, [`modelLock_${MODEL}`]: new Date(Date.now() + 30_000).toISOString() });
    const selected = await selection.getProviderCredentials("codex", null, MODEL);
    expect(selected.connectionId).toBe(a.id);
    limiter.pauseAccountQueue(a.id, Date.now() + 30_000);
    expect(await selection.getProviderCredentials("codex", null, MODEL)).toMatchObject({ allRateLimited: true });
  });

  it("restores ordinary selection after clearing overload history", async () => {
    const a = await account("a"), b = await account("b");
    await db.updateSettings({ localCodexRouting: { accountStrategy: "fill-first", quotaFailover: false } });
    await db.updateProviderConnection(a.id, { errorCode: 503, lastErrorAt: new Date().toISOString() });
    const warningRepo = await import("@/lib/db/repos/accountOverloadWarningsRepo.js");
    expect((await selection.getProviderCredentials("codex", null, MODEL)).connectionId).toBe(b.id);
    const warning = (await warningRepo.getAccountOverloadWarnings(a.id))[a.id];
    await warningRepo.dismissAccountOverloadWarning(a.id, warning.eventId);
    expect((await selection.getProviderCredentials("codex", null, MODEL)).connectionId).toBe(a.id);
  });

  it.each([false, true])("returns 503 without switching accounts or losing the binding (quota failover: %s)", async quotaFailover => {
    const a = await account("a"), b = await account("b");
    await db.updateSettings({ localCodexRouting: { accountStrategy: "least-loaded", quotaFailover } });
    await sessions.bindSession(sessionKey(), "codex", a.id);
    const failure = overloaded();
    const cancel = vi.spyOn(failure.response.body, "cancel");
    upstream.mockResolvedValueOnce(failure).mockImplementation(async () => success());

    const response = await send();
    expect(response.status).toBe(503);
    expect((await response.json()).error.message).toContain(OVERLOAD);
    expect(response.headers.get("Retry-After")).not.toBeNull();
    expect(upstream.mock.calls.map(([args]) => args.connectionId)).toEqual([a.id]);
    expect(cancel).toHaveBeenCalledOnce();
    expect(await sessions.getSessionBinding(sessionKey(), "codex")).toEqual({ provider: "codex", connectionId: a.id });
    expect(loads.getAccountActiveCount(a.id)).toBe(0);
    expect(loads.getAccountActiveCount(b.id)).toBe(0);
    expect((await db.getProviderConnectionById(a.id)).errorCode).toBe(503);

    expect((await send()).status).toBe(503);
    expect(upstream).toHaveBeenCalledOnce();
    expect((await db.getProviderConnectionById(b.id)).errorCode).toBeFalsy();

    limiter.__test__.reset();
    await db.updateProviderConnection(a.id, { testStatus: "active", errorCode: null, modelLock___all: null });
    expect(await (await send()).json()).toEqual({ ok: true });
    expect(upstream.mock.calls.at(-1)[0].connectionId).toBe(a.id);
  });

  it("returns the bound account's cooldown without contacting another account", async () => {
    const a = await account("a");
    await account("b");
    await sessions.bindSession(sessionKey(), "codex", a.id);
    await db.updateProviderConnection(a.id, { errorCode: 503, modelLock___all: new Date(Date.now() + 30_000).toISOString() });
    upstream.mockResolvedValue(success());

    const response = await send();
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).not.toBeNull();
    expect(upstream).not.toHaveBeenCalled();
    expect((await sessions.getSessionBinding(sessionKey(), "codex")).connectionId).toBe(a.id);
  });

  it.each([429, 503])("never binds a new session to an account with a persisted %i cooldown", async (status) => {
    const a = await account("a"), b = await account("b");
    await db.updateProviderConnection(a.id, { errorCode: status, [`modelLock_${MODEL}`]: new Date(Date.now() + 30_000).toISOString() });

    const credentials = await selection.getProviderCredentials("codex", null, MODEL, { sessionKey: sessionKey() });
    expect(credentials.connectionId).toBe(b.id);
    credentials.releaseSelection?.();
    expect((await sessions.getSessionBinding(sessionKey(), "codex")).connectionId).toBe(b.id);
  });

  it.each([false, true])("skips runtime queue cooldown even when the database is healthy (existing binding: %s)", async (bound) => {
    const a = await account("a"), b = await account("b");
    if (bound) await sessions.bindSession(sessionKey(), "codex", a.id);
    limiter.pauseAccountQueue(a.id, Date.now() + 30_000);

    const credentials = await selection.getProviderCredentials("codex", null, MODEL, { sessionKey: sessionKey() });
    expect(credentials).toMatchObject(bound ? { sessionUnavailable: true, lastErrorCode: 503, retryAfter: expect.any(String) } : { connectionId: b.id });
    credentials.releaseSelection?.();
    expect((await sessions.getSessionBinding(sessionKey(), "codex")).connectionId).toBe(bound ? a.id : b.id);
  });

  it("leaves a new session unbound when every account is cooling down", async () => {
    const a = await account("a");
    limiter.pauseAccountQueue(a.id, Date.now() + 30_000);

    expect(await selection.getProviderCredentials("codex", null, MODEL, { sessionKey: sessionKey() }))
      .toMatchObject({ allRateLimited: true, retryAfter: expect.any(String) });
    expect(await sessions.getSessionBinding(sessionKey(), "codex")).toBeNull();
    expect(global.__ninerouterAccountSelection.reservations.size).toBe(0);
  });

  it("does not spread one overloaded request across the other nine accounts", async () => {
    const a = await account("a");
    const others = [];
    for (let i = 0; i < 9; i++) others.push(await account(`other-${i}`));
    await sessions.bindSession(sessionKey(), "codex", a.id);
    upstream.mockImplementation(async () => overloaded());

    const response = await send();
    expect(response.status).toBe(503);
    expect((await response.json()).error.message).toContain(OVERLOAD);
    expect(upstream.mock.calls.map(([args]) => args.connectionId)).toEqual([a.id]);
    expect(loads.getAccountActiveCount(a.id)).toBe(0);
    for (const other of others) expect((await db.getProviderConnectionById(other.id)).errorCode).toBeFalsy();
    expect(global.__ninerouterAccountSelection.reservations.size).toBe(0);
  });

  it("does not retry 503 on another account even without a session identifier", async () => {
    await account("a");
    await account("b");
    upstream.mockImplementation(async () => overloaded());
    expect((await send(null)).status).toBe(503);
    expect(upstream).toHaveBeenCalledOnce();
    expect(global.__ninerouterAccountSelection.reservations.size).toBe(0);
  });

  it("switches an unbound request when the stream is rejected during the Codex handshake", async () => {
    const a = await account("a"), b = await account("b");
    upstream.mockResolvedValueOnce({ ...overloaded(), codexStartupOverload: true }).mockResolvedValueOnce(success());

    expect(await (await send(null)).json()).toEqual({ ok: true });
    expect(upstream.mock.calls.map(([args]) => [args.connectionId, args.credentials.availableAccountCount]))
      .toEqual([[a.id, 2], [b.id, 1]]);
    expect((await db.getProviderConnectionById(a.id)).errorCode).toBe(503);
  });

  it("keeps a route 429 until Retry-After even when quota is available", async () => {
    const a = await account("a");
    await sessions.bindSession(sessionKey(), "codex", a.id);
    const { parseUpstreamError } = await import("open-sse/utils/error.js");
    const error = '{"error":{"code":"route_rate_limit_exceeded","message":"Rate limit exceeded"}}';
    const response = new Response(error, { status: 429, headers: { "Retry-After": "20" } });
    const { resetsAtMs: reset } = await parseUpstreamError(response.clone());
    liveCodexUsage.mockResolvedValue({ limitReached: false });
    upstream.mockResolvedValueOnce({
      success: false, status: 429, error, resetsAtMs: reset, response,
    }).mockResolvedValue(success());

    expect((await send()).status).toBe(429);
    const blocked = await send();
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(liveCodexUsage).not.toHaveBeenCalled();
    expect(upstream).toHaveBeenCalledOnce();
    const saved = await db.getProviderConnectionById(a.id);
    expect(saved).toMatchObject({ errorCode: 429, lastError: error });
    expect(Date.parse(saved[`modelLock_${MODEL}`])).toBeGreaterThanOrEqual(reset);

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const until = Date.parse(saved[`modelLock_${MODEL}`]);
      vi.setSystemTime(until - 1);
      expect((await send()).status).toBe(429);
      vi.setSystemTime(until);
      expect(await (await send()).json()).toEqual({ ok: true });
      expect(upstream).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let a late success erase a concurrent Codex 429", async () => {
    const a = await account("a", 2);
    const { markAccountUnavailable } = await import("@/sse/local/accountHealth.js");
    const reset = Date.now() + 20_000;
    upstream.mockImplementationOnce(async ({ onRequestSuccess }) => {
      await markAccountUnavailable(a.id, 429, "Rate limit exceeded", "codex", MODEL, reset);
      await onRequestSuccess();
      return success();
    });
    expect(await (await send()).json()).toEqual({ ok: true });
    const saved = await db.getProviderConnectionById(a.id);
    expect(saved.errorCode).toBe(429);
    expect(Date.parse(saved[`modelLock_${MODEL}`])).toBeGreaterThanOrEqual(reset);
  });

  it("keeps the longest Codex Retry-After across concurrent responses and both selectors", async () => {
    const a = await account("a");
    const shared = await import("@/sse/services/auth.js");
    const reset = Date.now() + 3_600_000;
    await shared.markAccountUnavailable(a.id, 429, "route_rate_limit_exceeded: quota exceeded", "codex", MODEL, reset);
    await shared.markAccountUnavailable(a.id, 429, "Rate limit exceeded", "codex", MODEL, Date.now() + 5_000);
    await shared.clearAccountError(a.id, a, MODEL);

    for (const selector of [shared, selection]) {
      const result = await selector.getProviderCredentials("codex", null, MODEL);
      expect(result).toMatchObject({ allRateLimited: true, lastErrorCode: 429 });
      expect(Date.parse(result.retryAfter)).toBeGreaterThanOrEqual(reset);
    }
    expect(liveCodexUsage).not.toHaveBeenCalled();
  });

  it("does not treat a successful Codex credential test as a cooldown reset", async () => {
    const a = await account("a");
    const until = new Date(Date.now() + 20_000).toISOString();
    const lock = { errorCode: 429, [`modelLock_${MODEL}`]: until };
    await db.updateProviderConnection(a.id, lock);
    const { testSingleConnection } = await import("@/app/api/providers/[id]/test/testUtils.js");
    const probe = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("bad request", { status: 400 }));
    try {
      expect((await testSingleConnection(a.id)).valid).toBe(true);
      expect(await db.getProviderConnectionById(a.id)).toMatchObject(lock);
    } finally {
      probe.mockRestore();
    }
  });

  it("does not block other users on a shared maxConcurrency=1 account during apiKey cooldown wait", async () => {
    const a = await account("shared-risk", 1);
    await db.updateSettings({ accountRisk: {
      frequency: { mode: "protect", scope: "apiKey", hourlyRequests: 2, intervalMs: 5000, durationMinutes: 1 },
    } });
    const sendFor = (keyId, sessionId, signal) => {
      const body = { model: `cx/${MODEL}`, input: "hello", stream: false };
      const request = new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-session-id": sessionId },
        body: JSON.stringify(body),
        signal,
      });
      const caller = { headers: Object.fromEntries(request.headers), body, endpoint: "/v1/responses", apiKeyRecordId: keyId, clientIp: "192.0.2.1" };
      return routing.handleSingleModelChat(body, body.model, caller, request, null, new Set(), new Set(), Date.now() + 6000);
    };

    upstream.mockResolvedValue(success());
    expect((await sendFor("key-bad", "s1")).status).toBe(200);

    // Second request from key-bad triggers the apiKey frequency cooldown guard and
    // enters preSlot cooldown wait without acquiring the shared account slot.
    const abort = new AbortController();
    const slowPromise = sendFor("key-bad", "s2", abort.signal);
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(loads.getAccountActiveCount(a.id)).toBe(0);

    // Normal user on the same maxConcurrency=1 shared account finishes immediately.
    const normalStart = Date.now();
    const normalResponse = await sendFor("key-good", "s-good");
    expect(normalResponse.status).toBe(200);
    expect(Date.now() - normalStart).toBeLessThan(1000);

    // Aborting the waiting caller returns 499 promptly with zero slot leak.
    abort.abort();
    expect((await slowPromise).status).toBe(499);
    expect(loads.getAccountActiveCount(a.id)).toBe(0);
    expect(limiter.getConcurrencySnapshot().filter(item => item.scope === "account")).toEqual([]);
  });

  it("caps abnormal Codex 429 Retry-After deadlines at 24 hours", async () => {
    const a = await account("cap-test");
    const { markAccountUnavailable } = await import("@/sse/local/accountHealth.js");
    const { MAX_CODEX_RETRY_AFTER_MS } = await import("open-sse/config/errorConfig.js");
    const tenDaysLater = Date.now() + 10 * 24 * 60 * 60 * 1000;
    const { cooldownMs } = await markAccountUnavailable(a.id, 429, "Rate limit exceeded", "codex", MODEL, tenDaysLater);
    expect(cooldownMs).toBeLessThanOrEqual(MAX_CODEX_RETRY_AFTER_MS);
    expect(cooldownMs).toBeGreaterThan(MAX_CODEX_RETRY_AFTER_MS - 10_000);
    const saved = await db.getProviderConnectionById(a.id);
    expect(Date.parse(saved[`modelLock_${MODEL}`]) - Date.now()).toBeLessThanOrEqual(MAX_CODEX_RETRY_AFTER_MS);
  });

  it("releases a recovered quota window without dropping a simultaneous model throttle", async () => {
    const a = await account("a");
    const shared = await import("@/sse/services/auth.js");
    await shared.markAccountUnavailable(a.id, 429, "Rate limit exceeded", "codex", MODEL, Date.now() + 20_000);
    await shared.markAccountUnavailable(a.id, 429, "usage_limit_reached", "codex", MODEL, Date.now() + 60_000);
    liveCodexUsage.mockResolvedValue({ limitReached: false });
    const result = await selection.getProviderCredentials("codex", null, MODEL);
    expect(result).toMatchObject({ allRateLimited: true, lastErrorCode: 429 });
    const saved = await db.getProviderConnectionById(a.id);
    expect(saved["modelLock_codex-quota-normal"]).toBeNull();
    expect(Date.parse(saved[`modelLock_${MODEL}`])).toBeGreaterThan(Date.now());
    expect(liveCodexUsage).toHaveBeenCalledOnce();
  });

  it("reopens the same bound account after a quota reset outside 9router", async () => {
    const a = await account("a");
    await account("b");
    await sessions.bindSession(sessionKey(), "codex", a.id);
    const { markAccountUnavailable } = await import("@/sse/local/accountHealth.js");
    await markAccountUnavailable(a.id, 429, "usage_limit_reached", "codex", MODEL, Date.now() + 60_000);
    liveCodexUsage.mockResolvedValue({ limitReached: false });
    upstream.mockResolvedValueOnce(success());

    expect(await (await send()).json()).toEqual({ ok: true });
    expect(upstream.mock.calls[0][0].connectionId).toBe(a.id);
    expect((await db.getProviderConnectionById(a.id))["modelLock_codex-quota-normal"]).toBeNull();
    expect(liveCodexUsage).toHaveBeenCalledOnce();
  });

  it("preserves the persisted binding and returns promptly when there is no replacement", async () => {
    const a = await account("a");
    await sessions.bindSession(sessionKey(), "codex", a.id);
    upstream.mockResolvedValue(overloaded());

    const response = await send();
    expect(response.status).toBe(503);
    expect((await response.json()).error.message).toContain(OVERLOAD);
    expect(response.headers.get("Retry-After")).not.toBeNull();
    expect(upstream).toHaveBeenCalledOnce();
    expect((await sessions.getSessionBinding(sessionKey(), "codex")).connectionId).toBe(a.id);
  });

  it.each([400, 429])("keeps existing session behavior for a %i without quota failover", async (status) => {
    const a = await account("a");
    await account("b");
    await sessions.bindSession(sessionKey(), "codex", a.id);
    upstream.mockResolvedValue({ success: false, status, error: "request failed", response: Response.json({}, { status }) });

    const response = await send();
    expect(response.status).toBe(status);
    expect(upstream).toHaveBeenCalledOnce();
    expect((await sessions.getSessionBinding(sessionKey(), "codex")).connectionId).toBe(a.id);
  });

  it.each([
    [400, '[400]: {"error":{"message":"Missing required parameter: \'input[37].status\'.","code":"missing_required_parameter"}}', "请求参数或协议格式错误。"],
    [429, "rate_limit_exceeded", "请求频率受限。"],
  ])("appends only the matching hint to a bound session's %i error", async (status, message, hint) => {
    const a = await account("a");
    await sessions.bindSession(sessionKey(), "codex", a.id);
    upstream.mockResolvedValue({ success: false, status, error: message, response: Response.json({}, { status }) });

    const response = await send();
    expect(response.status).toBe(status);
    expect((await response.json()).error.message).toBe(`${message}\n提示：${hint}`);
    expect(upstream).toHaveBeenCalledOnce();
    expect((await sessions.getSessionBinding(sessionKey(), "codex")).connectionId).toBe(a.id);
  });

  it.each([
    [OVERLOAD, "上游服务过载。"],
    ["[503]: upstream connect error or disconnect/reset before headers. reset reason: connection timeout", "连接或响应超时。"],
  ])("preserves the raw error through cooldown and keeps hints out of logs: %s", async (message, hint) => {
    const a = await account("a");
    await db.updateProviderConnection(a.id, { accountCooldownMinMs: 30_000, accountCooldownMaxMs: 30_000 });
    await sessions.bindSession(sessionKey(), "codex", a.id);
    upstream.mockResolvedValue({ success: false, status: 503, error: message, response: Response.json({}, { status: 503 }) });

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await send();
      expect(response.status).toBe(503);
      const seconds = Number(response.headers.get("Retry-After"));
      expect(seconds).toBeGreaterThan(0);
      expect((await response.json()).error.message).toBe(`${message}\n提示：${hint} 请在 ${seconds} 秒后重试。`);
    }
    expect(upstream).toHaveBeenCalledOnce();
    expect((await sessions.getSessionBinding(sessionKey(), "codex")).connectionId).toBe(a.id);
    const { getRequestErrors } = await import("@/lib/db/repos/requestErrorsRepo.js");
    const { items } = await getRequestErrors();
    expect(items).toHaveLength(1);
    expect(items[0].message).toBe(message);
  });

  it("uses the thrown network cause without rewriting the error message", async () => {
    await account("a");
    upstream.mockRejectedValue(new Error("fetch failed", { cause: { code: "ETIMEDOUT" } }));

    const response = await send();
    expect(response.status).toBe(502);
    expect((await response.json()).error.message).toBe("fetch failed\n提示：连接或响应超时。");
    const { getRequestErrors } = await import("@/lib/db/repos/requestErrorsRepo.js");
    const { items } = await getRequestErrors();
    expect(items).toHaveLength(1);
    expect(items[0].message).toBe("fetch failed");
  });

  it("preserves automatic migration on quota exhaustion when it is enabled", async () => {
    const a = await account("a"), b = await account("b");
    await db.updateSettings({ localCodexRouting: { accountStrategy: "least-loaded", quotaFailover: true } });
    await sessions.bindSession(sessionKey(), "codex", a.id);
    upstream.mockResolvedValueOnce({ success: false, status: 429, error: "usage_limit_reached", response: Response.json({}, { status: 429 }) })
      .mockResolvedValueOnce(success());

    expect(await (await send()).json()).toEqual({ ok: true });
    expect(upstream.mock.calls.map(([args]) => args.connectionId)).toEqual([a.id, b.id]);
    expect((await sessions.getSessionBinding(sessionKey(), "codex")).connectionId).toBe(b.id);
  });

  it.each(["selection", "queued", "upstream"])("keeps an API Key on its account and reports both windows on %s exhaustion", async stage => {
    const a = await account("a");
    await account("b");
    await db.updateSettings({ localCodexRouting: { apiKeyAffinity: true, quotaFailover: false } });
    const { bindApiKey, getApiKeyBinding, getApiKeyRoutingKey } = await import("@/sse/local/apiKeyRouting.js");
    const key = getApiKeyRoutingKey("codex", "test-caller");
    await bindApiKey(key, "codex", a.id);
    const sessionReset = "2030-01-01T00:00:00Z", weeklyReset = "2030-01-04T05:30:00Z";
    let depleted = stage === "selection";
    usage.mockImplementation(async c => ({ quotas: {
      session: { used: c.id === a.id && depleted ? 100 : 15, total: 100, resetAt: sessionReset },
      weekly: { used: c.id === a.id ? 27 : 2, total: 100, resetAt: weeklyReset },
    } }));
    if (stage === "queued") {
      const { markCodexQuotaUnavailable } = await import("@/sse/local/quotaRouting.js");
      refresh.mockImplementationOnce(async (_, credentials) => {
        depleted = true;
        await markCodexQuotaUnavailable(a.id, 429, "usage_limit_reached", "codex", MODEL, Date.parse(sessionReset));
        return credentials;
      });
    }
    upstream.mockImplementation(async () => {
      depleted = true;
      return { success: false, status: 429, error: "usage_limit_reached", resetsAtMs: Date.parse(sessionReset), response: Response.json({}, { status: 429 }) };
    });
    for (const id of [null, "another-chat"]) {
      const response = await send(id);
      expect(response.status).toBe(429);
      const message = (await response.json()).error.message;
      expect(message).toContain("当前 API Key 绑定的账号额度已用尽，已保留原账号。");
      expect(message).toContain("5 小时额度：剩余 0.0%；重置时间：2030/1/1 08:00:00。");
      expect(message).toContain("每周额度：剩余 73.0%；重置时间：2030/1/4 13:30:00。");
      expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect((await getApiKeyBinding(key)).connectionId).toBe(a.id);
    }
    expect(upstream.mock.calls.map(([args]) => args.connectionId)).toEqual(stage === "upstream" ? [a.id] : []);
  });

  it.each(["selection", "upstream"])("rebinds an API Key on %s exhaustion when failover is enabled", async stage => {
    const a = await account("a"), b = await account("b");
    await db.updateSettings({ localCodexRouting: { apiKeyAffinity: true, quotaFailover: true } });
    const { bindApiKey, getApiKeyBinding, getApiKeyRoutingKey } = await import("@/sse/local/apiKeyRouting.js");
    const key = getApiKeyRoutingKey("codex", "test-caller");
    await bindApiKey(key, "codex", a.id);
    if (stage === "selection") usage.mockImplementation(async c => ({ quotas: {
      weekly: { used: c.id === a.id ? 100 : 20, total: 100, resetAt: "2030-01-04T05:30:00Z" },
    } }));
    else upstream.mockResolvedValueOnce({ success: false, status: 429, error: "usage_limit_reached", response: Response.json({}, { status: 429 }) });
    upstream.mockImplementation(() => success());
    expect(await (await send(null)).json()).toEqual({ ok: true });
    expect(upstream.mock.calls.map(([args]) => args.connectionId)).toEqual(stage === "upstream" ? [a.id, b.id] : [b.id]);
    expect((await getApiKeyBinding(key)).connectionId).toBe(b.id);
  });

  it("does not present a local retry cooldown as either quota window's reset time", async () => {
    const a = await account("a");
    await sessions.bindSession(sessionKey(), "codex", a.id);
    upstream.mockResolvedValue({ success: false, status: 429, error: "usage_limit_reached", response: Response.json({}, { status: 429 }) });
    for (let i = 0; i < 2; i++) {
      const response = await send();
      const message = (await response.json()).error.message;
      expect(message).toContain("5 小时额度：剩余未知；重置时间：未知");
      expect(message).toContain("每周额度：剩余未知；重置时间：未知");
      if (i === 1) expect(message).toContain("建议重试时间：");
    }
    expect(upstream).toHaveBeenCalledOnce();
  });

  it("reports a shared weekly limit without silently retrying a stateless request on another account", async () => {
    await account("a"); await account("b");
    const weekly = { used: 100, total: 100, resetAt: null };
    upstream.mockImplementationOnce(async () => {
      usage.mockResolvedValue({ quotas: { session: { ...weekly, sharedWith: "weekly" }, weekly } });
      return { success: false, status: 429, error: "usage_limit_reached", response: Response.json({}, { status: 429 }) };
    });
    const response = await send(null);
    expect(response.status).toBe(429);
    const message = (await response.json()).error.message;
    expect(message).toContain("5 小时额度：与每周额度共用。");
    expect(message).toContain("每周额度：剩余 0.0%；重置时间：未知。");
    expect(upstream).toHaveBeenCalledOnce();
  });

  it("only migrates to accounts that have the requested model enabled", async () => {
    const a = await account("a"), b = await account("b"), c = await account("c");
    await db.updateSettings({ localCodexRouting: { accountStrategy: "least-loaded", quotaFailover: true } });
    await db.updateProviderConnection(b.id, { providerSpecificData: { enabledModels: ["gpt-6-luna"] } });
    await sessions.bindSession(sessionKey(), "codex", a.id);
    upstream.mockResolvedValueOnce({ success: false, status: 429, error: "usage_limit_reached", response: Response.json({}, { status: 429 }) }).mockResolvedValueOnce(success());

    expect(await (await send()).json()).toEqual({ ok: true });
    expect(upstream.mock.calls.map(([args]) => args.connectionId)).toEqual([a.id, c.id]);
    expect((await sessions.getSessionBinding(sessionKey(), "codex")).connectionId).toBe(c.id);
  });

  it.each([false, true])("releases the slot without switching when an account locks before the upstream call (bound: %s)", async bound => {
    const a = await account("a");
    await account("b");
    if (bound) await sessions.bindSession(sessionKey(), "codex", a.id);
    refresh.mockImplementationOnce(async (_provider, credentials) => {
      await db.updateProviderConnection(a.id, { errorCode: 503, modelLock___all: new Date(Date.now() + 30_000).toISOString() });
      return credentials;
    });
    upstream.mockResolvedValue(success());

    expect((await send(bound ? "failover-session" : null)).status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
    if (bound) expect((await sessions.getSessionBinding(sessionKey(), "codex")).connectionId).toBe(a.id);
    expect(loads.getAccountActiveCount(a.id)).toBe(0);
    expect(limiter.__test__.snapshot("account", a.id)?.active || 0).toBe(0);
  });

  it("keeps concurrent requests in a cooling session away from every upstream account", async () => {
    const a = await account("a");
    await account("b");
    await account("c");
    await sessions.bindSession(sessionKey(), "codex", a.id);
    await db.updateProviderConnection(a.id, { errorCode: 503, modelLock___all: new Date(Date.now() + 30_000).toISOString() });

    const selected = await Promise.all([1, 2].map(() => selection.getProviderCredentials("codex", null, MODEL, { sessionKey: sessionKey() })));
    expect(selected).toEqual([expect.objectContaining({ sessionUnavailable: true }), expect.objectContaining({ sessionUnavailable: true })]);
    selected.forEach(credentials => credentials.releaseSelection?.());
    expect((await sessions.getSessionBinding(sessionKey(), "codex")).connectionId).toBe(a.id);
    expect(global.__ninerouterAccountSelection.reservations.size).toBe(0);
  });

  it("keeps simultaneous requests in a healthy session on its first selected account", async () => {
    const a = await account("a", 0);
    await account("b", 0);
    await account("c", 0);
    const selected = await Promise.all([1, 2, 3].map(() => selection.getProviderCredentials("codex", null, MODEL, { sessionKey: sessionKey() })));
    expect(selected.map(credentials => credentials.connectionId)).toEqual([a.id, a.id, a.id]);
    selected.forEach(credentials => credentials.releaseSelection?.());
    expect((await sessions.getSessionBinding(sessionKey(), "codex")).connectionId).toBe(a.id);
    expect(global.__ninerouterAccountSelection.reservations.size).toBe(0);
  });

  it("keeps bindings isolated between providers", async () => {
    const codex = await account("codex", 0);
    const openai = await db.createProviderConnection({ provider: "openai", authType: "apikey", name: "openai", apiKey: "test-key", isActive: true });
    await account("another-codex", 0);
    await db.createProviderConnection({ provider: "openai", authType: "apikey", name: "another-openai", apiKey: "test-key", isActive: true });
    await sessions.bindSession(sessionKey(), "codex", codex.id);
    await sessions.bindSession(sessionKey(), "openai", openai.id);
    await occupy(codex);
    await occupy(openai);
    for (const [provider, id] of [["openai", openai.id], ["codex", codex.id], ["openai", openai.id]]) {
      const credentials = await selection.getProviderCredentials(provider, null, MODEL, { sessionKey: sessionKey() });
      expect(credentials.connectionId).toBe(id);
      credentials.releaseSelection?.();
      expect(await sessions.getSessionBinding(sessionKey(), provider)).toEqual({ provider, connectionId: id });
    }
  });

  it("clears only the unavailable provider binding and does not resurrect a legacy binding", async () => {
    const codex = await account("codex", 0);
    const { setMeta } = await import("@/lib/db/helpers/metaStore.js");
    await setMeta(`chat-session:${sessionKey()}`, JSON.stringify({ provider: "codex", connectionId: codex.id }));
    await sessions.bindSession(sessionKey(), "codex", codex.id);
    await sessions.bindSession(sessionKey(), "openai", "openai-account");
    await db.updateProviderConnection(codex.id, { isActive: false });
    expect(await selection.getProviderCredentials("codex", null, MODEL, { sessionKey: sessionKey() })).toBeNull();
    expect(await sessions.getSessionBinding(sessionKey(), "codex")).toBeNull();
    expect(await sessions.getSessionBinding(sessionKey(), "openai")).toEqual({ provider: "openai", connectionId: "openai-account" });
  });
});
