import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { getAdapter } from "../db/driver.js";
import { DATA_FILE } from "../db/paths.js";
import { getMetaSync, setMetaSync } from "../db/helpers/metaStore.js";
import { parseJson } from "../db/helpers/jsonCol.js";
import { getProviderConnections } from "../db/repos/connectionsRepo.js";
import { getCodexQuotaUsageBatches } from "../db/repos/usageRepo.js";
import { CODEX_ESTIMATE_LOOKBACK_MS, createCodexQuotaEstimator } from "./codexQuotaEstimate.js";

const STORE_KEY = "codexQuotaEstimates";
const HOUR_MS = 60 * 60 * 1000;
const SCHEDULE_CHECK_MS = 60 * 1000;
const WORKER_TIMEOUT_MS = 5 * 60 * 1000;
const runtime = globalThis.__ninerouterCodexQuotaEstimateRuntime ||= { job: null, timer: null };

async function estimateAccounts(connectionIds, startDate) {
  if (!connectionIds.length) return {};
  const { driver } = await getAdapter();
  const [major, minor] = process.versions.node.split(".").map(Number);
  const supportsModuleDetection = major > 22 || (major === 22 && minor >= 7);
  if (supportsModuleDetection && (driver === "node:sqlite" || driver === "better-sqlite3")) {
    const name = "codexQuotaEstimateWorker.js";
    const appEntry = join(process.cwd(), "src", "lib", "local", name);
    const entry = existsSync(appEntry) ? appEntry : join(dirname(fileURLToPath(import.meta.url)), name);
    const worker = new Worker(entry, {
      execArgv: [],
      workerData: { driver, filename: DATA_FILE, connectionIds, startDate },
    });
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        worker.once("message", ({ accounts, error }) => error ? reject(new Error(error)) : resolve(accounts));
        worker.once("error", reject);
        worker.once("exit", code => reject(new Error(`Codex estimate worker exited before returning results (${code})`)));
        timer = setTimeout(() => {
          reject(new Error("Codex estimate worker timed out"));
          void worker.terminate();
        }, WORKER_TIMEOUT_MS);
        timer.unref?.();
      });
    } finally {
      clearTimeout(timer);
    }
  }

  // Fall back to the active adapter for runtimes without a native SQLite worker.
  const estimator = createCodexQuotaEstimator();
  for await (const rows of getCodexQuotaUsageBatches(connectionIds, startDate)) estimator.addRows(rows);
  return Object.fromEntries(estimator.finish());
}

function readRecord(db) {
  return parseJson(getMetaSync(db, STORE_KEY), {}) || {};
}

async function updateRecord(update) {
  const db = await getAdapter();
  return db.transaction(() => {
    const next = update(readRecord(db));
    if (next) setMetaSync(db, STORE_KEY, JSON.stringify(next));
    return next;
  });
}

export async function getSavedCodexQuotaEstimates() {
  return readRecord(await getAdapter()).snapshot ?? null;
}

export async function getCodexQuotaEstimateStatus() {
  const record = readRecord(await getAdapter());
  const running = runtime.job !== null;
  return {
    running,
    intervalHours: record.intervalHours ?? 0,
    nextRunAt: record.nextRunAt ?? null,
    lastError: running ? null : record.lastAttempt === "running" ? "上次估算在服务退出时中断，请重新更新。" : record.lastError ?? null,
    snapshot: record.snapshot ?? null,
  };
}

export async function setCodexQuotaEstimateInterval(intervalHours, now = Date.now()) {
  await updateRecord(record => ({
    ...record, intervalHours, nextRunAt: intervalHours ? now + intervalHours * HOUR_MS : null,
  }));
}

async function runEstimateUpdate(scheduled, now) {
  const started = await updateRecord(record => {
    if (scheduled && (!record.intervalHours || !record.nextRunAt || record.nextRunAt > now)) return null;
    return {
      ...record,
      lastAttempt: "running",
      lastError: null,
      nextRunAt: record.intervalHours ? now + record.intervalHours * HOUR_MS : null,
    };
  });
  if (!started) return false;

  try {
    const connections = await getProviderConnections({ provider: "codex", isActive: true });
    const ids = connections.filter(connection =>
      connection.provider === "codex" && connection.authType === "oauth" && connection.isActive !== false,
    ).map(connection => connection.id);
    const accounts = await estimateAccounts(ids, now - CODEX_ESTIMATE_LOOKBACK_MS);
    await updateRecord(record => ({
      ...record,
      lastAttempt: "success",
      snapshot: { revision: (record.snapshot?.revision ?? 0) + 1, completedAt: Math.max(now, Date.now()), accounts },
    }));
    return true;
  } catch (error) {
    console.warn("[Usage] Codex quota estimate failed:", error.message);
    await updateRecord(record => ({ ...record, lastAttempt: "error", lastError: "估算失败，请重试。上次完成的结果仍可查看。" }));
    return false;
  }
}

export function startCodexQuotaEstimateUpdate({ scheduled = false, now = Date.now() } = {}) {
  if (runtime.job) return runtime.job;
  const job = runEstimateUpdate(scheduled, now)
    .catch(error => {
      console.warn("[Usage] Unable to store Codex quota estimates:", error.message);
      return false;
    })
    .finally(() => { runtime.job = null; });
  runtime.job = job;
  return job;
}

export async function runScheduledCodexQuotaEstimate(now = Date.now()) {
  if (runtime.job) return false;
  const { intervalHours, nextRunAt } = readRecord(await getAdapter());
  if (!intervalHours || !nextRunAt || nextRunAt > now) return false;
  return startCodexQuotaEstimateUpdate({ scheduled: true, now });
}

export function startCodexQuotaEstimateScheduler() {
  if (runtime.timer || ["phase-production-build", "phase-export", "phase-static"].includes(process.env.NEXT_PHASE)) return;
  const tick = () => void runScheduledCodexQuotaEstimate()
    .catch(error => console.warn("[Usage] Codex estimate scheduler failed:", error.message));
  runtime.timer = setInterval(tick, SCHEDULE_CHECK_MS);
  runtime.timer.unref?.();
  tick();
}
