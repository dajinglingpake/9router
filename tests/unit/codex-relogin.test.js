import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { exchange } = vi.hoisted(() => ({ exchange: vi.fn() }));
vi.mock("@/lib/oauth/providers", async importOriginal => ({
  ...await importOriginal(), exchangeTokens: exchange,
}));

const originalDataDir = process.env.DATA_DIR;
let tempDir, db, api, proxy, account, key, tokens, listeners, callback, httpSpy;

beforeEach(async () => {
  listeners = Object.fromEntries(["beforeExit", "exit", "SIGINT", "SIGTERM"].map(event => [event, new Set(process.rawListeners(event))]));
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-codex-relogin-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  key = await db.createApiKey("dedicated-owner", "test-machine");
  account = await db.createProviderConnection({
    provider: "codex", authType: "oauth", name: "My account", email: "owner@example.com",
    accessToken: "old-access", refreshToken: "old-refresh", idToken: "old-id",
    exclusiveApiKeyIds: [key.id], priority: 5, isActive: false, isDegraded: true,
    degradedMarkedAt: "2026-10-13T07:00:00.000Z",
    minRequestIntervalMs: 2000, accountCooldownMinMs: 40000,
    providerSpecificData: { chatgptAccountId: "workspace-1", proxyPoolId: "original-proxy", custom: "keep" },
  });
  await db.updateProviderConnection(account.id, {
    maxConcurrency: 3, testStatus: "unavailable", errorCode: 401, lastError: "invalid credentials",
    lastErrorAt: new Date().toISOString(), modelLock___all: new Date(Date.now() + 60000).toISOString(),
  });
  tokens = {
    accessToken: "new-access", refreshToken: "new-refresh", idToken: "new-id", expiresIn: 3600,
    email: "owner@example.com", providerSpecificData: { chatgptAccountId: "workspace-1", chatgptPlanType: "pro" },
  };
  exchange.mockReset().mockImplementation(async () => tokens);
  callback = null;
  httpSpy = vi.spyOn(http, "createServer").mockImplementation(handler => {
    callback = handler;
    const server = { listen: vi.fn((_port, _host, ready) => ready()), on: vi.fn(), close: vi.fn() };
    return server;
  });
  api = await import("@/app/api/oauth/[provider]/[action]/route.js");
  proxy = await import("@/lib/oauth/utils/server.js");
});

afterEach(async () => {
  proxy?.stopCodexProxy();
  httpSpy?.mockRestore();
  global._dbAdapter?.instance?.close?.();
  delete global._dbAdapter;
  for (const [event, original] of Object.entries(listeners)) {
    for (const listener of process.rawListeners(event)) if (!original.has(listener)) process.removeListener(event, listener);
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

function exchangeCode(patch = {}, provider = "codex") {
  return api.POST(new Request(`http://localhost/api/oauth/${provider}/exchange`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: "authorization-code", codeVerifier: "verifier", redirectUri: "http://localhost:1455/auth/callback", state: "login-state", connectionId: account.id, ...patch }),
  }), { params: Promise.resolve({ provider, action: "exchange" }) });
}

async function startProxy(connectionId = account.id) {
  const params = new URLSearchParams({ app_port: "20128", state: "proxy-state", code_verifier: "verifier", redirect_uri: "http://localhost:1455/auth/callback", connection_id: connectionId });
  return api.GET(new Request(`http://localhost/api/oauth/codex/start-proxy?${params}`), { params: Promise.resolve({ provider: "codex", action: "start-proxy" }) });
}

async function finishProxy() {
  const response = { writeHead: vi.fn(), end: vi.fn() };
  await callback({ url: "/auth/callback?state=proxy-state&code=authorization-code" }, response);
  return proxy.getCodexSessionStatus("proxy-state");
}

