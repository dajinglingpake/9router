import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/models", () => ({ createProviderConnection: vi.fn() }));
import { createProviderConnection } from "@/models";
import { POST } from "@/app/api/oauth/codex/bulk-import/route";

vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({
  saveProviderChatgptSession: vi.fn(async (_target, _record, validate) => validate(null)),
}));

const jwt = claims => `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
const request = body => POST(new Request("http://localhost/api/oauth/codex/bulk-import", {
  method: "POST", body: JSON.stringify(body),
}));
const post = async body => (await request(body)).json();

beforeEach(() => {
  vi.clearAllMocks();
  createProviderConnection.mockResolvedValue({ id: "saved" });
});

describe("ChatGPT session import", () => {
  it("rejects a website client JWT even when refreshToken and idToken fields are supplied", async () => {
    const accessToken = jwt({ client_id: "app_X8zY6vW2pQ9tR3dE7nK1jL5gH", exp: 2000000000,
      "https://api.openai.com/profile": { email: "user@example.com" },
      "https://api.openai.com/auth": { chatgpt_account_id: "account-1" } });
    const response = await request({ accessToken, refreshToken: "unverified-refresh", idToken: "unverified-id" });
    expect(response.status).toBe(400);
    const result = await response.json();
    expect(result).toMatchObject({ success: 0, failed: 1, error: expect.stringMatching(/401.*本机浏览器 OAuth/) });
    expect(createProviderConnection).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(accessToken);
  });

  it("imports arrays of token strings and backfills profile email", async () => {
    const accessToken = jwt({ "https://api.openai.com/profile": { email: "profile@example.com" } });
    const result = await post({ accounts: [accessToken] });
    expect(result.success).toBe(1);
    expect(createProviderConnection.mock.calls[0][0]).toMatchObject({ accessToken, email: "profile@example.com" });
    expect(createProviderConnection.mock.calls[0][0]).not.toHaveProperty("chatgptSession");
  });

  it("backfills JWT account information and supports mixed imports", async () => {
    const accessToken = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "jwt-account", chatgpt_plan_type: "pro" } });
    const result = await post({ accounts: [
      { user: { email: "web@example.com" }, accessToken, expires: "2030-01-01T00:00:00Z" },
      { email: "oauth@example.com", accessToken, refreshToken: "refresh", idToken: "id" },
      { user: { email: "invalid@example.com" } },
    ] });
    expect(result).toMatchObject({ success: 2, failed: 1 });
    expect(createProviderConnection.mock.calls[0][0]).toMatchObject({
      expiresAt: "2030-01-01T00:00:00.000Z",
      providerSpecificData: { chatgptAccountId: "jwt-account", chatgptPlanType: "pro" },
    });
    expect(createProviderConnection.mock.calls[1][0]).toMatchObject({ refreshToken: "refresh", idToken: "id" });
  });

  it("ignores an invalid session expiry", async () => {
    await post({ user: { email: "user@example.com" }, accessToken: "opaque", expires: "invalid" });
    expect(createProviderConnection.mock.calls[0][0]).not.toHaveProperty("expiresAt");
  });
});
