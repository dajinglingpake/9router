import codex from "open-sse/providers/registry/codex.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { getProviderConnectionById, updateProviderConnection } from "@/lib/db/repos/connectionsRepo.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { refreshAndUpdateCredentials } from "@/lib/providerUsage";
import { normalizeAccountPlanType } from "@/shared/utils/accountPlan.js";
import { getCodexSubscriptionAccountId } from "./codexSubscriptionSnapshot.js";
import { getAccountExpiry } from "./accountExpiry.js";
import { getAccountPlan } from "./accountPlan.js";

export class CodexSubscriptionError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const changed = () => new CodexSubscriptionError("账号登录状态或订阅记录已更新，请刷新页面后重试。", 409);
const expired = () => new CodexSubscriptionError("登录凭证已失效，请重新登录后同步订阅。", 401);

function matchesConnection(original, accountId, latest) {
  return latest.provider === original.provider && latest.authType === original.authType &&
    latest.accessToken === original.accessToken && latest.refreshToken === original.refreshToken &&
    latest.idToken === original.idToken && latest.lastRefreshAt === original.lastRefreshAt &&
    getCodexSubscriptionAccountId(latest) === accountId;
}

async function parseSubscription(response, accountId) {
  try {
    const data = await response.json();
    if (!data || data.error || data.success === false) throw new Error();
    const inactive = data.entitlement?.has_active_subscription === false || data.is_active === false;
    const until = data.active_until;
    let at = null;
    if (!inactive && until !== null && until !== "") {
      if (typeof until !== "string") throw new Error();
      at = new Date(until).toISOString();
    }
    return {
      accountId, at, checkedAt: new Date().toISOString(),
      planType: inactive ? "free" : normalizeAccountPlanType(data.plan_type),
    };
  } catch {
    throw new CodexSubscriptionError("OpenAI 返回了无法识别的订阅数据，请稍后重试。", 502);
  }
}

export async function syncCodexSubscription(id) {
  let connection = await getProviderConnectionById(id);
  if (!connection) throw new CodexSubscriptionError("账号不存在，请刷新页面。", 404);
  if (connection.provider !== "codex" || !["oauth", "access_token"].includes(connection.authType)) {
    throw new CodexSubscriptionError("仅支持同步 Codex 账号的订阅。", 400);
  }
  if (!connection.accessToken) throw expired();
  const accountId = getCodexSubscriptionAccountId(connection);
  if (!accountId) throw new CodexSubscriptionError("缺少 ChatGPT 账号 ID，请重新登录后同步订阅。", 400);

  const url = new URL("https://chatgpt.com/backend-api/subscriptions");
  url.searchParams.set("account_id", accountId);
  const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData);
  const options = { ...proxy, strictProxy: proxy.strictProxy === true || proxy.connectionProxyEnabled === true, signal: AbortSignal.timeout(15000) };
  const send = async () => {
    try {
      return await proxyAwareFetch(url.toString(), {
        method: "GET", redirect: "error", cache: "no-store",
        headers: { ...codex.transport.headers, Accept: "application/json", Authorization: `Bearer ${connection.accessToken}`, "ChatGPT-Account-ID": accountId },
      }, options);
    } catch {
      throw new CodexSubscriptionError("无法连接 OpenAI，请检查账号代理或网络后重试。", 502);
    }
  };

  const previousSync = connection.codexSubscription?.checkedAt;
  let response = await send();
  if (response.status === 401 && connection.refreshToken) {
    try {
      const original = connection;
      ({ connection } = await refreshAndUpdateCredentials(original, true, options, latest => matchesConnection(original, accountId, latest)));
    } catch {
      throw expired();
    }
    if (!connection?.accessToken || getCodexSubscriptionAccountId(connection) !== accountId) throw changed();
    response = await send();
  }
  if (!response.ok) {
    if (response.headers.get("cf-mitigated") === "challenge") {
      throw new CodexSubscriptionError("OpenAI 要求网页登录验证，请完成验证后重试。", 403);
    }
    if (response.status === 401) throw expired();
    const status = response.status >= 400 && response.status < 500 ? response.status : 502;
    throw new CodexSubscriptionError(`OpenAI 未能读取订阅（HTTP ${response.status}），请稍后重试。`, status);
  }

  const codexSubscription = await parseSubscription(response, accountId);
  const saved = await updateProviderConnection(id, { codexSubscription }, {
    matches: latest => matchesConnection(connection, accountId, latest) && latest.codexSubscription?.checkedAt === previousSync,
  });
  if (!saved) throw changed();
  return { accountExpiry: getAccountExpiry(saved), accountPlan: getAccountPlan(saved) };
}
