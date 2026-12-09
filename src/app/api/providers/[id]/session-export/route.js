import { getProviderConnectionById } from "@/models";
import { decodeJwtPayload } from "@/lib/oauth/providerHelpers";
import { refreshAndUpdateCredentials } from "@/lib/providerUsage";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { getRecordedChatgptSession } from "@/lib/oauth/chatgptSession";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const failure = (error, status) => Response.json({ error }, { status, headers });
const text = value => typeof value === "string" ? value.trim() : "";
const filename = label => `session-${label.replace(/[^a-zA-Z0-9@._-]/g, "_").slice(0, 100)}.txt`;
const download = (raw, label) => new Response(raw, {
  headers: {
    ...headers, "Content-Type": "text/plain; charset=utf-8",
    "Content-Disposition": `attachment; filename="${filename(label)}"`,
  },
});
const accessExpiry = (connection, access = decodeJwtPayload(text(connection.accessToken))) =>
  typeof access?.exp === "number" ? access.exp * 1000 : Date.parse(connection.expiresAt || connection.tokenExpiresAt);
const expired = expires => Number.isFinite(expires) && expires <= Date.now();

export async function GET(request, { params }) {
  try {
    const asJson = new URL(request.url).searchParams.get("format") === "json";
    const { id } = await params;
    let connection = await getProviderConnectionById(id);
    if (!connection) return failure("账号不存在，请刷新页面。", 404);
    if (connection.provider !== "codex" || !["oauth", "access_token"].includes(connection.authType)) {
      return failure("仅支持导出 Codex 账号的 Session。", 400);
    }
    const recorded = getRecordedChatgptSession(connection);
    if (recorded) {
      const { raw, capturedAt, session } = recorded;
      const email = session.user.email;
      if (!asJson) return download(raw, email || connection.id);
      return Response.json({
        source: "recorded", raw, filename: filename(email || connection.id), email,
        capturedAt: capturedAt || null, expiresAt: session.expires || null, isExpired: expired(Date.parse(session.expires)),
      }, { headers });
    }
    const unavailable = (error, status) => asJson ? Response.json({
      source: "none", raw: null, filename: filename(connection.email || connection.id), email: connection.email || null,
      capturedAt: null, expiresAt: null, isExpired: false,
      message: "当前账号未保留完整网页 Session，请重新登录后自动记录。",
    }, { headers }) : failure(error, status);

    const hasAccessToken = Boolean(text(connection.accessToken));
    if (!asJson && !hasAccessToken) return unavailable("账号没有登录凭证，请重新授权后下载。", 400);
    if (connection.refreshToken && (!asJson || !hasAccessToken || expired(accessExpiry(connection)))) {
      try {
        const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
        ({ connection } = await refreshAndUpdateCredentials(connection, asJson, {
          ...proxy, signal: AbortSignal.timeout(25000),
        }));
      } catch {
        return unavailable("登录凭证刷新失败，请重新授权后下载。", 401);
      }
    }

    const accessToken = text(connection.accessToken);
    if (!accessToken) return unavailable("账号没有登录凭证，请重新授权后下载。", 400);
    const access = decodeJwtPayload(accessToken) || {};
    const identity = decodeJwtPayload(connection.idToken) || {};
    const profile = access["https://api.openai.com/profile"] || {};
    const auth = access["https://api.openai.com/auth"] || identity["https://api.openai.com/auth"] || {};
    const data = connection.providerSpecificData || {};
    const expires = accessExpiry(connection, access);
    if (expired(expires)) {
      return unavailable("登录凭证已过期，请重新授权后下载。", 401);
    }

    // Export the available account fields from the existing OAuth credentials.
    const user = {};
    const userFields = {
      id: identity.sub || access.sub,
      email: connection.email || identity.email || profile.email || access.email,
      name: identity.name || profile.name,
      image: identity.picture || profile.picture,
    };
    for (const [key, value] of Object.entries(userFields)) {
      if (text(value)) user[key] = text(value);
    }
    const account = {};
    const accountId = text(data.workspaceId || data.accountId || data.chatgptAccountId || auth.chatgpt_account_id);
    const planType = text(data.chatgptPlanType || auth.chatgpt_plan_type);
    if (accountId) account.id = accountId;
    if (planType) account.planType = planType;
    const session = { user, account, accessToken };
    if (Number.isFinite(expires) && expires <= 8640000000000000) session.expires = new Date(expires).toISOString();
    const raw = `${JSON.stringify(session, null, 2)}\n`;
    if (!asJson) return download(raw, user.email || connection.id);
    return Response.json({
      source: "fallback", raw, filename: filename(user.email || connection.id), email: user.email || connection.email || null,
      capturedAt: null, expiresAt: session.expires || null, isExpired: false,
    }, { headers });
  } catch {
    return failure("Session 下载失败，请稍后重试。", 500);
  }
}
