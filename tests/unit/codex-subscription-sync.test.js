import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fetchUpstream = vi.hoisted(() => vi.fn());
vi.mock("open-sse/utils/proxyFetch.js", async importOriginal => ({ ...await importOriginal(), proxyAwareFetch: fetchUpstream }));
vi.mock("@/lib/network/initOutboundProxy", () => ({ ensureOutboundProxyInitialized: vi.fn() }));

const oldExpiry = "2026-11-01T08:00:00.000Z";
const activeUntil = "2027-01-15T08:00:00.000Z";
const manualExpiry = "2027-02-01T08:00:00.000Z";
const idToken = `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": {
  chatgpt_plan_type: "plus", chatgpt_subscription_active_until: oldExpiry,
} })).toString("base64url")}.signature`;
const active = {
  active_until: activeUntil, is_active: true, plan_type: "prolite", access_token: "private-response-token",
  entitlement: { has_active_subscription: true, expires_at: "2027-01-15T14:00:00.000Z" },
};
const originalDataDir = process.env.DATA_DIR;
let db, account, api, directory, listeners;

beforeEach(async () => {
  listeners = Object.fromEntries(["beforeExit", "exit", "SIGINT", "SIGTERM"].map(event => [event, new Set(process.rawListeners(event))]));
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "9router-subscription-"));
  process.env.DATA_DIR = directory;
  delete global._dbAdapter;
  vi.resetModules();
  fetchUpstream.mockReset().mockImplementation(async () => Response.json(active));
  db = await import("@/lib/db/index.js");
  await db.initDb();
  account = await db.createProviderConnection({
    provider: "codex", authType: "oauth", email: "owner@example.com", idToken,
    accessToken: "private-access", refreshToken: "private-refresh",
    providerSpecificData: { chatgptAccountId: "primary", workspaceId: "selected-workspace", connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.invalid:8080" },
  });
  api = await import("@/app/api/providers/[id]/subscription/route.js");
});

afterEach(() => {
  global._dbAdapter?.instance?.close?.();
  delete global._dbAdapter;
  for (const [event, previous] of Object.entries(listeners)) {
    for (const listener of process.rawListeners(event)) if (!previous.has(listener)) process.removeListener(event, listener);
  }
  fs.rmSync(directory, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = originalDataDir;
});

const context = () => ({ params: Promise.resolve({ id: account.id }) });
const url = () => `http://localhost/api/providers/${account.id}`;
const sync = (origin = "http://localhost") => api.POST(new Request(`${url()}/subscription`, { method: "POST", headers: { Origin: origin } }), context());
const stored = () => db.getProviderConnectionById(account.id);

async function expectAccountViews(fields) {
  const providers = await import("@/app/api/providers/route.js");
  const client = await import("@/app/api/providers/client/route.js");
  const single = await import("@/app/api/providers/[id]/route.js");
  const responses = [await providers.GET(), await client.GET(new Request("http://localhost/api/providers/client")), await single.GET(new Request(url()), context())];
  for (const response of responses) {
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.connection || body.connections.find(c => c.id === account.id)).toMatchObject(fields);
    expect(JSON.stringify(body)).not.toMatch(/codexSubscription|private-(?:access|refresh|response-token)/);
  }
  expect(fetchUpstream).toHaveBeenCalledTimes(1);
}

it("persists the exact active_until and shares the same fields across account views and alerts", async () => {
  const response = await sync();
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const body = await response.json();
  const checkedAt = (await stored()).codexSubscription.checkedAt;
  expect(body).toEqual({
    accountExpiry: { at: activeUntil, source: "subscription", checkedAt },
    accountPlan: { type: "prolite", label: "Pro Lite", source: "subscription", checkedAt },
  });
  expect(fetchUpstream).toHaveBeenCalledWith("https://chatgpt.com/backend-api/subscriptions?account_id=selected-workspace", expect.objectContaining({
    method: "GET", redirect: "error", headers: expect.objectContaining({ Authorization: "Bearer private-access", "ChatGPT-Account-ID": "selected-workspace", originator: "codex_cli_rs" }),
  }), expect.objectContaining({ strictProxy: true, connectionProxyUrl: "http://proxy.invalid:8080", signal: expect.any(AbortSignal) }));
  expect((await stored()).idToken).toBe(idToken);
  await expectAccountViews(body);
  const { getAccountAlerts } = await import("@/lib/alerts/monitor.js");
  expect(getAccountAlerts(await stored(), null, { expiryEnabled: true, expiryDays: 3 }, Date.parse(activeUntil) - 86400000)).toMatchObject([{ type: "expiry" }]);
});

it.each([
  { active_until: activeUntil, entitlement: { has_active_subscription: false }, plan_type: "free" },
  { active_until: null, is_active: false, plan_type: "free" },
  { active_until: null, is_active: false, entitlement: { has_active_subscription: false }, plan_type: "plus" },
])("suppresses the old token expiry when OpenAI confirms no subscription", async payload => {
  fetchUpstream.mockResolvedValue(Response.json(payload));
  const body = await (await sync()).json();
  expect(body.accountExpiry).toBeNull();
  expect(body.accountPlan).toMatchObject({ type: "free", source: "subscription" });
  await expectAccountViews(body);
  const { getDisplayAccountPlan } = await import("@/shared/utils/accountPlan.js");
  expect(getDisplayAccountPlan({ provider: "codex", ...body }, { plan: "plus", cachedAt: "2099-12-01" }).type).toBe("free");
});

