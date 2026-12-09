import { beforeEach, describe, expect, it, vi } from "vitest";

const { connections } = vi.hoisted(() => ({ connections: vi.fn() }));
vi.mock("@/models", () => ({ getProviderConnectionById: vi.fn(), getProviderConnections: connections, getProviderNodes: async () => [] }));
vi.mock("@/lib/localDb", () => ({ getProviderConnections: connections }));
vi.mock("@/lib/oauth/providers", () => ({ backfillCodexEmails: vi.fn() }));
vi.mock("@/lib/db/repos/accountOverloadWarningsRepo", () => ({ getAccountOverloadWarnings: async () => ({}) }));
vi.mock("@/lib/accountApiKeyBindings", () => ({ getExclusiveApiKeyNames: async () => new Map() }));
vi.mock("@/lib/recentAccountApiKeyUsers.js", () => ({ getRecentAccountApiKeyUsers: async () => new Map() }));
vi.mock("@/lib/providerUsage", () => ({ refreshAndUpdateCredentials: vi.fn() }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: vi.fn() }));

import { getProviderConnectionById } from "@/models";
import { refreshAndUpdateCredentials } from "@/lib/providerUsage";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { GET } from "@/app/api/providers/[id]/session-export/route";
import { GET as listConnections } from "@/app/api/providers/route";
import { GET as listClientConnections } from "@/app/api/providers/client/route";

