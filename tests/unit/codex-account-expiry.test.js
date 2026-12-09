import fs from "node:fs";
import { createRequire } from "node:module";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getAccountExpiry } from "@/lib/accountExpiry.js";

const dbMocks = vi.hoisted(() => ({
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
}));
const refreshMocks = vi.hoisted(() => ({
  refreshProviderCredentials: vi.fn(),
  shouldRefreshCredentials: vi.fn(() => true),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: dbMocks.getProviderConnectionById,
  updateProviderConnection: dbMocks.updateProviderConnection,
}));
vi.mock("open-sse/services/oauthCredentialManager.js", async () => {
  const actual = await vi.importActual("open-sse/services/oauthCredentialManager.js");
  return {
    ...actual,
    refreshProviderCredentials: refreshMocks.refreshProviderCredentials,
    shouldRefreshCredentials: refreshMocks.shouldRefreshCredentials,
  };
});

import { checkAndRefreshToken } from "@/sse/services/tokenRefresh.js";

const require = createRequire(import.meta.url);
const jwt = payload => `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
const codexJwt = (plan, until, checked, iat = "2026-12-04T02:21:56Z") => jwt({
  iat: Math.floor(Date.parse(iat) / 1000),
  "https://api.openai.com/auth": {
    chatgpt_plan_type: plan,
    ...(until !== undefined ? { chatgpt_subscription_active_until: until } : {}),
    ...(checked !== undefined ? { chatgpt_subscription_last_checked: checked } : {}),
  },
});

let AccountExpiry;
beforeAll(async () => {
  const swc = require("next/dist/build/swc");
  await swc.loadBindings();
  const { code } = await swc.transform(
    fs.readFileSync(new URL("../../src/shared/components/AccountExpiry.js", import.meta.url), "utf8"),
    {
      filename: "AccountExpiry.js",
      jsc: { parser: { syntax: "ecmascript", jsx: true }, transform: { react: { runtime: "automatic" } } },
      module: { type: "commonjs" },
    }
  );
  const mod = { exports: {} };
  const jsx = (type, props) => ({ type, props });
  const fakeRequire = id => (id === "react/jsx-runtime" ? { jsx, jsxs: jsx, Fragment: "fragment" } : require(id));
  new Function("require", "module", "exports", code)(fakeRequire, mod, mod.exports);
  AccountExpiry = mod.exports.default;
});

function collectText(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (typeof node === "object" && node.props) return collectText(node.props.children);
  return "";
}

describe("Codex accountExpiry rules", () => {
  it("hides stale subscription expiry when account plan has downgraded to free, while preserving manual expiry", () => {
    const staleIdToken = codexJwt("plus", "2026-11-09T06:03:28Z", "2026-11-03T08:18:59Z", "2026-11-03T08:19:00Z");
    const newerFreeAccessToken = codexJwt("free", undefined, undefined, "2026-12-04T02:21:58Z");
    const freeConn = { provider: "codex", idToken: staleIdToken, accessToken: newerFreeAccessToken };
    expect(getAccountExpiry(freeConn)).toBeNull();
    expect(getAccountExpiry({ ...freeConn, accountExpiresAt: "2027-01-01T00:00:00Z" })).toEqual({
      at: "2027-01-01T00:00:00.000Z",
      source: "manual",
      checkedAt: null,
    });
  });

  it("reads subscription expiry for active paid plans including prolite", () => {
    const idToken = codexJwt("prolite", "2026-12-20T06:00:00Z", "2026-12-01T06:00:00Z");
    expect(getAccountExpiry({ provider: "codex", idToken })).toEqual({
      at: "2026-12-20T06:00:00.000Z",
      source: "subscription",
      checkedAt: "2026-12-01T06:00:00.000Z",
    });
  });
});

describe("checkAndRefreshToken DB idToken adoption", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbMocks.updateProviderConnection.mockResolvedValue({ id: "conn-1" });
  });

  it("adopts newer DB idToken so refresh without id_token never writes stale memory idToken back", async () => {
    dbMocks.getProviderConnectionById.mockResolvedValue({
      id: "conn-1",
      refreshToken: "db-refresh",
      accessToken: "db-access",
      idToken: "db-new-id-token",
      expiresAt: "2026-12-10T00:00:00Z",
      lastRefreshAt: "2026-12-05T00:00:00Z",
    });
    const actualMgr = await vi.importActual("open-sse/services/oauthCredentialManager.js");
    refreshMocks.refreshProviderCredentials.mockImplementation(async (provider, creds) =>
      actualMgr.mergeRefreshedCredentials(provider, creds, {
        accessToken: "refreshed-access",
        refreshToken: "refreshed-refresh",
        expiresIn: 864000,
      })
    );

    const out = await checkAndRefreshToken("codex", {
      connectionId: "conn-1",
      refreshToken: "stale-refresh",
      accessToken: "stale-access",
      idToken: "stale-old-id-token",
      lastRefreshAt: "2026-11-01T00:00:00Z",
    });

    expect(out.idToken).toBe("db-new-id-token");
    expect(dbMocks.updateProviderConnection).toHaveBeenCalledWith(
      "conn-1",
      expect.objectContaining({ idToken: "db-new-id-token" })
    );
  });

  it("clears stale memory idToken when newer DB row has no idToken", async () => {
    dbMocks.getProviderConnectionById.mockResolvedValue({
      id: "conn-1",
      refreshToken: "db-refresh",
      accessToken: "db-access",
      idToken: null,
      expiresAt: "2026-12-10T00:00:00Z",
      lastRefreshAt: "2026-12-05T00:00:00Z",
    });
    const actualMgr = await vi.importActual("open-sse/services/oauthCredentialManager.js");
    refreshMocks.refreshProviderCredentials.mockImplementation(async (provider, creds) =>
      actualMgr.mergeRefreshedCredentials(provider, creds, {
        accessToken: "refreshed-access",
        refreshToken: "refreshed-refresh",
        expiresIn: 864000,
      })
    );

    await checkAndRefreshToken("codex", {
      connectionId: "conn-1",
      refreshToken: "stale-refresh",
      accessToken: "stale-access",
      idToken: "stale-old-id-token",
      lastRefreshAt: "2026-11-01T00:00:00Z",
    });

    const patch = dbMocks.updateProviderConnection.mock.calls[0][1];
    expect(patch).not.toHaveProperty("idToken");
  });
});

describe("AccountExpiry component display", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-09T02:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("shows sync date and stale hint for expired subscription snapshots", () => {
    const text = collectText(AccountExpiry({
      connection: {
        accountExpiry: {
          at: "2026-11-09T06:01:42.000Z",
          source: "subscription",
          checkedAt: "2026-10-15T01:23:03.450Z",
        },
      },
    }));
    expect(text).toContain("订阅到期：");
    expect(text).toContain("10/15 同步，如已续费请重新同步");
  });

  it("shows sync date without stale warning for active subscription snapshots", () => {
    const text = collectText(AccountExpiry({
      connection: {
        accountExpiry: {
          at: "2026-12-09T08:06:53.000Z",
          source: "subscription",
          checkedAt: "2026-11-09T08:08:09.229Z",
        },
      },
    }));
    expect(text).toContain("11/9 同步");
    expect(text).not.toContain("如已续费");
  });

  it("keeps manual expiry and empty state concise", () => {
    const manualText = collectText(AccountExpiry({
      connection: { accountExpiry: { at: "2027-01-09T00:00:00.000Z", source: "manual", checkedAt: null } },
    }));
    expect(manualText).toContain("账号到期：");
    expect(manualText).not.toContain("同步");

    const emptyText = collectText(AccountExpiry({ connection: { accountExpiry: null } }));
    expect(emptyText).toContain("账号到期：未提供");

    const inactiveText = collectText(AccountExpiry({ connection: { accountExpiry: null, accountPlan: { source: "subscription" } } }));
    expect(inactiveText).toContain("订阅到期：无有效订阅");
  });
});
