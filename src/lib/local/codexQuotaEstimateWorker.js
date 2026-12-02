import { parentPort, workerData } from "node:worker_threads";
import { readCodexQuotaUsageBatches } from "../db/repos/codexQuotaUsageRows.js";
import { createCodexQuotaEstimator } from "./codexQuotaEstimate.js";

async function estimate({ driver, filename, connectionIds, startDate }) {
  const db = driver === "node:sqlite"
    ? new (await import("node:sqlite")).DatabaseSync(filename, { readOnly: true })
    : new (await import("better-sqlite3")).default(filename, { readonly: true, fileMustExist: true });
  try {
    db.exec("PRAGMA busy_timeout=1200");
    const statements = new Map();
    function prepare(sql) {
      if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
      return statements.get(sql);
    }
    const reader = {
      get: (sql, params) => prepare(sql).get(...params),
      all: (sql, params) => prepare(sql).all(...params),
    };
    const estimator = createCodexQuotaEstimator();
    for await (const rows of readCodexQuotaUsageBatches(reader, connectionIds, startDate)) estimator.addRows(rows);
    return Object.fromEntries(estimator.finish());
  } finally {
    db.close();
  }
}

estimate(workerData).then(
  accounts => parentPort.postMessage({ accounts }),
  error => parentPort.postMessage({ error: error.message }),
);
