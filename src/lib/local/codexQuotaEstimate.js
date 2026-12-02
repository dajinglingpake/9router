import { CODEX_QUOTA_WINDOW_SECONDS } from "../../../open-sse/config/local/codexQuotaWindows.js";
import codexProvider from "../../../open-sse/providers/registry/codex.js";
import { CODEX_REVIEW_SUFFIX } from "../../../open-sse/providers/models/helpers.js";
import { normalizeCodexPlan } from "../../shared/utils/accountPlan.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const CODEX_ESTIMATE_LOOKBACK_DAYS = 14;
export const CODEX_ESTIMATE_LOOKBACK_MS = CODEX_ESTIMATE_LOOKBACK_DAYS * DAY_MS;
export const CODEX_ESTIMATE_MIN_DROP = 5;

function usesNormalQuota(model) {
  const id = String(model || "");
  const baseId = id.replace(/\([^()]+\)\s*$/, "").trim();
  const metadata = codexProvider.models.find(model => model.id === id || model.id === baseId);
  return (!metadata?.kind || metadata.kind === "llm")
    && (!metadata?.quotaFamily || metadata.quotaFamily === "normal")
    && !id.endsWith(CODEX_REVIEW_SUFFIX) && !id.includes("codex-spark");
}

const periods = Object.keys(CODEX_QUOTA_WINDOW_SECONDS);

function addWindowSample(state, { sample, cost }, name, plan) {
  const window = sample?.windows?.[name];
  const sampledAt = Date.parse(sample?.sampledAt);
  const resetAt = Date.parse(window?.resetAt);
  const percent = window?.remainingPercent;
  const valid = sample?.plan === plan && !window?.sharedWith
    && window?.windowSeconds === CODEX_QUOTA_WINDOW_SECONDS[name]
    && Number.isFinite(percent) && percent > 0 && percent <= 100
    && resetAt > sampledAt;
  if (!valid) {
    state.baseline = state.previous = null;
    return;
  }

  // The first sample is already post-request. Only subsequent batches count.
  const { previous, baseline } = state;
  if (baseline === null || previous.resetAt !== resetAt || sampledAt <= previous.sampledAt || percent > previous.percent || cost === null) {
    state.baseline = percent;
    state.intervalCost = 0;
  } else {
    state.intervalCost += cost;
    const drop = baseline - percent;
    if (drop >= CODEX_ESTIMATE_MIN_DROP) {
      state.totalDrop += drop;
      state.totalCost += state.intervalCost;
      state.baseline = percent;
      state.intervalCost = 0;
    }
  }
  state.previous = { percent, resetAt, sampledAt };
}

export function createCodexQuotaEstimator() {
  const accounts = new Map();
  const normalModels = new Map();

  function finishBatch(account) {
    if (!account.batch) return;
    const { sample } = account.batch;
    const plan = normalizeCodexPlan(sample?.plan);
    if (account.activePlan && account.activePlan !== plan) {
      for (const window of Object.values(account.plans.get(account.activePlan))) {
        window.baseline = window.previous = null;
      }
      account.activePlan = null;
    }
    if (plan === "unknown") {
      account.batch = null;
      return;
    }
    if (!account.plans.has(plan)) {
      account.plans.set(plan, Object.fromEntries(periods.map(name => [name, {
        baseline: null, previous: null, intervalCost: 0, totalCost: 0, totalDrop: 0,
      }])));
    }
    const sampledAt = Date.parse(sample?.sampledAt);
    if (Number.isFinite(sampledAt) && sampledAt >= account.latestAt) {
      account.latestAt = sampledAt;
      account.latestPlan = plan;
    }
    account.activePlan = plan;
    for (const name of periods) {
      addWindowSample(account.plans.get(plan)[name], account.batch, name, plan);
    }
    account.batch = null;
  }

  return {
    addRows(rows) {
      for (const row of rows) {
        if (!normalModels.has(row.model)) normalModels.set(row.model, usesNormalQuota(row.model));
        if (!normalModels.get(row.model)) continue;

        let account = accounts.get(row.connectionId);
        if (!account) {
          account = { plans: new Map(), activePlan: null, latestPlan: null, latestAt: -Infinity, batch: null };
          accounts.set(row.connectionId, account);
        }
        const sample = row.codexQuota;
        const exhausted = Object.values(sample?.windows || {}).some(window => !window.sharedWith && window.remainingPercent === 0);
        // Usage at the cap can include purchased credits or a truncated drop.
        const cost = !exhausted && Number.isFinite(row.cost) && row.cost > 0 ? row.cost : null;
        const previous = account.batch;
        if (sample?.sampledAt && previous?.sample?.sampledAt === sample.sampledAt) {
          previous.cost = previous.cost !== null && cost !== null ? previous.cost + cost : null;
        } else {
          finishBatch(account);
          account.batch = { sample, cost };
        }
      }
    },
    finish(plans) {
      const estimates = new Map();
      for (const [id, account] of accounts) {
        finishBatch(account);
        const plan = plans ? plans.get(id) : account.latestPlan;
        if (!plan || plan === "unknown") continue;
        const windows = account.plans.get(plan);
        const amounts = Object.fromEntries(periods.map(name => {
          const window = windows?.[name];
          return [name, window?.totalDrop > 0 ? window.totalCost / (window.totalDrop / 100) : null];
        }));
        estimates.set(id, { plan, amounts });
      }
      return estimates;
    },
  };
}

export function estimateCodexQuota(rows, plans) {
  const estimator = createCodexQuotaEstimator();
  estimator.addRows(rows);
  return new Map([...estimator.finish(plans)].map(([id, { amounts }]) => [id, amounts]));
}
