import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { parseJson } from "../helpers/jsonCol.js";

export async function* readCodexQuotaUsageBatches(db, connectionIds, startDate) {
  if (!connectionIds.length) return;
  const ids = connectionIds.map(() => "?").join(", ");
  const hourMs = 60 * 60 * 1000;
  const batchSize = 512;
  const endDate = Math.max(startDate + hourMs, Date.now());
  const start = new Date(startDate).toISOString();
  let firstId = Infinity;
  let lastId = 0;
  // History may contain backdated rows. Find the full ID range via the timestamp
  // index in short scans, then read it in insertion order for the estimator.
  for (let from = startDate, to = Math.min(from + hourMs, endDate); ; from = to, to = Math.min(from + hourMs, endDate)) {
    await yieldToEventLoop();
    const lower = new Date(from).toISOString();
    const { first, last } = to < endDate
      ? db.get("SELECT MIN(id) AS first, MAX(id) AS last FROM usageHistory INDEXED BY idx_uh_ts WHERE timestamp >= ? AND timestamp < ?",
        [lower, new Date(to).toISOString()])
      : db.get("SELECT MIN(id) AS first, MAX(id) AS last FROM usageHistory INDEXED BY idx_uh_ts WHERE timestamp >= ?", [lower]);
    if (first !== null) {
      firstId = Math.min(firstId, first);
      lastId = Math.max(lastId, last);
    }
    if (to >= endDate) break;
  }
  for (let id = firstId; id <= lastId; id += batchSize) {
    await yieldToEventLoop();
    const rows = db.all(
      `SELECT connectionId, model, cost, CASE WHEN json_valid(meta) THEN meta -> '$.codexQuota' END AS quota
       FROM usageHistory INDEXED BY idx_uh_conn
       WHERE connectionId IN (${ids}) AND id BETWEEN ? AND ? AND timestamp >= ?
         AND provider = 'codex' AND status IN ('ok', 'success')
       ORDER BY id ASC`,
      [...connectionIds, id, Math.min(id + batchSize - 1, lastId), start],
    );
    yield rows.map(({ quota, ...row }) => ({ ...row, codexQuota: parseJson(quota) }));
  }
}
