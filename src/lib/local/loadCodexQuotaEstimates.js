import { getCodexQuotaUsageRows } from "../db/repos/usageRepo.js";
import { normalizeCodexPlan } from "./codexQuotaSummary.js";
import { CODEX_ESTIMATE_LOOKBACK_MS, estimateCodexQuota } from "./codexQuotaEstimate.js";

const ESTIMATE_CACHE_TTL_MS = 5 * 60 * 1000;
const cache = globalThis.__ninerouterCodexQuotaEstimateCache ||= new Map();

export async function loadCodexQuotaEstimates(snapshots, now = Date.now()) {
  const estimates = new Map();
  const missing = new Map();
  for (const [id, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(id);
  }
  for (const [id, usage] of snapshots) {
    const plan = normalizeCodexPlan(usage?.plan);
    if (plan === "unknown") continue;
    const cached = cache.get(id);
    if (cached?.plan === plan) estimates.set(id, cached.amounts);
    else missing.set(id, plan);
  }
  if (!missing.size) return estimates;

  const rows = await getCodexQuotaUsageRows([...missing.keys()], now - CODEX_ESTIMATE_LOOKBACK_MS);
  const calculated = estimateCodexQuota(rows, missing);
  for (const [id, plan] of missing) {
    const amounts = calculated.get(id) ?? null;
    cache.set(id, { plan, amounts, expiresAt: now + ESTIMATE_CACHE_TTL_MS });
    estimates.set(id, amounts);
  }
  return estimates;
}
