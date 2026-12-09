export const CODEX_OAUTH_REDIRECT_URI = "http://localhost:1455/auth/callback";

export function parseCodexOAuthCallback(input, expectedState) {
  let url;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error("请粘贴浏览器地址栏中的完整回调链接。");
  }
  if (`${url.origin}${url.pathname}` !== CODEX_OAUTH_REDIRECT_URI || url.username || url.password) {
    throw new Error("请粘贴以 http://localhost:1455/auth/callback 开头的回调链接。");
  }
  const state = url.searchParams.get("state");
  if (!state || state !== expectedState) throw new Error("回调链接与本次授权不匹配，请使用当前窗口的授权链接。");
  if (url.searchParams.has("error")) throw new Error("OpenAI 未完成授权，请重新打开授权链接。");
  const code = url.searchParams.get("code");
  if (!code) throw new Error("回调链接缺少授权码，请复制完整地址。");
  return { code, state };
}
