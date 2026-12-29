import { getProviderConnectionById } from "@/lib/localDb";
import { loadConnectionUsage } from "@/lib/providerUsage";
import { notifyAccountUsage } from "@/lib/alerts/monitor";
import { parseGeminiQuota } from "@/lib/geminiUsage";
import { setGeminiModelQuota } from "@/lib/db/repos/connectionsRepo";
import { getExclusiveApiKeyIds } from "@/shared/utils/accountApiKeyBindings.js";
import { getSavedCodexQuotaEstimates } from "@/lib/local/loadCodexQuotaEstimates.js";
import { getCodexQuotaDollars } from "@/lib/local/codexQuotaSummary.js";

import { releaseRateLimitFromUsage } from "@/sse/services/auth.js";
import { CODEX_QUOTA_LOCK_PREFIX } from "@/sse/local/quotaRouting.js";

export { refreshAndUpdateCredentials } from "@/lib/providerUsage";

export async function PATCH(request, { params }) {
  const { connectionId } = await params;
  const quota = parseGeminiQuota(await request.json().catch(() => null));
  if (!quota) return Response.json({ error: "请输入有效的模型 ID 和非负整数额度。" }, { status: 400 });
  const saved = await setGeminiModelQuota(connectionId, quota.model, quota.limits, quota.partial);
  if (!saved) return Response.json({ error: "未找到该 Gemini 连接。" }, { status: 404 });
  return Response.json(quota);
}

export async function GET(request, { params }) {
  try {
    const { connectionId } = await params;
    const connection = await getProviderConnectionById(connectionId);
    if (!connection) return Response.json({ error: "Connection not found" }, { status: 404 });
    const force = new URL(request.url).searchParams.get("force") === "1";
    const readStartedAt = Date.now();
    const hasActiveCodexQuotaLock = connection.provider === "codex"
      && Object.entries(connection).some(([key, value]) => key.startsWith(CODEX_QUOTA_LOCK_PREFIX) && Date.parse(value) > readStartedAt);
    const shouldCheckRelease = Number(connection.errorCode) === 429 || hasActiveCodexQuotaLock;
    const usage = await loadConnectionUsage(connection, { force: force || shouldCheckRelease, signal: request.signal });
    request.signal.throwIfAborted();
    if (shouldCheckRelease) {
      await releaseRateLimitFromUsage(connection.id, usage, readStartedAt)
        .catch(error => console.warn(`[Usage] ${connection.provider}: failed to release 429 lock: ${error.message}`));
    }
    void notifyAccountUsage(connection, usage).catch(() => console.warn("[Alerts] Unable to evaluate quota response"));
    if (connection.provider === "codex" && connection.authType === "oauth" && getExclusiveApiKeyIds(connection).length && usage?.quotas) {
      const saved = await getSavedCodexQuotaEstimates();
      if (saved) return Response.json({ ...usage, codexQuotaDollars: getCodexQuotaDollars(usage, saved.accounts[connectionId]) });
    }
    return Response.json(usage);
  } catch (error) {
    return Response.json({ error: error.message }, { status: error.status === 401 ? 401 : 500 });
  }
}
