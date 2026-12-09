import { describe, expect, it } from "vitest";
import { CODEX_OAUTH_REDIRECT_URI, parseCodexOAuthCallback } from "@/shared/utils/codexOAuthCallback";

describe("pasted Codex OAuth callback", () => {
  it("accepts the localhost callback on a remote dashboard and decodes the code", () => {
    expect(parseCodexOAuthCallback(` ${CODEX_OAUTH_REDIRECT_URI}?code=a%2Bb&state=attempt `, "attempt"))
      .toEqual({ code: "a+b", state: "attempt" });
  });

  it.each([
    ["not a URL", "完整回调链接"],
    ["http://192.168.3.28:20128/callback?code=a&state=attempt", "开头"],
    [`${CODEX_OAUTH_REDIRECT_URI}?code=a&state=another-attempt`, "不匹配"],
    [`${CODEX_OAUTH_REDIRECT_URI}?code=a`, "不匹配"],
    [`${CODEX_OAUTH_REDIRECT_URI}?error=access_denied&state=attempt`, "未完成授权"],
    [`${CODEX_OAUTH_REDIRECT_URI}?state=attempt`, "缺少授权码"],
  ])("rejects %s", (url, message) => {
    expect(() => parseCodexOAuthCallback(url, "attempt")).toThrow(message);
  });
});
