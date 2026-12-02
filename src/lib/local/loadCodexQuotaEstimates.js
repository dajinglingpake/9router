import { getCodexQuotaUsageBatches } from "../db/repos/usageRepo.js";
import { normalizeCodexPlan } from "./codexQuotaSummary.js";
import { CODEX_ESTIMATE_LOOKBACK_MS, createCodexQuotaEstimator } from "./codexQuotaEstimate.js";

const ESTIMATE_CACHE_TTL_MS = 5 * 60 * 1000;
const STALE_RETENTION_MS = 60 * 60 * 1000;
const state = globalThis.__ninerouterCodexQuotaEstimates ||= {
  cache: new Map(),
  pending: new Map(),
  tail: Promise.resolve(),
};

function queueEstimates(plans, now) {
  const job = state.tail.then(async () => {
    const estimator = createCodexQuotaEstimator(plans);
    for await (const rows of getCodexQuotaUsageBatches([...plans.keys()], now - CODEX_ESTIMATE_LOOKBACK_MS)) {
      estimator.addRows(rows);
    }
    const estimates = estimator.finish();
    const expiresAt = Math.max(now, Date.now()) + ESTIMATE_CACHE_TTL_MS;
    for (const [id, plan] of plans) {
      if (state.pending.get(id)?.job === job) {
        state.cache.set(id, { plan, amounts: estimates.get(id) ?? null, expiresAt });
      }
    }
    return estimates;
  }).finally(() => {
    for (const id of plans.keys()) {
      if (state.pending.get(id)?.job === job) state.pending.delete(id);
    }
  });
  for (const [id, plan] of plans) state.pending.set(id, { plan, job });
  state.tail = job.catch(error => console.warn("[Usage] Codex quota estimate failed:", error.message));
  return job;
}

function requestEstimates(snapshots, now) {
  const estimates = new Map();
  const missing = new Map();
  const pending = new Map();
  for (const [id, entry] of state.cache) {
    if (entry.expiresAt + STALE_RETENTION_MS <= now) state.cache.delete(id);
  }
  for (const [id, usage] of snapshots) {
    const plan = normalizeCodexPlan(usage?.plan);
    if (plan === "unknown") continue;
    const cached = state.cache.get(id);
    if (cached?.plan === plan) {
      estimates.set(id, cached.amounts);
      if (cached.expiresAt > now) continue;
    }
    const current = state.pending.get(id);
    if (current?.plan === plan) pending.set(id, current.job);
    else missing.set(id, plan);
  }
  if (missing.size) {
    const job = queueEstimates(missing, now);
    for (const id of missing.keys()) pending.set(id, job);
  }
  return { estimates, pending };
}

export function readCodexQuotaEstimates(snapshots, now = Date.now()) {
  const { estimates, pending } = requestEstimates(snapshots, now);
  return { estimates, pending: pending.size > 0 };
}

export async function loadCodexQuotaEstimates(snapshots, now = Date.now()) {
  const { estimates, pending } = requestEstimates(snapshots, now);
  await Promise.all([...pending].map(async ([id, job]) => {
    estimates.set(id, (await job).get(id) ?? null);
  }));
  return estimates;
}
