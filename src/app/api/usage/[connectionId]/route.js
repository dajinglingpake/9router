import { getProviderConnectionById } from "@/lib/localDb";
import { loadConnectionUsage } from "@/lib/providerUsage";
import { notifyAccountUsage } from "@/lib/alerts/monitor";
import { parseGeminiQuota } from "@/lib/geminiUsage";
import { setGeminiModelQuota } from "@/lib/db/repos/connectionsRepo";
import { getExclusiveApiKeyIds } from "@/shared/utils/accountApiKeyBindings.js";
import { loadCodexQuotaEstimates } from "@/lib/local/loadCodexQuotaEstimates.js";
import { remainingFraction } from "@/lib/local/codexQuotaSummary.js";
import { CODEX_QUOTA_WINDOW_SECONDS } from "open-sse/config/local/codexQuotaWindows.js";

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
    const usage = await loadConnectionUsage(connection, { force, signal: request.signal });
    request.signal.throwIfAborted();
    void notifyAccountUsage(connection, usage).catch(() => console.warn("[Alerts] Unable to evaluate quota response"));
    if (connection.provider === "codex" && connection.authType === "oauth" && getExclusiveApiKeyIds(connection).length && usage?.quotas) {
      const now = Date.now();
      const estimates = await loadCodexQuotaEstimates([[connectionId, usage]], now).catch(() => null);
      if (estimates) {
        const amounts = estimates.get(connectionId);
        const codexQuotaDollars = Object.fromEntries(Object.entries(CODEX_QUOTA_WINDOW_SECONDS).flatMap(([name, seconds]) => {
          const quota = usage.quotas[name];
          if (quota?.windowSeconds !== seconds || quota.sharedWith) return [];
          const fullUsd = amounts?.[name] ?? null;
          const remaining = remainingFraction(quota, now);
          return [[name, {
            fullUsd,
            remainingUsd: fullUsd === null || remaining === null ? null : fullUsd * remaining,
          }]];
        }));
        return Response.json({ ...usage, codexQuotaDollars });
      }
    }
    return Response.json(usage);
  } catch (error) {
    return Response.json({ error: error.message }, { status: error.status === 401 ? 401 : 500 });
  }
}