it("preserves manual expiry in storage and the response, even when it changes during sync", async () => {
  fetchUpstream.mockImplementation(async () => {
    await db.updateProviderConnection(account.id, { accountExpiresAt: manualExpiry });
    return Response.json(active);
  });
  expect((await (await sync()).json()).accountExpiry).toEqual({ at: manualExpiry, source: "manual", checkedAt: null });
  expect(await stored()).toMatchObject({ accountExpiresAt: manualExpiry, codexSubscription: { at: activeUntil } });
});

it("refreshes through the same proxy after one 401 and retries with the new token", async () => {
  fetchUpstream.mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ access_token: "renewed-access", refresh_token: "renewed-refresh" }));
  expect((await sync()).status).toBe(200);
  expect(fetchUpstream).toHaveBeenCalledTimes(3);
  const [, refresh, retry] = fetchUpstream.mock.calls;
  expect(refresh[0]).toContain("/oauth/token");
  expect(refresh[2]).toBe(retry[2]);
  expect(retry[1].headers.Authorization).toBe("Bearer renewed-access");
  expect(await stored()).toMatchObject({ accessToken: "renewed-access", codexSubscription: { at: activeUntil } });
});

it("returns a safe 401 when the refreshed credential also fails", async () => {
  fetchUpstream.mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ access_token: "renewed-access" }))
    .mockResolvedValueOnce(new Response("private-response-token", { status: 401 }));
  const response = await sync();
  expect(response.status).toBe(401);
  expect(await response.text()).not.toMatch(/private-|renewed-access/);
  expect(fetchUpstream).toHaveBeenCalledTimes(3);
  expect((await stored()).codexSubscription).toBeUndefined();
});

it.each([
  [() => new Response("private-response-token", { status: 403, headers: { "cf-mitigated": "challenge" } }), 403],
  [() => new Response("private-response-token", { status: 500 }), 502],
  [() => Response.json({ plan_type: "private-response-token" }), 502],
  [() => Response.json({ active_until: "private-response-token" }), 502],
  [() => { throw new Error("private-response-token"); }, 502],
])("keeps the last successful snapshot when a subsequent query fails", async (respond, status) => {
  expect((await sync()).status).toBe(200);
  const before = await stored();
  fetchUpstream.mockImplementation(respond);
  const response = await sync();
  expect(response.status).toBe(status);
  expect(await response.text()).not.toContain("private-response-token");
  expect(await stored()).toEqual(before);
});

it("rejects cross-origin POSTs before fetching subscription data", async () => {
  expect((await sync("https://other.invalid")).status).toBe(403);
  expect(fetchUpstream).not.toHaveBeenCalled();
});

it("rejects sync if the connection logs out while the subscription request is in flight", async () => {
  const { logoutCodexConnection } = await import("@/lib/codexSessions.js");
  fetchUpstream.mockImplementationOnce(async () => {
    await logoutCodexConnection(account.id);
    return Response.json(active);
  }).mockResolvedValueOnce(new Response(null, { status: 204 }));
  // Supply a stable timestamp so the logout does not need to refresh the token first.
  await db.updateProviderConnection(account.id, { lastRefreshAt: new Date().toISOString() });
  expect((await sync()).status).toBe(409);
  expect(await stored()).toMatchObject({ accessToken: null, codexSubscription: null });
});

it("discards a response when the account relogs during credential refresh", async () => {
  const { reloginCodexConnection } = await import("@/lib/oauth/reloginCodex.js");
  fetchUpstream.mockResolvedValueOnce(new Response(null, { status: 401 })).mockImplementationOnce(async () => {
    await reloginCodexConnection(account.id, { ...account, accessToken: "new-login" });
    return Response.json({ access_token: "superseded-refresh" });
  });
  expect((await sync()).status).toBe(409);
  expect(await stored()).toMatchObject({ accessToken: "new-login", codexSubscription: null });
  expect(fetchUpstream).toHaveBeenCalledTimes(2);
});

it.each(["relogin", "logout", "import", "workspace change"])("clears the saved snapshot on %s and keeps manual expiry", async action => {
  await db.updateProviderConnection(account.id, { accountExpiresAt: manualExpiry });
  expect((await sync()).status).toBe(200);
  if (action === "relogin") {
    const { reloginCodexConnection } = await import("@/lib/oauth/reloginCodex.js");
    await reloginCodexConnection(account.id, { ...account, accessToken: "new-login" });
  } else if (action === "logout") {
    const { logoutCodexConnection } = await import("@/lib/codexSessions.js");
    fetchUpstream.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await logoutCodexConnection(account.id)).toMatchObject({ localUpdated: true });
  } else if (action === "import") {
    const { POST } = await import("@/app/api/oauth/codex/bulk-import/route.js");
    const response = await POST(new Request("http://localhost/api/oauth/codex/bulk-import", { method: "POST", body: JSON.stringify({ ...account, accessToken: "new-import" }) }));
    expect(await response.json()).toMatchObject({ results: [{ ok: true, id: account.id }] });
  } else {
    await db.updateProviderConnection(account.id, { providerSpecificData: { ...account.providerSpecificData, workspaceId: "different-workspace" } });
  }
  const saved = await stored();
  expect(saved.codexSubscription ?? null).toBeNull();
  expect(saved.accountExpiresAt).toBe(manualExpiry);
});