const jwt = claims => `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
const invoke = (query = "") => GET(new Request(`http://localhost/api/providers/account/session-export${query}`), {
  params: Promise.resolve({ id: "account" }),
});
let connection;
function recordSession(expires) {
  const raw = ` ${JSON.stringify({ user: { email: connection.email }, accessToken: "recorded-access-token", sessionToken: "recorded-session-token", expires }, null, 2)}\n`;
  connection.chatgptSession = { raw, capturedAt: "2026-11-10T00:00:00Z" };
  return connection.chatgptSession;
}
beforeEach(() => {
  vi.resetAllMocks();
  connection = { id: "account", provider: "codex", authType: "oauth", email: "user@example.com",
    accessToken: jwt({ sub: "user-1", exp: 2000000000,
      "https://api.openai.com/auth": { chatgpt_account_id: "jwt-account", chatgpt_plan_type: "plus" },
    }),
    refreshToken: "private-refresh", idToken: jwt({ name: "User", sub: "user-1" }),
    expiresAt: "2040-01-01T00:00:00Z", providerSpecificData: { proxyPoolId: "private-proxy" },
  };
  connection.chatgptSession = { raw: '{"sessionToken":"web-session-token","accessToken":"web-access-token"}' };
  getProviderConnectionById.mockImplementation(async () => connection);
  refreshAndUpdateCredentials.mockImplementation(async value => ({ connection: value, refreshed: false }));
  resolveConnectionProxyConfig.mockResolvedValue({ connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.invalid" });
});

describe("Codex Session TXT download", () => {
  it("prefers the recorded real session verbatim without refreshing OAuth credentials", async () => {
    const raw = JSON.stringify({ user: { email: connection.email, mfa: true }, account: { id: "workspace-1", residencyRegion: "us" },
      accessToken: "recorded-web-token", sessionToken: "recorded-session-token", authProvider: "openai", expires: "2030-01-01T00:00:00Z",
      statsigContext: { deviceId: "recorded-device" }, marketingEligibility: { future: [true, { nested: "keep" }] },
    }, null, 4);
    connection.chatgptSession = { raw, capturedAt: "2026-11-10T00:00:00Z" };
    connection.providerSpecificData.chatgptAccountId = "workspace-1";
    connection.accessToken = null;
    const response = await invoke();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(raw);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(refreshAndUpdateCredentials).not.toHaveBeenCalled();
  });

  it.each(["email", "workspace"])("keeps the legacy export when a saved session has a mismatched %s", async field => {
    connection.providerSpecificData.chatgptAccountId = "workspace-1";
    connection.chatgptSession = { raw: JSON.stringify({ user: { email: field === "email" ? "other@example.com" : connection.email },
      account: { id: field === "workspace" ? "other-workspace" : "workspace-1" }, accessToken: "other-secret",
      expires: "2030-01-01T00:00:00Z" }) };
    const response = await invoke();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ accessToken: connection.accessToken });
  });

  it("downloads account fields and token expiry from existing credentials without a browser login", async () => {
    const response = await invoke();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("Content-Disposition")).toBe('attachment; filename="session-user@example.com.txt"');
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ user: { id: "user-1", name: "User", email: "user@example.com" },
      account: { id: "jwt-account", planType: "plus" }, accessToken: connection.accessToken,
      expires: new Date(2000000000000).toISOString(),
    });
    expect(body).not.toMatch(/private-refresh|private-proxy|idToken|refreshToken/);
    expect(refreshAndUpdateCredentials).toHaveBeenCalledWith(connection, false, expect.objectContaining({
      connectionProxyUrl: "http://proxy.invalid", signal: expect.any(AbortSignal),
    }));
  });

  it("downloads directly when no website session has been saved", async () => {
    delete connection.chatgptSession;
    const response = await invoke();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ accessToken: connection.accessToken });
  });

  it("uses the synchronized subscription plan ahead of JWT and stored account metadata", async () => {
    connection.providerSpecificData.chatgptPlanType = "pro";
    connection.codexSubscription = { accountId: "jwt-account", planType: "free", checkedAt: "2026-12-08T00:00:00Z" };
    expect(await (await invoke()).json()).toMatchObject({ account: { planType: "free" } });
  });

  it("uses the newest credential plan ahead of stored account metadata", async () => {
    connection.providerSpecificData.chatgptPlanType = "pro";
    connection.idToken = jwt({ iat: 1800000000, "https://api.openai.com/auth": { chatgpt_plan_type: "plus" } });
    connection.accessToken = jwt({ iat: 1800000100, exp: 2000000000,
      "https://api.openai.com/auth": { chatgpt_account_id: "jwt-account", chatgpt_plan_type: "prolite" } });
    expect(await (await invoke()).json()).toMatchObject({ account: { planType: "prolite" } });
  });

  it("omits an unknown plan from the fallback export", async () => {
    connection.codexSubscription = { accountId: "jwt-account", planType: "unknown", checkedAt: "2026-12-08T00:00:00Z" };
    expect((await (await invoke()).json()).account).not.toHaveProperty("planType");
  });

  it("returns 404 for deleted accounts", async () => {
    connection = null;
    expect((await invoke()).status).toBe(404);
  });

  it.each([
    { provider: "other", authType: "oauth" },
    { provider: "codex", authType: "apikey" },
    { accessToken: null },
  ])("rejects unsupported or logged-out accounts: %j", async fields => {
    connection = { ...connection, ...fields };
    const response = await invoke();
    expect(response.status).toBe(400);
    expect(response.headers.get("Content-Disposition")).toBeNull();
  });

  it("uses the account's selected workspace", async () => {
    connection.providerSpecificData.workspaceId = "selected-workspace";
    connection.providerSpecificData.chatgptAccountId = "original-workspace";
    const response = await invoke();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ account: { id: "selected-workspace" } });
  });

  it("does not export unrelated saved website credentials", async () => {
    const response = await invoke();
    expect(response.status).toBe(200);
    expect(await response.text()).not.toMatch(/web-session-token|web-access-token/);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("sanitizes the download filename", async () => {
    connection.email = "a\"\r\n/b@example.com";
    const response = await invoke();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Disposition")).toBe('attachment; filename="session-a____b@example.com.txt"');
  });

  it("exports refreshed credentials", async () => {
    const accessToken = jwt({ exp: 2100000000 });
    refreshAndUpdateCredentials.mockResolvedValue({ connection: { ...connection, accessToken }, refreshed: true });
    expect(await (await invoke()).json()).toMatchObject({ accessToken, expires: new Date(2100000000000).toISOString() });
  });

  it("rejects expired credentials and hides internal refresh errors", async () => {
    connection.accessToken = jwt({ exp: 1 });
    expect((await invoke()).status).toBe(401);
    refreshAndUpdateCredentials.mockRejectedValue(new Error("private-refresh"));
    const response = await invoke();
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain("private-refresh");
  });

  it("supports access-token accounts and profile identity without a refresh token", async () => {
    connection = { id: "account", provider: "codex", authType: "access_token",
      accessToken: jwt({ "https://api.openai.com/profile": { email: "profile@example.com" } }),
      expiresAt: "2030-01-01T00:00:00Z",
    };
    expect(await (await invoke()).json()).toMatchObject({ user: { email: "profile@example.com" }, expires: "2030-01-01T00:00:00.000Z" });
    expect(refreshAndUpdateCredentials).not.toHaveBeenCalled();
  });
});

