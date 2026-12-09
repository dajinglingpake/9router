import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/providerUsage", () => ({ refreshAndUpdateCredentials: vi.fn(async connection => ({ connection, refreshed: false })) }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: vi.fn(async () => ({})) }));
const previousDataDir = process.env.DATA_DIR;
let directory, db, bulk, single, download, source, listeners;
const jwt = value => `header.${Buffer.from(JSON.stringify(value)).toString("base64url")}.signature`;
const CLI_CLIENT = "app_EMoamEEZ73f0CkXaXp7hrann";
const WEB_CLIENT = "app_X8zY6vW2pQ9tR3dE7nK1jL5gH";
const post = value => new Request("http://localhost/api/oauth/codex/import", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });

beforeEach(async () => {
  listeners = Object.fromEntries(["beforeExit", "exit", "SIGINT", "SIGTERM"].map(event => [event, new Set(process.rawListeners(event))]));
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "9router-session-import-"));
  process.env.DATA_DIR = directory; delete global._dbAdapter; vi.resetModules();
  db = await import("@/lib/db/index.js"); await db.initDb();
  bulk = await import("@/app/api/oauth/codex/bulk-import/route.js");
  single = await import("@/app/api/oauth/codex/import-token/route.js");
  download = await import("@/app/api/providers/[id]/session-export/route.js");
  source = { user: { id: "user-1", email: "owner@example.com", amr: ["pwd"], mfa: true },
    account: { id: "workspace-1", planType: "plus", residencyRegion: "us", isDelinquent: false },
    accessToken: jwt({ client_id: WEB_CLIENT, exp: 2000000000,
      "https://api.openai.com/profile": { email: "owner@example.com" },
      "https://api.openai.com/auth": { chatgpt_account_id: "workspace-1" } }),
    sessionToken: "private-web-session", authProvider: "openai", expires: "2030-01-01T00:00:00Z",
    statsigContext: { deviceId: "private-device" }, marketingEligibility: { example: { events: { signup: { keep: true } } } },
    futureField: [true, { nested: "keep" }],
  };
});
afterEach(() => {
  global._dbAdapter?.instance?.close?.(); delete global._dbAdapter;
  for (const [event, original] of Object.entries(listeners)) {
    for (const listener of process.rawListeners(event)) if (!original.has(listener)) process.removeListener(event, listener);
  }
  fs.rmSync(directory, { recursive: true, force: true });
  if (previousDataDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previousDataDir;
});
async function exported(id) {
  const response = await download.GET(new Request("http://localhost/session-export"), { params: Promise.resolve({ id }) });
  expect(response.status).toBe(200);
  return response.json();
}

async function seedOAuth(workspace = "workspace-1") {
  const existing = await db.createProviderConnection({
    provider: "codex", authType: "oauth", name: "Existing OAuth", email: source.user.email,
    accessToken: jwt({ client_id: CLI_CLIENT }), refreshToken: "oauth-refresh", idToken: "oauth-id",
    expiresAt: "2035-01-01T00:00:00Z", providerSpecificData: { chatgptAccountId: workspace, proxyPoolId: "keep-proxy" },
  });
  return db.updateProviderConnection(existing.id, { maxConcurrency: 3,
    codexSubscription: { accountId: workspace, planType: "free", checkedAt: "2026-12-01T00:00:00Z" },
  });
}

async function expectOnlySessionSaved(existing, expectedSession) {
  const saved = await db.getProviderConnectionById(existing.id);
  expect(saved).toEqual({ ...existing, updatedAt: saved.chatgptSession.capturedAt, chatgptSession: saved.chatgptSession });
  expect(JSON.parse(saved.chatgptSession.raw)).toEqual(expectedSession);
  expect(await exported(existing.id)).toEqual(expectedSession);
}

describe("Session imports survive database persistence and TXT export", () => {
  it("supplements the unique matching OAuth account in bulk and preserves every original field", async () => {
    const existing = await seedOAuth();
    await seedOAuth("another-workspace");
    const result = await (await bulk.POST(post(source))).json();
    expect(result).toMatchObject({ success: 1, failed: 0 });
    expect(result.results[0]).toMatchObject({ id: existing.id, message: expect.stringContaining("原 Codex OAuth 凭证") });
    await expectOnlySessionSaved(existing, source);
    expect(JSON.stringify(result)).not.toContain("private-web-session");
  });

  it.each(["direct", "wrapped", "text"])("supports %s Session imports through the existing import-token endpoint", async mode => {
    const existing = await seedOAuth();
    const body = mode === "direct" ? source : {
      session: mode === "text" ? JSON.stringify(source) : source, name: "Ignored name", connectionId: existing.id,
    };
    const response = await single.POST(post(body));
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toMatchObject({ success: true, connection: { id: existing.id }, message: expect.stringContaining("原 Codex OAuth 凭证") });
    await expectOnlySessionSaved(existing, source);
    expect(JSON.stringify(result)).not.toContain("private-web-session");
  });

  it("keeps plain token imports on the existing generated Session format", async () => {
    const accessToken = jwt({ exp: 2000000000, "https://api.openai.com/profile": { email: source.user.email },
      "https://api.openai.com/auth": { chatgpt_account_id: "workspace-1", chatgpt_plan_type: "plus" } });
    const response = await single.POST(post({ accessToken, name: "Legacy token" }));
    expect(response.status).toBe(200);
    const { connection } = await response.json();
    expect((await db.getProviderConnectionById(connection.id)).chatgptSession).toBeUndefined();
    expect(await exported(connection.id)).toMatchObject({ user: { email: source.user.email }, accessToken, account: { id: "workspace-1" } });
  });

  it("accepts mixed batches without dropping full Session data", async () => {
    const existing = await seedOAuth();
    const token = jwt({ client_id: CLI_CLIENT, exp: 2000000000, "https://api.openai.com/profile": { email: "token@example.com" } });
    const account = { accessToken: token, refreshToken: "new-refresh", idToken: "new-id" };
    const result = await (await bulk.POST(post({ accounts: [source, account, { refreshToken: "missing-access" }] }))).json();
    expect(result).toMatchObject({ success: 2, failed: 1 });
    expect(result.results[0].id).toBe(existing.id);
    await expectOnlySessionSaved(existing, source);
    expect(await db.getProviderConnectionById(result.results[1].id)).toMatchObject({ ...account, authType: "oauth" });
    expect((await exported(result.results[1].id)).accessToken).toBe(token);
  });

  it("imports a Codex OAuth account JSON through import-token with refresh and identity credentials", async () => {
    const account = { accessToken: jwt({ client_id: CLI_CLIENT }), refreshToken: "new-refresh", idToken: "new-id",
      expiresAt: "2030-01-01T00:00:00Z", email: source.user.email, providerSpecificData: { chatgptAccountId: "workspace-1" } };
    const response = await single.POST(post(account));
    expect(response.status).toBe(200);
    const { connection } = await response.json();
    expect(await db.getProviderConnectionById(connection.id)).toMatchObject({ ...account, authType: "oauth" });
  });

  it("keeps updating the matching OAuth account when bulk-importing real credentials", async () => {
    const existing = await seedOAuth();
    const account = { email: existing.email, providerSpecificData: existing.providerSpecificData,
      accessToken: jwt({ client_id: CLI_CLIENT, iat: 1800000000 }), refreshToken: "fresh-refresh", idToken: "fresh-id" };
    const response = await bulk.POST(post(account));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: 1, results: [{ id: existing.id }] });
    expect(await db.getProviderConnectionById(existing.id)).toMatchObject(account);
  });

  it.each(["bulk", "single"])("%s rejects a Session without a matching OAuth connection", async mode => {
    const other = await seedOAuth("another-workspace");
    const response = await (mode === "bulk" ? bulk : single).POST(post(source));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: expect.stringMatching(/Codex.*401.*本机浏览器 OAuth/),
    });
    expect(await db.getProviderConnections({ provider: "codex" })).toEqual([other]);
  });

  it("rejects an explicitly selected OAuth account in a different workspace", async () => {
    const other = await seedOAuth("another-workspace");
    const response = await single.POST(post({ session: source, connectionId: other.id }));
    expect(response.status).toBe(409);
    expect(await db.getProviderConnectionById(other.id)).toEqual(other);
  });

  it.each(["bulk", "single"])("%s rejects a bare website JWT instead of overwriting an existing full Session", async mode => {
    const existing = await seedOAuth();
    await single.POST(post(source));
    const before = await db.getProviderConnectionById(existing.id);
    const response = await (mode === "bulk" ? bulk : single).POST(post({ accessToken: source.accessToken }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.stringMatching(/401.*本机浏览器 OAuth/) });
    expect(await db.getProviderConnectionById(existing.id)).toEqual(before);
  });

  it("rejects a malformed full Session without inserting a partial account", async () => {
    const invalid = { ...source, user: null };
    const response = await single.POST(post(invalid));
    expect(response.status).toBe(400);
    const result = await (await bulk.POST(post(invalid))).json();
    expect(result).toMatchObject({ success: 0, failed: 1 });
    expect(await db.getProviderConnections({ provider: "codex" })).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain("private-web-session");
  });
});
