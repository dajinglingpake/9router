import { getCodexSubscriptionAccountId } from "../codexSubscriptionSnapshot.js";
import { saveProviderChatgptSession } from "../db/repos/connectionsRepo.js";
import { CODEX_CONFIG } from "./constants/oauth.js";
import { decodeJwtPayload } from "./providerHelpers.js";
import { chatgptSessionError, getChatgptSessionAccountId, parseChatgptSession } from "./chatgptSession.js";

const text = value => typeof value === "string" ? value.trim() : "";
const emailKey = value => text(value).toLowerCase();
const getClientId = claims => text(claims?.client_id);
const isNonCodexClient = clientId => Boolean(clientId && clientId !== CODEX_CONFIG.clientId);
const webSessionRequiresOAuth = "OpenAI Codex 接口不支持直接使用 ChatGPT 网页 Session 作为调用凭证，否则会返回 401。请先通过「本机浏览器 OAuth」添加同邮箱、同工作空间的账号，再补录网页 Session。";
export const codexSessionSavedMessage = "已补录网页 Session，原 Codex OAuth 凭证保持不变。";

function tokenExpiry(claims, expires) {
  const time = typeof claims?.exp === "number" ? claims.exp * 1000 : Date.parse(expires);
  return Number.isFinite(time) && time > 0 && time <= 8640000000000000 ? new Date(time).toISOString() : undefined;
}

export function normalizeCodexSession(raw) {
  if (typeof raw === "string") {
    const value = raw.trim();
    if (value.startsWith("{")) {
      try { raw = JSON.parse(value); } catch { throw Object.assign(new Error("Session JSON 格式无效。"), { status: 400 }); }
    } else raw = { accessToken: value };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};

  const accessToken = text(raw.accessToken);
  const claims = decodeJwtPayload(accessToken);
  const clientId = getClientId(claims);
  const tokenEmail = claims?.["https://api.openai.com/profile"]?.email || claims?.email || claims?.preferred_username;
  if (Object.hasOwn(raw, "sessionToken") || Object.hasOwn(raw, "authProvider")) {
    return { webSession: raw };
  }
  if (isNonCodexClient(clientId)) {
    throw chatgptSessionError(webSessionRequiresOAuth, 400);
  }

  const oauth = clientId === CODEX_CONFIG.clientId || Boolean(text(raw.refreshToken));
  const expiresAt = raw.expiresAt || tokenExpiry(claims, raw.expires);
  if (oauth || !raw.user || typeof raw.user !== "object") {
    const email = raw.user?.email || tokenEmail;
    return { oauth, account: !raw.email && typeof email === "string" ? { ...raw, email } : raw, expiresAt };
  }
  const item = { accessToken: raw.accessToken, idToken: null };
  if (typeof raw.user.email === "string") item.email = raw.user.email;
  const account = raw.account || {};
  item.providerSpecificData = {};
  if (typeof account.id === "string") item.providerSpecificData.chatgptAccountId = account.id;
  if (typeof account.planType === "string") item.providerSpecificData.chatgptPlanType = account.planType;

  if (expiresAt) item.expiresAt = expiresAt;
  return { account: item };
}

export async function importCodexWebSession(webSession, connectionId) {
  if (connectionId !== undefined && !text(connectionId)) {
    throw chatgptSessionError("补录网页 Session 的账号 ID 无效。", 400);
  }
  const raw = JSON.stringify(webSession);
  const claims = decodeJwtPayload(text(webSession.accessToken));
  const email = emailKey(webSession.user?.email);
  const accountId = text(getChatgptSessionAccountId(webSession));
  const tokenEmail = emailKey(claims?.["https://api.openai.com/profile"]?.email || claims?.email || claims?.preferred_username);
  const tokenAccountId = text(getChatgptSessionAccountId({ accessToken: webSession.accessToken }));
  if (!email || !accountId) throw chatgptSessionError(webSessionRequiresOAuth, 400);
  if ((tokenEmail && email !== tokenEmail) || (tokenAccountId && accountId !== tokenAccountId)) {
    throw chatgptSessionError("网页 Session 的邮箱或工作空间与其令牌不一致，请重新复制完整 JSON。", 400);
  }
  if (!text(webSession.sessionToken) && !text(webSession.authProvider)) {
    throw chatgptSessionError("请从 ChatGPT 复制完整的网页 Session JSON。", 400);
  }
  try { parseChatgptSession(raw); } catch (error) { throw chatgptSessionError(error.message, 400); }

  const isOAuthAccount = connection => connection?.provider === "codex" && connection.authType === "oauth"
    && !isNonCodexClient(getClientId(decodeJwtPayload(connection.accessToken)));
  const matches = connection => isOAuthAccount(connection) && emailKey(connection.email) === email
    && getCodexSubscriptionAccountId(connection) === accountId;
  const record = { raw, capturedAt: new Date().toISOString() };
  return saveProviderChatgptSession({ id: connectionId, matches }, record, connection => {
    if (!isOAuthAccount(connection)) throw chatgptSessionError(webSessionRequiresOAuth, 400);
    if (!matches(connection)) {
      throw chatgptSessionError("网页 Session 的邮箱或工作空间与原账号不一致，请切换到原账号后重试。");
    }
    return { id: connection.id, provider: connection.provider, email: connection.email, name: connection.name, workspace: accountId };
  });
}