function expectPreserved(connection) {
  expect(connection).toMatchObject({
    id: account.id, name: "My account", provider: "codex", isActive: false, isDegraded: true,
    degradedMarkedAt: "2026-10-13T07:00:00.000Z",
    priority: 5, exclusiveApiKeyIds: [key.id], maxConcurrency: 3,
    minRequestIntervalMs: 2000, accountCooldownMinMs: 40000,
    providerSpecificData: { proxyPoolId: "original-proxy", custom: "keep", chatgptAccountId: "workspace-1" },
    testStatus: "active", errorCode: null, lastError: null, modelLock___all: null,
  });
}

describe("Codex account relogin", () => {
  it("exchanges a pasted callback from the dashboard and reuses the same OAuth identity", async () => {
    tokens.email = "new@example.com";
    tokens.providerSpecificData.chatgptAccountId = "new-workspace";
    const response = await exchangeCode({ connectionId: undefined });
    expect(response.status).toBe(200);
    const { connection } = await response.json();
    expect(connection).toMatchObject({ id: expect.any(String), email: tokens.email });
    expect(connection.id).not.toBe(account.id);
    expect(await db.getProviderConnectionById(connection.id)).toMatchObject({
      authType: "oauth", accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, idToken: tokens.idToken,
    });
    const repeated = await exchangeCode({ connectionId: undefined });
    expect((await repeated.json()).connection.id).toBe(connection.id);
    expect(await db.getProviderConnections({ provider: "codex" })).toHaveLength(2);
  });

  it("creates a new OAuth account only when it matches the browser login identity", async () => {
    tokens.email = "new@example.com";
    tokens.providerSpecificData.chatgptAccountId = "new-workspace";
    proxy.registerCodexSession({ state: "proxy-state", codeVerifier: "verifier", redirectUri: "http://localhost:1455/auth/callback",
      expectedIdentity: { email: tokens.email, accountId: "new-workspace" },
    });
    await proxy.startCodexProxy(20128);
    const result = await finishProxy();
    expect(result.status).toBe("done");
    expect(result.connectionId).not.toBe(account.id);
    expect(await db.getProviderConnections({ provider: "codex" })).toHaveLength(2);
    expect(await db.getProviderConnectionById(result.connectionId)).toMatchObject({ email: tokens.email, accessToken: tokens.accessToken });
  });

  it.each(["email", "workspace"])("rejects a mismatched %s before creating an account for browser login", async field => {
    proxy.registerCodexSession({ state: "proxy-state", codeVerifier: "verifier", redirectUri: "http://localhost:1455/auth/callback",
      expectedIdentity: { email: field === "email" ? "other@example.com" : tokens.email, accountId: field === "workspace" ? "other-workspace" : "workspace-1" },
    });
    await proxy.startCodexProxy(20128);
    const result = await finishProxy();
    expect(result.status).toBe("error");
    expect(await db.getProviderConnections({ provider: "codex" })).toHaveLength(1);
    expect((await db.getProviderConnectionById(account.id)).accessToken).toBe("old-access");
  });

  it("preserves a recorded web session when using the existing OAuth login path", async () => {
    const recorded = { raw: '{"private":"recorded-web-session"}', capturedAt: "2026-11-10T00:00:00Z" };
    await db.updateProviderConnection(account.id, { chatgptSession: recorded });
    expect((await exchangeCode()).status).toBe(200);
    const saved = await db.getProviderConnectionById(account.id);
    expect(saved.chatgptSession).toEqual(recorded);
    expect(saved.accessToken).toBe(tokens.accessToken);
  });

  it("does not overwrite a web session saved concurrently when relogin supplies no session", async () => {
    const repo = await import("@/lib/db/repos/connectionsRepo.js");
    const { reloginCodexConnection } = await import("@/lib/oauth/reloginCodex.js");
    const older = { raw: "older-session" };
    const latest = { raw: "latest-session" };
    const update = repo.updateProviderConnection;
    await update(account.id, { chatgptSession: older });
    const spy = vi.spyOn(repo, "updateProviderConnection").mockImplementationOnce(async (id, patch) => {
      await update(id, { chatgptSession: latest });
      expect(patch).not.toHaveProperty("chatgptSession");
      return update(id, patch);
    });
    try {
      await reloginCodexConnection(account.id, { ...tokens, authType: "oauth" });
      expect(spy).toHaveBeenCalledTimes(1);
      expect((await db.getProviderConnectionById(account.id)).chatgptSession).toEqual(latest);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([false, true])("saves OAuth and the complete web session in the callback (relogin: %s)", async relogin => {
    if (!relogin) tokens.email = "free@example.com";
    const chatgptSession = {
      raw: JSON.stringify({ user: { email: tokens.email }, accessToken: "web-token", expires: "2030-01-01T00:00:00Z" }),
      capturedAt: "2026-11-10T00:00:00Z",
    };
    proxy.registerCodexSession({ state: "proxy-state", codeVerifier: "verifier", redirectUri: "http://localhost:1455/auth/callback",
      reloginConnectionId: relogin ? account.id : null, expectedIdentity: relogin ? null : { email: tokens.email }, chatgptSession,
    });
    await proxy.startCodexProxy(20128);
    const result = await finishProxy();
    expect(result).toMatchObject({ status: "done", chatgptSessionSaved: true });
    expect(result).not.toHaveProperty("chatgptSession");
    if (relogin) expect(result.connectionId).toBe(account.id);
    else expect(result.connectionId).not.toBe(account.id);
    expect(await db.getProviderConnectionById(result.connectionId)).toMatchObject({ accessToken: tokens.accessToken, chatgptSession });
  });

  it.each([true, false])("restores the pre-logout enabled state (%s) only after a verified relogin", async isActive => {
    await db.updateProviderConnection(account.id, { isActive: false, providerSpecificData: {
      ...account.providerSpecificData, logoutResumeActive: isActive, loggedOutAt: "2026-10-22T00:00:00.000Z",
    } });
    tokens.email = "other@example.com";
    expect((await exchangeCode()).status).toBe(409);
    expect((await db.getProviderConnectionById(account.id)).isActive).toBe(false);
    tokens.email = account.email;
    expect((await exchangeCode()).status).toBe(200);
    const saved = await db.getProviderConnectionById(account.id);
    expect(saved.isActive).toBe(isActive);
    expect(saved.providerSpecificData).not.toHaveProperty("logoutResumeActive");
    expect(saved.providerSpecificData).toMatchObject({ proxyPoolId: "original-proxy", custom: "keep" });
    expect(saved.exclusiveApiKeyIds).toEqual([key.id]);
  });

  it("prefills the saved email on authorization without trusting a caller supplied login hint", async () => {
    const query = new URLSearchParams({ redirect_uri: "http://localhost:1455/auth/callback", connection_id: account.id, loginHint: "other@example.com" });
    const response = await api.GET(new Request(`http://localhost/api/oauth/codex/authorize?${query}`),
      { params: Promise.resolve({ provider: "codex", action: "authorize" }) });
    expect(response.status).toBe(200);
    const data = await response.json();
    const url = new URL(data.authUrl);
    expect(url.searchParams.get("login_hint")).toBe(account.email);
    expect(url.searchParams.get("connection_id")).toBeNull();
    expect(url.searchParams.get("state")).toBe(data.state);
    expect(url.searchParams.get("code_challenge")).toBe(data.codeChallenge);
    expect((await db.getProviderConnectionById(account.id)).accessToken).toBe("old-access");
  });

  it("does not add an email hint for ordinary add-account authorization", async () => {
    const response = await api.GET(new Request("http://localhost/api/oauth/codex/authorize?redirect_uri=http://localhost:1455/auth/callback"),
      { params: Promise.resolve({ provider: "codex", action: "authorize" }) });
    expect(new URL((await response.json()).authUrl).searchParams.has("login_hint")).toBe(false);
  });

  it.each(["", "deleted-id"])("rejects an invalid relogin target during authorization: %s", async connectionId => {
    const response = await api.GET(new Request(`http://localhost/api/oauth/codex/authorize?connection_id=${connectionId}`),
      { params: Promise.resolve({ provider: "codex", action: "authorize" }) });
    expect(response.status).toBe(connectionId ? 404 : 400);
  });

  it("shows the newly authorized plan after relogin instead of the old stored plan", async () => {
    const { getAccountPlan } = await import("@/lib/accountPlan.js");
    await db.updateProviderConnection(account.id, { providerSpecificData: { ...account.providerSpecificData, chatgptPlanType: "plus" } });
    expect(getAccountPlan(await db.getProviderConnectionById(account.id)).type).toBe("plus");
    expect((await exchangeCode()).status).toBe(200);
    expect(getAccountPlan(await db.getProviderConnectionById(account.id))).toMatchObject({ type: "pro", label: "Pro", source: "account" });
    expect((await db.getProviderConnectionById(account.id)).isActive).toBe(false);
  });

  it.each(["normal", "slow", "degraded", "custom"])("preserves the %s quality marker and timestamp during relogin", async qualityStatus => {
    const qualityMarkedAt = "2026-10-13T07:00:00.000Z";
    const qualityLabel = qualityStatus === "custom" ? "中午正常，下午降智" : null;
    const qualityColor = "#15803d";
    await db.updateProviderConnection(account.id, { qualityStatus, qualityLabel, qualityColor, qualityMarkedAt, isDegraded: qualityStatus === "degraded" });
    expect((await exchangeCode()).status).toBe(200);
    expect(await db.getProviderConnectionById(account.id)).toMatchObject({ qualityStatus, qualityLabel, qualityColor, qualityMarkedAt, isActive: false, exclusiveApiKeyIds: [key.id] });
  });

  it("replaces credentials on the original disabled account without changing its configuration", async () => {
    const response = await exchangeCode();
    expect(response.status).toBe(200);
    const saved = await db.getProviderConnectionById(account.id);
    expectPreserved(saved);
    expect(saved).toMatchObject({ accessToken: "new-access", refreshToken: "new-refresh", idToken: "new-id", providerSpecificData: { chatgptPlanType: "pro" } });
    expect(Date.parse(saved.expiresAt)).toBeGreaterThan(Date.now());
    expect(await db.getProviderConnections({ provider: "codex" })).toHaveLength(1);
    const text = JSON.stringify(await response.json());
    for (const token of ["new-access", "new-refresh", "new-id"]) expect(text).not.toContain(token);
  });

  it("updates only the selected row when duplicate token accounts share the same identity", async () => {
    const duplicate = await db.createProviderConnection({ provider: "codex", authType: "access_token", email: account.email, accessToken: "duplicate-token", providerSpecificData: account.providerSpecificData });
    expect((await exchangeCode()).status).toBe(200);
    expect((await db.getProviderConnectionById(duplicate.id)).accessToken).toBe("duplicate-token");
    expect((await db.getProviderConnectionById(account.id)).accessToken).toBe("new-access");
  });

  it.each(["another email", "missing email", "another workspace", "missing workspace"])("rejects %s without changing credentials or creating another account", async mismatch => {
    if (mismatch === "another email") tokens.email = "other@example.com";
    if (mismatch === "missing email") delete tokens.email;
    if (mismatch === "another workspace") tokens.providerSpecificData.chatgptAccountId = "workspace-2";
    if (mismatch === "missing workspace") delete tokens.providerSpecificData.chatgptAccountId;
    expect((await exchangeCode()).status).toBe(409);
    expect((await db.getProviderConnectionById(account.id)).accessToken).toBe("old-access");
    expect(await db.getProviderConnections({ provider: "codex" })).toHaveLength(1);
  });

  it("accepts normalized email casing", async () => {
    tokens.email = "OWNER@example.com";
    expect((await exchangeCode()).status).toBe(200);
  });

  it.each([null, "", 123, "deleted-id"])("rejects invalid targets before exchanging credentials: %s", async connectionId => {
    expect((await exchangeCode({ connectionId })).status).toBe(connectionId === "deleted-id" ? 404 : 400);
    expect(exchange).not.toHaveBeenCalled();
  });

  it("rejects accounts belonging to another provider", async () => {
    const other = await db.createProviderConnection({ provider: "claude", authType: "oauth", email: account.email });
    expect((await exchangeCode({ connectionId: other.id })).status).toBe(400);
    expect((await exchangeCode({}, "claude")).status).toBe(400);
    expect(exchange).not.toHaveBeenCalled();
  });

  it("keeps the original credentials when authentication fails", async () => {
    exchange.mockRejectedValue(new Error("Authorization code expired"));
    expect((await exchangeCode()).status).toBe(500);
    expect((await db.getProviderConnectionById(account.id)).refreshToken).toBe("old-refresh");
  });

  it("supports pasting a new website token and removes revoked refresh credentials", async () => {
    const payload = { email: account.email, account_id: "workspace-1", exp: Math.floor(Date.now() / 1000) + 3600 };
    const token = "eyJhbGciOiJub25lIn0." + Buffer.from(JSON.stringify(payload)).toString("base64url") + ".signature";
    expect((await exchangeCode({ code: token })).status).toBe(200);
    const saved = await db.getProviderConnectionById(account.id);
    expectPreserved(saved);
    expect(saved).toMatchObject({ authType: "access_token", accessToken: token, refreshToken: null, idToken: null });
    expect(Date.parse(saved.expiresAt)).toBe(payload.exp * 1000);
    expect(exchange).not.toHaveBeenCalled();
  });

  it("allows legacy rows without workspace identity to gain the verified account identity", async () => {
    await db.updateProviderConnection(account.id, { providerSpecificData: { proxyPoolId: "original-proxy" } });
    expect((await exchangeCode()).status).toBe(200);
    expect((await db.getProviderConnectionById(account.id)).providerSpecificData.chatgptAccountId).toBe("workspace-1");
  });

  it("keeps ordinary add-account login available without a relogin target", async () => {
    tokens.email = "new@example.com";
    tokens.providerSpecificData.chatgptAccountId = "workspace-2";
    expect((await exchangeCode({ connectionId: undefined })).status).toBe(200);
    expect(await db.getProviderConnections({ provider: "codex" })).toHaveLength(2);
    expect((await db.getProviderConnectionById(account.id)).accessToken).toBe("old-access");
  });

  it("preserves the target through server-side callback exchange", async () => {
    expect((await startProxy()).status).toBe(200);
    expect(proxy.getCodexSessionStatus("proxy-state").reloginConnectionId).toBe(account.id);
    expect(await finishProxy()).toMatchObject({ status: "done", connectionId: account.id });
    expectPreserved(await db.getProviderConnectionById(account.id));
    expect(await db.getProviderConnections({ provider: "codex" })).toHaveLength(1);
  });

  it("reports wrong-account login through the proxy without replacing the original row", async () => {
    await startProxy();
    tokens.email = "other@example.com";
    expect(await finishProxy()).toMatchObject({ status: "error" });
    expect((await db.getProviderConnectionById(account.id)).accessToken).toBe("old-access");
    expect(await db.getProviderConnections({ provider: "codex" })).toHaveLength(1);
  });

  it("does not recreate a target deleted while the login window was open", async () => {
    await startProxy();
    await db.deleteProviderConnection(account.id);
    expect(await finishProxy()).toMatchObject({ status: "error" });
    expect(await db.getProviderConnections({ provider: "codex" })).toHaveLength(0);
  });
});

describe("dashboard Codex web Session capture", () => {
  const url = () => `http://192.168.3.28:20128/api/providers/${account.id}/session-export`;
  const context = () => ({ params: Promise.resolve({ id: account.id }) });
  const body = overrides => ` ${JSON.stringify({
    user: { email: "OWNER@example.com" }, account: { id: "workspace-1" },
    expires: "2040-01-01T00:00:00Z", accessToken: "web-access", sessionToken: "web-session", ...overrides,
  }, null, 2)}\n`;
  async function save(raw, contentType = "application/json") {
    const { POST } = await import("@/app/api/providers/[id]/session-export/route.js");
    return POST(new Request(url(), { method: "POST", headers: { "Content-Type": contentType }, body: raw }), context());
  }

  it.each(["oauth", "access_token"])("preserves every saved credential and setting on a %s account", async authType => {
    await db.updateProviderConnection(account.id, {
      authType, expiresAt: "2038-01-01T00:00:00Z",
      codexSubscription: { accountId: "workspace-1", planType: "pro" },
    });
    const before = await db.getProviderConnectionById(account.id);
    const raw = body();
    const response = await save(raw);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const exported = await response.json();
    expect(exported).toEqual({
      source: "recorded", raw, email: "OWNER@example.com", filename: "session-OWNER@example.com.txt",
      capturedAt: expect.any(String), expiresAt: "2040-01-01T00:00:00Z", isExpired: false,
    });
    const { GET } = await import("@/app/api/providers/[id]/session-export/route.js");
    expect(await (await GET(new Request(`${url()}?format=json`), context())).json()).toEqual(exported);
    expect(await db.getProviderConnectionById(account.id)).toEqual({
      ...before, updatedAt: exported.capturedAt, chatgptSession: { raw, capturedAt: exported.capturedAt },
    });
    const replacement = body({ sessionToken: "updated-web-session" });
    expect((await save(replacement)).status).toBe(200);
    expect((await db.getProviderConnectionById(account.id)).chatgptSession.raw).toBe(replacement);
  });

  it.each([
    [{ user: { email: "other@example.com" } }, 409, "邮箱"],
    [{ account: { id: "other-workspace" } }, 409, "工作空间"],
    [{ account: undefined }, 409, "工作空间"],
    [{ accessToken: undefined }, 409, "尚未就绪"],
    [{ sessionToken: undefined }, 400, "完整"],
  ])("rejects invalid identity or incomplete Session %j", async (overrides, status, message) => {
    const before = await db.getProviderConnectionById(account.id);
    const response = await save(body(overrides));
    expect(response.status).toBe(status);
    expect((await response.json()).error).toContain(message);
    expect(await db.getProviderConnectionById(account.id)).toEqual(before);
  });

  it("accepts a web Session without account.id when its JWT carries top-level account_id", async () => {
    const token = `header.${Buffer.from(JSON.stringify({ account_id: "workspace-1" })).toString("base64url")}.signature`;
    const raw = body({ account: { planType: "free" }, accessToken: token });
    expect((await save(raw)).status).toBe(200);
    expect((await db.getProviderConnectionById(account.id)).chatgptSession.raw).toBe(raw);
  });

  it("validates workspace from legacy OAuth token claims when account metadata is missing", async () => {
    const token = `header.${Buffer.from(JSON.stringify({ account_id: "workspace-1" })).toString("base64url")}.signature`;
    await db.updateProviderConnection(account.id, { accessToken: token, providerSpecificData: {} });
    expect((await save(body({ account: { id: "other-workspace" } }))).status).toBe(409);
    expect((await save(body())).status).toBe(200);
  });

  it("rejects invalid JSON, unsupported content type and oversized UTF-8 bodies", async () => {
    expect((await save("{broken")).status).toBe(409);
    expect((await save(body(), "text/plain")).status).toBe(415);
    expect((await save(body({ note: "中".repeat(700000) }))).status).toBe(413);
    expect((await db.getProviderConnectionById(account.id)).chatgptSession).toBeUndefined();
  });

  it("rejects unsupported and missing target accounts", async () => {
    await db.updateProviderConnection(account.id, { authType: "apikey" });
    expect((await save(body())).status).toBe(400);
    await db.deleteProviderConnection(account.id);
    expect((await save(body())).status).toBe(404);
  });
});