describe("Codex Session JSON view", () => {
  it.each([false, true])("returns the exact recorded web session with expiry status %s", async isExpired => {
    const expiresAt = isExpired ? "2000-01-01T00:00:00Z" : "2040-01-01T00:00:00Z";
    const { raw, capturedAt } = recordSession(expiresAt);
    const response = await invoke("?format=json");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await response.json()).toEqual({
      source: "recorded", raw, filename: "session-user@example.com.txt", email: connection.email, capturedAt, expiresAt, isExpired,
    });
    expect(refreshAndUpdateCredentials).not.toHaveBeenCalled();
  });

  it("shows usable OAuth credentials without refreshing", async () => {
    const response = await invoke("?format=json");
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toMatchObject({
      source: "fallback", filename: "session-user@example.com.txt", email: connection.email,
      capturedAt: null, expiresAt: new Date(2000000000000).toISOString(), isExpired: false,
    });
    const session = JSON.parse(result.raw);
    expect(result.raw).toBe(`${JSON.stringify(session, null, 2)}\n`);
    expect(session).toMatchObject({ user: { email: connection.email }, accessToken: connection.accessToken });
    expect(result.raw).not.toMatch(/web-session-token|private-refresh|idToken/);
    expect(refreshAndUpdateCredentials).not.toHaveBeenCalled();
  });

  it("can refresh when the access token is missing", async () => {
    connection.accessToken = null;
    const accessToken = jwt({ exp: 2100000000 });
    refreshAndUpdateCredentials.mockResolvedValue({ connection: { ...connection, accessToken }, refreshed: true });
    const result = await (await invoke("?format=json")).json();
    expect(result.source).toBe("fallback");
    expect(JSON.parse(result.raw).accessToken).toBe(accessToken);
    expect(refreshAndUpdateCredentials).toHaveBeenCalledOnce();
  });

  it.each([false, true])("returns an empty state when credentials are unavailable (refresh failure: %s)", async refreshFails => {
    connection.accessToken = jwt({ exp: 1 });
    if (!refreshFails) connection.refreshToken = null;
    refreshAndUpdateCredentials.mockRejectedValue(new Error("private-refresh"));
    const response = await invoke("?format=json");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      source: "none", raw: null, filename: "session-user@example.com.txt", email: connection.email, capturedAt: null, expiresAt: null,
      isExpired: false, message: "当前账号未保留完整网页 Session，可在下方补录。",
    });
    expect(refreshAndUpdateCredentials).toHaveBeenCalledTimes(Number(refreshFails));
  });

  it.each([false, true])("exposes only metadata for recorded sessions in both lists (valid: %s)", async valid => {
    const capturedAt = valid ? recordSession("2040-01-01T00:00:00Z").capturedAt : null;
    connections.mockResolvedValue([connection]);
    const responses = await Promise.all([listConnections(), listClientConnections(new Request("http://localhost/api/providers/client"))]);
    for (const response of responses) {
      expect(response.status).toBe(200);
      const { connections: [item] } = await response.json();
      expect(item).toMatchObject({ hasChatgptSession: valid, chatgptSessionCapturedAt: capturedAt });
      for (const field of ["chatgptSession", "accessToken", "refreshToken", "idToken"]) expect(item).not.toHaveProperty(field);
      expect(JSON.stringify(item)).not.toMatch(/web-session-token|web-access-token|recorded-access-token|recorded-session-token|private-refresh/);
    }
  });
});
