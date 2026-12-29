import { EventEmitter } from "events";
import { createHash } from "crypto";
import { readCodexQuotaUsageBatches } from "./codexQuotaUsageRows.js";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { getMeta, setMeta } from "../helpers/metaStore.js";
import { getRequestLogContext } from "../../requestCaller.js";
import { saveRequestError } from "./requestErrorsRepo.js";

function maskApiKey(key) {
  if (!key || typeof key !== "string") return null;
  const trimmed = key.trim();
  if (trimmed.length <= 12) return trimmed.charAt(0) + "***";
  // Keep the tail: keys sharing a machine-id prefix (team keys) must not collide.
  return trimmed.slice(0, 8) + "***" + trimmed.slice(-4);
}

function apiKeyIdentity(key) {
  if (!key || typeof key !== "string") return "local-no-key";
  return createHash("sha256").update(key.trim()).digest("hex").slice(0, 16);
}

const PENDING_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const ERROR_HIGHLIGHT_MS = 10 * 1000;
const RING_CAP = 50;
const RECENT_REQUEST_LIMIT = 20;
const IMAGE_GENERATION_ENDPOINT = /^\/(?:api\/)?v1\/images\/generations\/?$/;
const CONN_CACHE_TTL_MS = 30 * 1000;
const PERIOD_MS = { "24h": 86400000, "7d": 604800000, "30d": 2592000000, "60d": 5184000000 };

// In-memory state shared across Next.js modules
if (!global._pendingRequests) global._pendingRequests = { byModel: {}, byAccount: {} };
if (!global._lastErrorProvider) global._lastErrorProvider = { provider: "", ts: 0 };
if (!global._statsEmitter) {
  global._statsEmitter = new EventEmitter();
  global._statsEmitter.setMaxListeners(50);
}
if (!global._pendingRequestStarts) global._pendingRequestStarts = {};
if (!global._pendingRequestDetails) global._pendingRequestDetails = {};
if (!global._pendingGroups) global._pendingGroups = new Map();
if (!global._recentRing) global._recentRing = { items: [], initialized: false };
if (!global._connectionMapCache) global._connectionMapCache = { map: {}, ts: 0 };
if (!global._statsEmitTimers) global._statsEmitTimers = { pending: null, update: null };
if (!global._runtimeRequestErrors) global._runtimeRequestErrors = [];

const pendingRequests = global._pendingRequests;
const lastErrorProvider = global._lastErrorProvider;
const pendingRequestStarts = global._pendingRequestStarts;
const pendingRequestDetails = global._pendingRequestDetails;
const pendingGroups = global._pendingGroups;
const recentRing = global._recentRing;
const connCache = global._connectionMapCache;
const statsEmitTimers = global._statsEmitTimers;
const runtimeRequestErrors = global._runtimeRequestErrors;

export const statsEmitter = global._statsEmitter;

function scheduleStatsEvent(event, delayMs = 150) {
  const key = event === "update" ? "update" : "pending";
  if (statsEmitTimers[key]) return;
  statsEmitTimers[key] = setTimeout(() => {
    statsEmitTimers[key] = null;
    statsEmitter.emit(event);
  }, delayMs);
  statsEmitTimers[key]?.unref?.();
}

function getLocalDateKey(timestamp) {
  const d = timestamp ? new Date(timestamp) : new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function addToCounter(target, key, values) {
  if (!target[key]) target[key] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 };
  target[key].requests += values.requests || 1;
  target[key].promptTokens += values.promptTokens || 0;
  target[key].completionTokens += values.completionTokens || 0;
  target[key].cachedTokens += values.cachedTokens || 0;
  target[key].cost += values.cost || 0;
  if (values.meta) Object.assign(target[key], values.meta);
}

function aggregateEntryToDay(day, entry) {
  const promptTokens = entry.tokens?.prompt_tokens || entry.tokens?.input_tokens || 0;
  const completionTokens = entry.tokens?.completion_tokens || entry.tokens?.output_tokens || 0;
  const cachedTokens = entry.tokens?.cached_tokens || entry.tokens?.cache_read_input_tokens || 0;
  const cost = entry.cost || 0;
  const vals = { promptTokens, completionTokens, cachedTokens, cost };

  day.requests = (day.requests || 0) + 1;
  day.promptTokens = (day.promptTokens || 0) + promptTokens;
  day.completionTokens = (day.completionTokens || 0) + completionTokens;
  day.cachedTokens = (day.cachedTokens || 0) + cachedTokens;
  day.cost = (day.cost || 0) + cost;

  day.byProvider ||= {};
  day.byModel ||= {};
  day.byAccount ||= {};
  day.byApiKey ||= {};
  day.byEndpoint ||= {};
  day.byClientIp ||= {};

  if (entry.provider) addToCounter(day.byProvider, entry.provider, vals);

  const modelKey = entry.provider ? `${entry.model}|${entry.provider}` : entry.model;
  addToCounter(day.byModel, modelKey, { ...vals, meta: { rawModel: entry.model, provider: entry.provider } });

  if (entry.connectionId) {
    addToCounter(day.byAccount, entry.connectionId, { ...vals, meta: { rawModel: entry.model, provider: entry.provider } });
  }

  const apiKeyVal = entry.apiKey && typeof entry.apiKey === "string" ? entry.apiKey : "local-no-key";
  const akModelKey = `${apiKeyVal}|${entry.model}|${entry.provider || "unknown"}`;
  addToCounter(day.byApiKey, akModelKey, { ...vals, meta: { rawModel: entry.model, provider: entry.provider, apiKey: entry.apiKey || null } });

  const clientIp = entry.clientIp || "unknown";
  const ipKey = `${clientIp}|${apiKeyVal}|${entry.model}|${entry.provider || "unknown"}`;
  addToCounter(day.byClientIp, ipKey, { ...vals, meta: { clientIp, rawModel: entry.model, provider: entry.provider, apiKey: entry.apiKey || null } });

  const endpoint = entry.endpoint || "Unknown";
  const epKey = `${endpoint}|${entry.model}|${entry.provider || "unknown"}`;
  addToCounter(day.byEndpoint, epKey, { ...vals, meta: { endpoint, rawModel: entry.model, provider: entry.provider } });
}

function pushToRing(entry) {
  recentRing.items.push(entry);
  if (recentRing.items.length > RING_CAP) {
    recentRing.items = recentRing.items.slice(-RING_CAP);
  }
}

async function getConnectionMapCached() {
  if (Date.now() - connCache.ts < CONN_CACHE_TTL_MS) return connCache.map;
  try {
    const { getProviderConnections } = await import("./connectionsRepo.js");
    const all = await getProviderConnections();
    const map = {};
    for (const c of all) map[c.id] = c.name || c.email || c.id;
    connCache.map = map;
    connCache.ts = Date.now();
  } catch {}
  return connCache.map;
}

async function getClientIpAliasMapCached() {
  try {
    const { getClientIpAliasMap } = await import("./clientIpAliasesRepo.js");
    return await getClientIpAliasMap();
  } catch {
    return {};
  }
}

function applyClientIpAliases(stats, aliasMap) {
  for (const [key, row] of Object.entries(stats.byClientIp || {})) {
    const clientIp = row.clientIp || "unknown";
    const clientAlias = aliasMap[clientIp] || "";
    row.clientAlias = clientAlias;
    // Preserve the stable per-IP key on each row for UI editing.
    row.clientIpKey = key;
  }
}

async function ensureRingInitialized() {
  if (recentRing.initialized) return;
  recentRing.initialized = true;
  try {
    const db = await getAdapter();
    const rows = db.all(`SELECT timestamp, provider, model, connectionId, apiKey, endpoint, clientIp, cost, status, tokens FROM usageHistory ORDER BY id DESC LIMIT ?`, [RING_CAP]);
    recentRing.items = rows.reverse().map((r) => ({
      timestamp: r.timestamp, provider: r.provider, model: r.model, connectionId: r.connectionId,
      apiKey: r.apiKey, endpoint: r.endpoint, clientIp: r.clientIp, cost: r.cost, status: r.status,
      tokens: parseJson(r.tokens, {}),
    }));
  } catch {}
}

async function calculateCost(provider, model, tokens) {
  if (!tokens || !provider || !model) return 0;
  try {
    const { getPricingForModel } = await import("./pricingRepo.js");
    const pricing = await getPricingForModel(provider, model);
    if (!pricing) return 0;

    // Delegate the actual math to the single source of truth (avoids the two
    // copies drifting apart — see open-sse/providers/pricing.js for the
    // cache-inclusive prompt_tokens convention this assumes).
    const { calculateCostFromTokens } = await import("open-sse/providers/pricing.js");
    return calculateCostFromTokens(tokens, pricing);
  } catch (e) {
    console.error("Error calculating cost:", e);
    return 0;
  }
}

function adjustPending(counts, key, delta) {
  const count = (counts[key] || 0) + delta;
  if (count > 0) counts[key] = count;
  else delete counts[key];
}

export function getActiveProviders() {
  const providers = new Set();
  for (const group of pendingGroups.values()) {
    if (group.provider) providers.add(group.provider);
  }
  return [...providers];
}

function finishPendingRequest(modelKey, provider, connectionId, entry, error) {
  const timerKey = `${connectionId}|${modelKey}`;
  const entries = pendingRequestDetails[timerKey];
  const index = entries?.indexOf(entry) ?? -1;
  // Completion, cancellation and error callbacks may all run for one request.
  if (index < 0) return;
  entries.splice(index, 1);
  pendingRequestStarts[timerKey]?.splice(index, 1);
  if (!entries.length) {
    delete pendingRequestDetails[timerKey];
    delete pendingRequestStarts[timerKey];
  }
  adjustPending(pendingRequests.byModel, modelKey, -1);
  if (connectionId) {
    const models = pendingRequests.byAccount[connectionId];
    if (models) {
      adjustPending(models, modelKey, -1);
      if (!Object.keys(models).length) delete pendingRequests.byAccount[connectionId];
    }
  }
  const groupKey = JSON.stringify([connectionId, entry.model, provider]);
  const group = pendingGroups.get(groupKey);
  if (group) {
    group.requests.delete(entry);
    if (!group.requests.size) {
      pendingGroups.delete(groupKey);
      statsEmitter.emit("activity");
    }
  }
  if (error && provider) {
    lastErrorProvider.provider = provider.toLowerCase();
    lastErrorProvider.ts = Date.now();
    clearTimeout(lastErrorProvider.timer);
    lastErrorProvider.timer = setTimeout(() => scheduleStatsEvent("pending"), ERROR_HIGHLIGHT_MS);
    lastErrorProvider.timer.unref?.();
  }
  scheduleStatsEvent("pending");
}

export function trackPendingRequest(model, provider, connectionId, started, error = false, details = {}) {
  const modelKey = provider ? `${model} (${provider})` : model;
  const timerKey = `${connectionId}|${modelKey}`;
  if (!started) {
    // Legacy callers without a completion handle can still finish their first entry.
    finishPendingRequest(modelKey, provider, connectionId, pendingRequestDetails[timerKey]?.[0], error);
    return;
  }
  const entry = { ...details, model, startedAt: Date.now() };
  (pendingRequestDetails[timerKey] ||= []).push(entry);
  (pendingRequestStarts[timerKey] ||= []).push(entry.startedAt);
  adjustPending(pendingRequests.byModel, modelKey, 1);
  if (connectionId) {
    const models = pendingRequests.byAccount[connectionId] ??= {};
    adjustPending(models, modelKey, 1);
  }
  const groupKey = JSON.stringify([connectionId, model, provider]);
  let group = pendingGroups.get(groupKey);
  if (!group) {
    group = { provider, requests: new Set() };
    pendingGroups.set(groupKey, group);
  }
  group.requests.add(entry);
  if (group.requests.size === 1) statsEmitter.emit("activity");
  scheduleStatsEvent("pending");
  // Keep long-running requests visible until their actual lifecycle ends.
  // Capture this entry so out-of-order completion cannot remove another request.
  const finish = (failed = false) => {
    clearTimeout(timer);
    finishPendingRequest(modelKey, provider, connectionId, entry, failed);
  };
  const timer = setTimeout(() => finish(false), PENDING_IDLE_TIMEOUT_MS);
  timer.unref?.();
  finish.finish = finish;
  finish.touch = () => { if (group.requests.has(entry)) timer.refresh?.(); };
  finish.update = updates => Object.assign(entry, updates);
  return finish;
}

export function updatePendingRequest(model, provider, connectionId, updates = {}) {
  const modelKey = provider ? `${model} (${provider})` : model;
  const timerKey = `${connectionId}|${modelKey}`;
  const current = pendingRequestDetails[timerKey]?.[0];
  if (current) Object.assign(current, updates);
}

export async function getActiveRequests() {
  const activeRequests = [];
  const connectionMap = await getConnectionMapCached();
  let apiKeyMap = {};
  try {
    const { getApiKeys } = await import("./apiKeysRepo.js");
    const keys = await getApiKeys();
    apiKeyMap = Object.fromEntries(keys.map((key) => [key.key, { id: key.id, name: key.name }]));
  } catch {}

  for (const [connectionId, models] of Object.entries(pendingRequests.byAccount)) {
    for (const [modelKey, count] of Object.entries(models)) {
      if (count > 0) {
        const accountName = connectionMap[connectionId] || `Account ${connectionId.slice(0, 8)}...`;
        const match = modelKey.match(/^(.*) \((.*)\)$/);
        activeRequests.push({
          connectionId,
          model: match ? match[1] : modelKey,
          provider: match ? match[2] : "unknown",
          account: accountName,
          count,
          latencyMs: pendingRequestStarts[`${connectionId}|${modelKey}`]?.[0]
            ? Math.max(0, Date.now() - pendingRequestStarts[`${connectionId}|${modelKey}`][0])
            : null,
          requests: (pendingRequestDetails[`${connectionId}|${modelKey}`] || []).map((detail, index) => {
            const { apiKey, deadline, ...safeDetail } = detail;
            return {
            ...safeDetail,
            apiKeyName: safeDetail.apiKeyName || apiKeyMap[apiKey]?.name || (apiKey ? "未命名 API Key" : "未使用 API Key"),
            apiKeyMasked: safeDetail.apiKeyMasked || maskApiKey(apiKey),
            apiKeyId: safeDetail.apiKeyId || apiKeyMap[apiKey]?.id || null,
            timeoutRemainingMs: Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : safeDetail.timeoutRemainingMs,
            // Session tags are intentionally shared; append request identity for stable UI keys.
            id: `${detail.requestTag || "request"}-${detail.startedAt}-${index}`,
            latencyMs: Math.max(0, Date.now() - detail.startedAt),
            };
          }),
        });
      }
    }
  }

  await ensureRingInitialized();
  const recentRequests = buildRecentRequests(
    [...recentRing.items].sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
  );

  const errorProvider = (Date.now() - lastErrorProvider.ts < ERROR_HIGHLIGHT_MS) ? lastErrorProvider.provider : "";
  return {
    activeRequests,
    recentRequests,
    errorProvider,
    // Clone the small mutable pending state so SSE consumers get a snapshot.
    pending: {
      byModel: { ...pendingRequests.byModel },
      byAccount: Object.fromEntries(
        Object.entries(pendingRequests.byAccount).map(([id, models]) => [id, { ...models }])
      ),
    },
  };
}

function buildRecentRequests(rows) {
  const seen = new Set();
  const recent = [];
  for (const row of rows) {
    const { timestamp, model } = row;
    const provider = row.provider || "";
    const tokens = parseJson(row.tokens, {}) || {};
    const promptTokens = tokens.prompt_tokens || tokens.input_tokens || 0;
    const completionTokens = tokens.completion_tokens || tokens.output_tokens || 0;

    // Distinct image requests often have identical or missing token counts.
    if (!IMAGE_GENERATION_ENDPOINT.test(row.endpoint)) {
      if (promptTokens === 0 && completionTokens === 0) continue;
      const minute = timestamp ? timestamp.slice(0, 16) : "";
      const key = `${model}|${provider}|${promptTokens}|${completionTokens}|${minute}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }

    recent.push({
      timestamp, model, provider, clientIp: row.clientIp || "unknown", promptTokens, completionTokens,
      cachedTokens: tokens.cached_tokens || tokens.cache_read_input_tokens || 0,
      status: row.status || "ok",
    });
    if (recent.length === RECENT_REQUEST_LIMIT) break;
  }
  return recent;
}

export async function saveRequestUsage(entry) {
  try {
    const db = await getAdapter();

    if (!entry.timestamp) entry.timestamp = new Date().toISOString();
    entry.cost = await calculateCost(entry.provider, entry.model, entry.tokens);

    const tokens = entry.tokens || {};
    const promptTokens = tokens.prompt_tokens || tokens.input_tokens || 0;
    const completionTokens = tokens.completion_tokens || tokens.output_tokens || 0;

    let inserted = false;
    let rowId = null;
    const meta = {
      latency: entry.latency || null,
      ...(entry.geminiQuotaRecorded && { geminiQuotaRecorded: true }),
      ...(entry.routing && { routing: entry.routing }),
    };

    // All 3 writes (history insert, daily upsert, lifetime counter) in ONE transaction.
    // better-sqlite3 is sync → no JS yield mid-transaction → no race in same process.
    db.transaction(() => {
      // Each image completion is already reported once, even when two finish in the same millisecond.
      const existing = !IMAGE_GENERATION_ENDPOINT.test(entry.endpoint) && db.get(
        `SELECT id, endpoint FROM usageHistory
         WHERE timestamp = ?
           AND COALESCE(provider, '') = COALESCE(?, '')
           AND COALESCE(model, '') = COALESCE(?, '')
           AND COALESCE(connectionId, '') = COALESCE(?, '')
           AND COALESCE(apiKey, '') = COALESCE(?, '')
           AND promptTokens = ?
           AND completionTokens = ?
         ORDER BY id DESC LIMIT 1`,
        [
          entry.timestamp, entry.provider || null, entry.model || null,
          entry.connectionId || null, entry.apiKey || null,
          promptTokens, completionTokens,
        ]
      );

      if (existing) {
        if (!existing.endpoint && entry.endpoint) {
          db.run(`UPDATE usageHistory SET endpoint = ? WHERE id = ?`, [entry.endpoint, existing.id]);
        }
        return;
      }

      const result = db.run(
        `INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, clientIp, promptTokens, completionTokens, cost, status, tokens, meta) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          entry.timestamp, entry.provider || null, entry.model || null,
          entry.connectionId || null, entry.apiKey || null, entry.endpoint || null,
          entry.clientIp || null, promptTokens, completionTokens, entry.cost || 0, entry.status || "ok",
          stringifyJson(tokens), stringifyJson(meta),
        ]
      );

      const dateKey = getLocalDateKey(entry.timestamp);
      const row = db.get(`SELECT data FROM usageDaily WHERE dateKey = ?`, [dateKey]);
      const day = row ? parseJson(row.data, {}) : {
        requests: 0, promptTokens: 0, completionTokens: 0, cost: 0,
        byProvider: {}, byModel: {}, byAccount: {}, byApiKey: {}, byEndpoint: {}, byClientIp: {},
      };
      aggregateEntryToDay(day, entry);
      db.run(`INSERT INTO usageDaily(dateKey, data) VALUES(?, ?) ON CONFLICT(dateKey) DO UPDATE SET data = excluded.data`, [dateKey, stringifyJson(day)]);

      // Atomic counter increment in same transaction
      const cur = db.get(`SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'`);
      const next = (cur ? parseInt(cur.value, 10) : 0) + 1;
      db.run(`INSERT INTO _meta(key, value) VALUES('totalRequestsLifetime', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [String(next)]);
      rowId = result?.lastInsertRowid;
      inserted = true;
    });

    if (inserted) {
      pushToRing(entry);
      scheduleStatsEvent("update", 250);
      if (rowId != null && entry.provider === "codex" && entry.connectionId && (!entry.status || ["ok", "success"].includes(entry.status))) {
        const { sampleCodexQuota } = await import("../../local/sampleCodexQuota.js");
        const codexQuota = await sampleCodexQuota(entry.connectionId);
        if (codexQuota) db.run("UPDATE usageHistory SET meta = ? WHERE id = ?", [stringifyJson({ ...meta, codexQuota }), rowId]);
      }
    }
  } catch (e) {
    console.error("Failed to save usage stats:", e);
  }
}

// Runtime metrics need only recent outcomes. Ordering by the time index avoids a
// full table scan caused by ORDER BY id on a large history with a time filter.
export async function getRecentUsageOutcomes(startDate) {
  const db = await getAdapter();
  return db.all(
    `SELECT timestamp, provider, model, connectionId, status FROM usageHistory WHERE timestamp >= ? ORDER BY timestamp ASC`,
    [new Date(startDate).toISOString()],
  );
}

function buildUsageHistoryWhere(filter) {
  const conds = [];
  const params = [];

  if (filter.provider) { conds.push("provider = ?"); params.push(filter.provider); }
  if (filter.model) { conds.push("model = ?"); params.push(filter.model); }
  if (filter.connectionId) { conds.push("connectionId = ?"); params.push(filter.connectionId); }
  if (filter.apiKey) { conds.push("apiKey = ?"); params.push(filter.apiKey); }
  if (Array.isArray(filter.apiKeyValues)) {
    const values = filter.apiKeyValues.filter((value) => typeof value === "string" && value);
    if (values.length === 0) conds.push("1 = 0");
    else {
      conds.push(`apiKey IN (${values.map(() => "?").join(", ")})`);
      params.push(...values);
    }
  }
  if (filter.clientIp) { conds.push("clientIp = ?"); params.push(filter.clientIp); }
  if (filter.status) { conds.push("status = ?"); params.push(filter.status); }
  if (filter.startDate) { conds.push("timestamp >= ?"); params.push(new Date(filter.startDate).toISOString()); }
  if (filter.endDate) { conds.push("timestamp <= ?"); params.push(new Date(filter.endDate).toISOString()); }

  return { where: conds.length ? `WHERE ${conds.join(" AND ")}` : "", params };
}

function mapUsageHistoryRow(row) {
  const meta = parseJson(row.meta, {});
  return {
    timestamp: row.timestamp, provider: row.provider, model: row.model,
    connectionId: row.connectionId, apiKey: row.apiKey, apiKeyMasked: maskApiKey(row.apiKey), endpoint: row.endpoint, clientIp: row.clientIp,
    cost: row.cost, status: row.status, tokens: parseJson(row.tokens, {}), latency: meta.latency || {},
    ...(meta.routing ? { routing: meta.routing } : {}),
  };
}

export async function getUsageHistory(filter = {}) {
  const db = await getAdapter();
  const { where, params } = buildUsageHistoryWhere(filter);
  const rows = db.all(`SELECT timestamp, provider, model, connectionId, apiKey, endpoint, clientIp, cost, status, tokens, meta FROM usageHistory ${where} ORDER BY id ASC`, params);
  return rows.map(mapUsageHistoryRow);
}

export async function getPlatformEstimateUsage(start, endExclusive) {
  const db = await getAdapter();
  return db.all(`
    WITH ids AS (
      SELECT MIN(id) AS firstId, MAX(id) AS lastId
      FROM usageHistory WHERE timestamp >= ? AND timestamp < ?
    )
    SELECT COALESCE(NULLIF(TRIM(a.name), ''), '') AS name,
           COALESCE(NULLIF(u.provider, ''), 'unknown') AS provider,
           COUNT(*) AS calls, COALESCE(SUM(u.cost), 0) AS estimatedUsd
    FROM ids CROSS JOIN usageHistory u NOT INDEXED
    LEFT JOIN apiKeys a ON a.key = u.apiKey
    WHERE u.id BETWEEN ids.firstId AND ids.lastId
      AND u.timestamp >= ? AND u.timestamp < ?
      AND LOWER(TRIM(COALESCE(u.status, ''))) IN ('', 'ok', 'success', '200')
    GROUP BY 1, 2
  `, [start, endExclusive, start, endExclusive]);
}

export async function* getCodexQuotaUsageBatches(connectionIds, startDate) {
  if (!connectionIds.length) return;
  yield* readCodexQuotaUsageBatches(await getAdapter(), connectionIds, startDate);
}

export async function getUsageLatencyByBucket(start, bucketSize, bucketCount) {
  const db = await getAdapter();
  return db.all(`
    WITH samples AS (
      SELECT model,
        CAST((ROUND((julianday(timestamp) - 2440587.5) * 86400000) - ?) / ? AS INTEGER) AS bucket,
        CASE WHEN json_valid(meta) THEN json_extract(meta, '$.latency.total') END AS total
      FROM usageHistory
      WHERE timestamp >= ? AND timestamp < ? AND model IS NOT NULL AND model <> ''
    )
    SELECT bucket, model,
      SUM(CASE WHEN typeof(total) IN ('integer', 'real') AND total >= 0 THEN total END) AS totalLatency,
      COUNT(CASE WHEN typeof(total) IN ('integer', 'real') AND total >= 0 THEN 1 END) AS requests
    FROM samples
    WHERE bucket >= 0 AND bucket < ?
    GROUP BY bucket, model
  `, [start, bucketSize, new Date(start).toISOString(), new Date(start + bucketSize * bucketCount).toISOString(), bucketCount]);
}

async function getDistinctUsageValues(column) {
  const db = await getAdapter();
  // Each column has an index. Jump to its next value instead of scanning every
  // history row when the details tab first loads on a large database.
  const rows = db.all(`
    WITH RECURSIVE distinctValues(value) AS (
      SELECT MIN(${column}) FROM usageHistory WHERE ${column} IS NOT NULL
      UNION ALL
      SELECT (SELECT MIN(${column}) FROM usageHistory WHERE ${column} > value)
      FROM distinctValues WHERE value IS NOT NULL
    )
    SELECT value FROM distinctValues WHERE value IS NOT NULL
  `);
  return rows.map((row) => row.value).filter(Boolean);
}

export async function getDistinctUsageProviders() {
  return getDistinctUsageValues("provider");
}

export async function getDistinctUsageModels() {
  return getDistinctUsageValues("model");
}

export async function getDistinctUsageClientIps() {
  return getDistinctUsageValues("clientIp");
}

// Usage rows are still useful in the details view when request body logging is disabled.
export async function getUsageRequestDetails(filter = {}) {
  const db = await getAdapter();
  const { where, params } = buildUsageHistoryWhere(filter);
  const page = filter.page || 1;
  const pageSize = filter.pageSize || 20;
  const offset = (page - 1) * pageSize;
  const totalItems = db.get(`SELECT COUNT(*) AS c FROM usageHistory ${where}`, params)?.c || 0;
  const rows = db.all(
    `SELECT id, timestamp, provider, model, connectionId, apiKey, endpoint, clientIp, cost, status, tokens, meta FROM usageHistory ${where} ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  return {
    details: rows.map((row) => ({
      id: `usage-${row.id}`,
      ...mapUsageHistoryRow(row),
      latency: {},
      request: {},
      providerRequest: undefined,
      providerResponse: undefined,
      response: undefined,
    })),
    pagination: {
      page,
      pageSize,
      totalItems,
      totalPages: Math.ceil(totalItems / pageSize),
      hasNext: offset + pageSize < totalItems,
      hasPrev: page > 1,
    },
  };
}

function loadDaysInRange(adapter, maxDays) {
  if (maxDays == null) {
    return adapter.all(`SELECT dateKey, data FROM usageDaily ORDER BY dateKey ASC`);
  }
  const today = new Date();
  const cutoff = new Date(today.getFullYear(), today.getMonth(), today.getDate() - maxDays + 1);
  const cutoffKey = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, "0")}-${String(cutoff.getDate()).padStart(2, "0")}`;
  return adapter.all(`SELECT dateKey, data FROM usageDaily WHERE dateKey >= ? ORDER BY dateKey ASC`, [cutoffKey]);
}

// Match the dashboard's local calendar days, except for the rolling 24h window.
function usageStart(period) {
  if (period === "all") return "";
  if (period === "24h") return new Date(Date.now() - PERIOD_MS["24h"]).toISOString();
  const days = { today: 1, "7d": 7, "30d": 30, "60d": 60 }[period];
  if (!days) return "";
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - days + 1);
  return start.toISOString();
}

export async function getKeyUsage(period = "7d", keyId = null) {
  const db = await getAdapter();
  // Keep the time predicate in the join so inactive keys still have a row.
  return db.all(
    `SELECT k.id AS keyId, k.name AS keyName, COUNT(h.id) AS requests,
            COALESCE(SUM(h.promptTokens), 0) AS promptTokens,
            COALESCE(SUM(h.completionTokens), 0) AS completionTokens,
            COALESCE(SUM(h.cost), 0) AS cost, MAX(h.timestamp) AS lastUsed
     FROM apiKeys k
     LEFT JOIN usageHistory h ON h.apiKey = k.key AND h.timestamp >= ?
     ${keyId !== null ? "WHERE k.id = ?" : ""}
     GROUP BY k.id, k.name ORDER BY k.createdAt, k.id`,
    keyId !== null ? [usageStart(period), keyId] : [usageStart(period)]
  );
}

export async function getUsageStats(period = "all", filter = {}) {
  const db = await getAdapter();
  const opts = typeof filter === "string" ? { keyId: filter } : (filter || {});
  const keyId = typeof opts.keyId === "string" ? opts.keyId : null;
  const apiKeyFilter = typeof opts.apiKey === "string" ? opts.apiKey.trim() : "";

  const [{ getProviderConnections }, { getApiKeys }, { getProviderNodes }] = await Promise.all([
    import("./connectionsRepo.js"),
    import("./apiKeysRepo.js"),
    import("./nodesRepo.js"),
  ]);

  let allConnections = [];
  try { allConnections = await getProviderConnections(); } catch {}
  const connectionMap = {};
  for (const c of allConnections) connectionMap[c.id] = c.name || c.email || c.id;

  const providerNodeNameMap = {};
  try {
    const nodes = await getProviderNodes();
    for (const n of nodes) if (n.id && n.name) providerNodeNameMap[n.id] = n.name;
  } catch {}

  let allApiKeys = [];
  try { allApiKeys = await getApiKeys(); } catch (error) {
    if (keyId !== null) throw error;
  }
  const apiKeyMap = {};
  for (const k of allApiKeys) {
    if (k.key) apiKeyMap[k.key.trim()] = { name: k.name, id: k.id, createdAt: k.createdAt };
  }
  const clientIpAliasMap = await getClientIpAliasMapCached();

  const selected = keyId === null ? null : allApiKeys.find((k) => k.id === keyId);
  if (keyId !== null && !selected?.key) return null;
  const effectiveApiKey = apiKeyFilter || selected?.key || "";
  const keyParams = effectiveApiKey ? [effectiveApiKey] : [];
  // Live pending/error state is global and cannot be attributed to one key.
  const pending = selected ? { byAccount: {}, byModel: {} } : pendingRequests;

  // recentRequests from live history (last 100 entries enough for 20 deduped)
  const recentRows = db.all(`SELECT timestamp, provider, model, endpoint, ${selected ? "" : "clientIp, "}tokens, status FROM usageHistory
    ${effectiveApiKey ? "WHERE apiKey = ?" : ""} ORDER BY id DESC LIMIT 100`, keyParams);
  const recentRequests = buildRecentRequests(recentRows);

  const stats = {
    totalRequests: 0,
    totalPromptTokens: 0, totalCompletionTokens: 0, totalCachedTokens: 0, totalCost: 0,
    byProvider: {}, byModel: {}, byAccount: {}, byApiKey: {}, byEndpoint: {}, byClientIp: {},
    last10Minutes: [],
    pending,
    activeRequests: [],
    recentRequests,
    errorProvider: !selected && (Date.now() - lastErrorProvider.ts < ERROR_HIGHLIGHT_MS) ? lastErrorProvider.provider : "",
  };

  // Active requests
  for (const [connectionId, models] of Object.entries(pending.byAccount)) {
    for (const [modelKey, count] of Object.entries(models)) {
      if (count > 0) {
        const accountName = connectionMap[connectionId] || `Account ${connectionId.slice(0, 8)}...`;
        const match = modelKey.match(/^(.*) \((.*)\)$/);
        stats.activeRequests.push({
          model: match ? match[1] : modelKey,
          provider: match ? match[2] : "unknown",
          account: accountName, count,
        });
      }
    }
  }

  // last10Minutes — query 10min window
  const now = new Date();
  const currentMinuteStart = new Date(Math.floor(now.getTime() / 60000) * 60000);
  const tenMinutesAgo = new Date(currentMinuteStart.getTime() - 9 * 60 * 1000);
  const bucketMap = {};
  for (let i = 0; i < 10; i++) {
    const ts = currentMinuteStart.getTime() - (9 - i) * 60 * 1000;
    bucketMap[ts] = { requests: 0, promptTokens: 0, completionTokens: 0, cost: 0 };
    stats.last10Minutes.push(bucketMap[ts]);
  }
  const recent10 = db.all(
    `SELECT timestamp, promptTokens, completionTokens, cost FROM usageHistory WHERE timestamp >= ? AND timestamp <= ? ${effectiveApiKey ? "AND apiKey = ?" : ""}`,
    [tenMinutesAgo.toISOString(), now.toISOString(), ...keyParams]
  );
  for (const r of recent10) {
    const tt = new Date(r.timestamp).getTime();
    const minuteStart = Math.floor(tt / 60000) * 60000;
    if (bucketMap[minuteStart]) {
      bucketMap[minuteStart].requests++;
      bucketMap[minuteStart].promptTokens += r.promptTokens || 0;
      bucketMap[minuteStart].completionTokens += r.completionTokens || 0;
      bucketMap[minuteStart].cost += r.cost || 0;
    }
  }

  // Compute usage ranges from history so table totals stay aligned with request details.
  const useDailySummary = false;

  if (useDailySummary) {
    const periodDays = { "7d": 7, "30d": 30, "60d": 60 };
    const maxDays = periodDays[period] || null;
    const dayRows = loadDaysInRange(db, maxDays);

    for (const dr of dayRows) {
      const dateKey = dr.dateKey;
      const day = parseJson(dr.data, {});
      stats.totalPromptTokens += day.promptTokens || 0;
      stats.totalCompletionTokens += day.completionTokens || 0;
      stats.totalCachedTokens += day.cachedTokens || 0;
      stats.totalCost += day.cost || 0;

      for (const [prov, p] of Object.entries(day.byProvider || {})) {
        if (!stats.byProvider[prov]) stats.byProvider[prov] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 };
        stats.byProvider[prov].requests += p.requests || 0;
        stats.byProvider[prov].promptTokens += p.promptTokens || 0;
        stats.byProvider[prov].completionTokens += p.completionTokens || 0;
        stats.byProvider[prov].cachedTokens += p.cachedTokens || 0;
        stats.byProvider[prov].cost += p.cost || 0;
      }

      for (const [mk, m] of Object.entries(day.byModel || {})) {
        const rawModel = m.rawModel || mk.split("|")[0];
        const provider = m.provider || mk.split("|")[1] || "";
        const statsKey = provider ? `${rawModel} (${provider})` : rawModel;
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        if (!stats.byModel[statsKey]) {
          stats.byModel[statsKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, lastUsed: dateKey };
        }
        stats.byModel[statsKey].requests += m.requests || 0;
        stats.byModel[statsKey].promptTokens += m.promptTokens || 0;
        stats.byModel[statsKey].completionTokens += m.completionTokens || 0;
        stats.byModel[statsKey].cachedTokens += m.cachedTokens || 0;
        stats.byModel[statsKey].cost += m.cost || 0;
        if (dateKey > (stats.byModel[statsKey].lastUsed || "")) stats.byModel[statsKey].lastUsed = dateKey;
      }

      for (const [connId, a] of Object.entries(day.byAccount || {})) {
        const accountName = connectionMap[connId] || `Account ${connId.slice(0, 8)}...`;
        const rawModel = a.rawModel || "";
        const provider = a.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        const accountKey = `${rawModel} (${provider} - ${accountName})`;
        if (!stats.byAccount[accountKey]) {
          stats.byAccount[accountKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, connectionId: connId, accountName, lastUsed: dateKey };
        }
        stats.byAccount[accountKey].requests += a.requests || 0;
        stats.byAccount[accountKey].promptTokens += a.promptTokens || 0;
        stats.byAccount[accountKey].completionTokens += a.completionTokens || 0;
        stats.byAccount[accountKey].cachedTokens += a.cachedTokens || 0;
        stats.byAccount[accountKey].cost += a.cost || 0;
        if (dateKey > (stats.byAccount[accountKey].lastUsed || "")) stats.byAccount[accountKey].lastUsed = dateKey;
      }

      for (const ak of Object.values(day.byApiKey || {})) {
        const rawModel = ak.rawModel || "";
        const provider = ak.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        const apiKeyVal = ak.apiKey ? ak.apiKey.trim() : null;
        const keyInfo = apiKeyVal ? apiKeyMap[apiKeyVal] : null;
        const apiKeyMasked = maskApiKey(apiKeyVal);
        const keyName = keyInfo?.name || (apiKeyVal ? (apiKeyMasked || apiKeyVal.slice(0, 8) + "...") : "Local (No API Key)");
        const apiKeyKey = apiKeyIdentity(apiKeyVal);
        const akKey = `${apiKeyKey}|${rawModel}|${provider || "unknown"}`;
        if (!stats.byApiKey[akKey]) {
          stats.byApiKey[akKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, apiKeyMasked, keyName, apiKeyKey, lastUsed: dateKey };
        }
        stats.byApiKey[akKey].requests += ak.requests || 0;
        stats.byApiKey[akKey].promptTokens += ak.promptTokens || 0;
        stats.byApiKey[akKey].completionTokens += ak.completionTokens || 0;
        stats.byApiKey[akKey].cachedTokens += ak.cachedTokens || 0;
        stats.byApiKey[akKey].cost += ak.cost || 0;
        if (dateKey > (stats.byApiKey[akKey].lastUsed || "")) stats.byApiKey[akKey].lastUsed = dateKey;
      }

      for (const [ipKey, ip] of Object.entries(day.byClientIp || {})) {
        const rawModel = ip.rawModel || "";
        const provider = ip.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        const clientIp = ip.clientIp || ipKey.split("|")[0] || "unknown";
        const apiKeyVal = ip.apiKey;
        const keyInfo = apiKeyVal ? apiKeyMap[apiKeyVal] : null;
        const keyName = keyInfo?.name || (apiKeyVal ? apiKeyVal.slice(0, 8) + "..." : "Local (No API Key)");
        const apiKeyKey = apiKeyVal || "local-no-key";
        if (!stats.byClientIp[ipKey]) {
          stats.byClientIp[ipKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cost: 0, clientIp, rawModel, provider: providerDisplayName, apiKey: apiKeyVal, keyName, apiKeyKey, lastUsed: dateKey };
        }
        stats.byClientIp[ipKey].requests += ip.requests || 0;
        stats.byClientIp[ipKey].promptTokens += ip.promptTokens || 0;
        stats.byClientIp[ipKey].completionTokens += ip.completionTokens || 0;
        stats.byClientIp[ipKey].cost += ip.cost || 0;
        if (dateKey > (stats.byClientIp[ipKey].lastUsed || "")) stats.byClientIp[ipKey].lastUsed = dateKey;
      }

      for (const [epKey, ep] of Object.entries(day.byEndpoint || {})) {
        const endpoint = ep.endpoint || epKey.split("|")[0] || "Unknown";
        const rawModel = ep.rawModel || "";
        const provider = ep.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        if (!stats.byEndpoint[epKey]) {
          stats.byEndpoint[epKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, endpoint, rawModel, provider: providerDisplayName, lastUsed: dateKey };
        }
        stats.byEndpoint[epKey].requests += ep.requests || 0;
        stats.byEndpoint[epKey].promptTokens += ep.promptTokens || 0;
        stats.byEndpoint[epKey].completionTokens += ep.completionTokens || 0;
        stats.byEndpoint[epKey].cachedTokens += ep.cachedTokens || 0;
        stats.byEndpoint[epKey].cost += ep.cost || 0;
        if (dateKey > (stats.byEndpoint[epKey].lastUsed || "")) stats.byEndpoint[epKey].lastUsed = dateKey;
      }
    }

    // Overlay precise lastUsed timestamps from history.
    // ponytail: overlay scans only a recent window; entries older than that keep
    // day-level lastUsed from usageDaily. Upgrade to a materialized per-key
    // MAX(timestamp) table if exact old timestamps ever matter.
    const OVERLAY_WINDOW_MS = 2 * 86400000;
    const overlayCutoff = Math.max(
      maxDays ? Date.now() - maxDays * 86400000 : 0,
      Date.now() - OVERLAY_WINDOW_MS
    );
    const histRows = db.all(
      `SELECT timestamp, provider, model, connectionId, apiKey, endpoint, clientIp FROM usageHistory WHERE timestamp >= ?`,
      [new Date(overlayCutoff).toISOString()]
    );
    for (const e of histRows) {
      const ts = e.timestamp;
      const modelKey = e.provider ? `${e.model} (${e.provider})` : e.model;
      if (stats.byModel[modelKey] && new Date(ts) > new Date(stats.byModel[modelKey].lastUsed)) stats.byModel[modelKey].lastUsed = ts;

      if (e.connectionId) {
        const accountName = connectionMap[e.connectionId] || `Account ${e.connectionId.slice(0, 8)}...`;
        const accountKey = `${e.model} (${e.provider} - ${accountName})`;
        if (stats.byAccount[accountKey] && new Date(ts) > new Date(stats.byAccount[accountKey].lastUsed)) stats.byAccount[accountKey].lastUsed = ts;
      }

      const apiKeyKey = (e.apiKey && typeof e.apiKey === "string")
        ? `${apiKeyIdentity(e.apiKey)}|${e.model}|${e.provider || "unknown"}`
        : `local-no-key|${e.model}|${e.provider || "unknown"}`;
      if (stats.byApiKey[apiKeyKey] && new Date(ts) > new Date(stats.byApiKey[apiKeyKey].lastUsed)) stats.byApiKey[apiKeyKey].lastUsed = ts;

      const clientIp = e.clientIp || "unknown";
      const ipKey = `${clientIp}|${e.apiKey || "local-no-key"}|${e.model}|${e.provider || "unknown"}`;
      if (stats.byClientIp[ipKey] && new Date(ts) > new Date(stats.byClientIp[ipKey].lastUsed)) stats.byClientIp[ipKey].lastUsed = ts;

      const endpoint = e.endpoint || "Unknown";
      const endpointKey = `${endpoint}|${e.model}|${e.provider || "unknown"}`;
      if (stats.byEndpoint[endpointKey] && new Date(ts) > new Date(stats.byEndpoint[endpointKey].lastUsed)) stats.byEndpoint[endpointKey].lastUsed = ts;
    }
  } else {
    // Daily totals do not preserve the connection, endpoint, or clientIp per key.
    const cutoff = usageStart(period);
    const conds = [];
    const params = [];
    if (cutoff) { conds.push("timestamp >= ?"); params.push(cutoff); }
    if (effectiveApiKey) { conds.push("apiKey = ?"); params.push(effectiveApiKey); }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const filtered = db.all(
      `SELECT timestamp, provider, model, connectionId, apiKey, endpoint, ${selected ? "" : "clientIp, "}promptTokens, completionTokens, cost, tokens FROM usageHistory ${where}`,
      params
    );

    for (const r of filtered) {
      const tokens = parseJson(r.tokens, {}) || {};
      const promptTokens = tokens.prompt_tokens || tokens.input_tokens || r.promptTokens || 0;
      const completionTokens = tokens.completion_tokens || tokens.output_tokens || r.completionTokens || 0;
      const cachedTokens = tokens.cached_tokens || tokens.cache_read_input_tokens || 0;
      const entryCost = r.cost || 0;
      const providerDisplayName = providerNodeNameMap[r.provider] || r.provider;

      stats.totalPromptTokens += promptTokens;
      stats.totalCompletionTokens += completionTokens;
      stats.totalCachedTokens += cachedTokens;
      stats.totalCost += entryCost;

      if (!stats.byProvider[r.provider]) stats.byProvider[r.provider] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 };
      stats.byProvider[r.provider].requests++;
      stats.byProvider[r.provider].promptTokens += promptTokens;
      stats.byProvider[r.provider].completionTokens += completionTokens;
      stats.byProvider[r.provider].cachedTokens += cachedTokens;
      stats.byProvider[r.provider].cost += entryCost;

      const modelKey = r.provider ? `${r.model} (${r.provider})` : r.model;
      if (!stats.byModel[modelKey]) {
        stats.byModel[modelKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, lastUsed: r.timestamp };
      }
      stats.byModel[modelKey].requests++;
      stats.byModel[modelKey].promptTokens += promptTokens;
      stats.byModel[modelKey].completionTokens += completionTokens;
      stats.byModel[modelKey].cachedTokens += cachedTokens;
      stats.byModel[modelKey].cost += entryCost;
      if (new Date(r.timestamp) > new Date(stats.byModel[modelKey].lastUsed)) stats.byModel[modelKey].lastUsed = r.timestamp;

      if (r.connectionId) {
        const accountName = connectionMap[r.connectionId] || `Account ${r.connectionId.slice(0, 8)}...`;
        const accountKey = `${r.model} (${r.provider} - ${accountName})`;
        if (!stats.byAccount[accountKey]) {
          stats.byAccount[accountKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, connectionId: r.connectionId, accountName, lastUsed: r.timestamp };
        }
        stats.byAccount[accountKey].requests++;
        stats.byAccount[accountKey].promptTokens += promptTokens;
        stats.byAccount[accountKey].completionTokens += completionTokens;
        stats.byAccount[accountKey].cachedTokens += cachedTokens;
        stats.byAccount[accountKey].cost += entryCost;
        if (new Date(r.timestamp) > new Date(stats.byAccount[accountKey].lastUsed)) stats.byAccount[accountKey].lastUsed = r.timestamp;
      }

      if (r.apiKey && typeof r.apiKey === "string") {
        const apiKeyVal = r.apiKey.trim();
        const keyInfo = apiKeyMap[apiKeyVal];
        const apiKeyMasked = maskApiKey(apiKeyVal);
        const keyName = keyInfo?.name || apiKeyMasked || r.apiKey.slice(0, 8) + "...";
        // Filtered reports by keyId use the public ID. Preserve hashed identity otherwise.
        const apiKeyKey = selected?.id ?? apiKeyIdentity(apiKeyVal);
        const akKey = `${apiKeyKey}|${r.model}|${r.provider || "unknown"}`;
        if (!stats.byApiKey[akKey]) {
          stats.byApiKey[akKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, apiKeyMasked, keyName, apiKeyKey, lastUsed: r.timestamp };
        }
        const ake = stats.byApiKey[akKey];
        ake.requests++; ake.promptTokens += promptTokens; ake.completionTokens += completionTokens; ake.cachedTokens += cachedTokens; ake.cost += entryCost;
        if (new Date(r.timestamp) > new Date(ake.lastUsed)) ake.lastUsed = r.timestamp;
      } else {
        const akKey = `local-no-key|${r.model}|${r.provider || "unknown"}`;
        if (!stats.byApiKey[akKey]) {
          stats.byApiKey[akKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, apiKeyMasked: null, keyName: "Local (No API Key)", apiKeyKey: "local-no-key", lastUsed: r.timestamp };
        }
        const ake = stats.byApiKey[akKey];
        ake.requests++; ake.promptTokens += promptTokens; ake.completionTokens += completionTokens; ake.cachedTokens += cachedTokens; ake.cost += entryCost;
        if (new Date(r.timestamp) > new Date(ake.lastUsed)) ake.lastUsed = r.timestamp;
      }

      const clientIp = r.clientIp || "unknown";
      const ipApiKeyVal = r.apiKey && typeof r.apiKey === "string" ? r.apiKey : null;
      const ipApiKeyKey = selected?.id ?? (ipApiKeyVal || "local-no-key");
      const ipKey = `${clientIp}|${ipApiKeyKey}|${r.model}|${r.provider || "unknown"}`;
      const ipKeyInfo = ipApiKeyVal ? apiKeyMap[ipApiKeyVal] : null;
      const ipKeyName = ipKeyInfo?.name || (ipApiKeyVal ? (selected ? maskApiKey(ipApiKeyVal) : ipApiKeyVal.slice(0, 8) + "...") : "Local (No API Key)");
      if (!stats.byClientIp[ipKey]) {
        stats.byClientIp[ipKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cost: 0, clientIp, rawModel: r.model, provider: providerDisplayName, apiKey: selected ? null : ipApiKeyVal, keyName: ipKeyName, apiKeyKey: ipApiKeyKey, lastUsed: r.timestamp };
      }
      const ipe = stats.byClientIp[ipKey];
      ipe.requests++; ipe.promptTokens += promptTokens; ipe.completionTokens += completionTokens; ipe.cost += entryCost;
      if (new Date(r.timestamp) > new Date(ipe.lastUsed)) ipe.lastUsed = r.timestamp;

      const endpoint = r.endpoint || "Unknown";
      const epKey = `${endpoint}|${r.model}|${r.provider || "unknown"}`;
      if (!stats.byEndpoint[epKey]) {
        stats.byEndpoint[epKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, endpoint, rawModel: r.model, provider: providerDisplayName, lastUsed: r.timestamp };
      }
      const epe = stats.byEndpoint[epKey];
      epe.requests++; epe.promptTokens += promptTokens; epe.completionTokens += completionTokens; epe.cachedTokens += cachedTokens; epe.cost += entryCost;
      if (new Date(r.timestamp) > new Date(epe.lastUsed)) epe.lastUsed = r.timestamp;
    }
  }

  applyClientIpAliases(stats, clientIpAliasMap);
  stats.totalRequests = Object.values(stats.byProvider).reduce((sum, p) => sum + (p.requests || 0), 0);
  return stats;
}

export async function getChartData(period = "7d") {
  const db = await getAdapter();
  const now = Date.now();

  if (period === "today") {
    const bucketCount = 24;
    const bucketMs = 3600000;
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const startTime = startOfDay.getTime();
    const endTime = startTime + bucketCount * bucketMs;
    const labelFn = (ts) => new Date(ts).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
    const buckets = Array.from({ length: bucketCount }, (_, i) => ({ label: labelFn(startTime + i * bucketMs), tokens: 0, cost: 0, requests: 0 }));

    const rows = db.all(
      `SELECT timestamp, promptTokens, completionTokens, cost FROM usageHistory WHERE timestamp >= ?`,
      [new Date(startTime).toISOString()]
    );
    for (const r of rows) {
      const t = new Date(r.timestamp).getTime();
      if (t < startTime || t >= endTime) continue;
      const idx = Math.floor((t - startTime) / bucketMs);
      if (idx >= 0 && idx < bucketCount) {
        buckets[idx].tokens += (r.promptTokens || 0) + (r.completionTokens || 0);
        buckets[idx].cost += r.cost || 0;
        buckets[idx].requests += 1;
      }
    }
    return buckets;
  }

  if (period === "24h") {
    const bucketCount = 24;
    const bucketMs = 3600000;
    const labelFn = (ts) => new Date(ts).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
    const startTime = now - bucketCount * bucketMs;
    const buckets = Array.from({ length: bucketCount }, (_, i) => ({ label: labelFn(startTime + i * bucketMs), tokens: 0, cost: 0, requests: 0 }));

    const rows = db.all(
      `SELECT timestamp, promptTokens, completionTokens, cost FROM usageHistory WHERE timestamp >= ?`,
      [new Date(startTime).toISOString()]
    );
    for (const r of rows) {
      const t = new Date(r.timestamp).getTime();
      if (t < startTime || t > now) continue;
      const idx = Math.min(Math.floor((t - startTime) / bucketMs), bucketCount - 1);
      buckets[idx].tokens += (r.promptTokens || 0) + (r.completionTokens || 0);
      buckets[idx].cost += r.cost || 0;
      buckets[idx].requests += 1;
    }
    return buckets;
  }

  const labelFn = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });

  if (period === "all") {
    const dayRows = loadDaysInRange(db, null);
    if (!dayRows.length) return [];
    const dayMap = {};
    for (const r of dayRows) dayMap[r.dateKey] = parseJson(r.data, {});

    const earliest = new Date(dayRows[0].dateKey + "T00:00:00");
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const diffDays = Math.max(1, Math.round((today - earliest) / 86400000) + 1);

    return Array.from({ length: diffDays }, (_, i) => {
      const d = new Date(earliest);
      d.setDate(d.getDate() + i);
      const dateKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const dayData = dayMap[dateKey];
      return {
        label: labelFn(d),
        tokens: dayData ? (dayData.promptTokens || 0) + (dayData.completionTokens || 0) : 0,
        cost: dayData ? (dayData.cost || 0) : 0,
        requests: dayData ? (dayData.requests || 0) : 0,
      };
    });
  }

  const bucketCount = period === "7d" ? 7 : period === "30d" ? 30 : 60;
  const today = new Date();

  // Build map of dateKey → day data
  const dayRows = loadDaysInRange(db, bucketCount);
  const dayMap = {};
  for (const r of dayRows) dayMap[r.dateKey] = parseJson(r.data, {});

  return Array.from({ length: bucketCount }, (_, i) => {
    const d = new Date(today);
    d.setDate(d.getDate() - (bucketCount - 1 - i));
    const dateKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const dayData = dayMap[dateKey];
    return {
      label: labelFn(d),
      tokens: dayData ? (dayData.promptTokens || 0) + (dayData.completionTokens || 0) : 0,
      cost: dayData ? (dayData.cost || 0) : 0,
      requests: dayData ? (dayData.requests || 0) : 0,
    };
  });
}

function formatLogDate(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getDate())}-${pad(date.getMonth() + 1)}-${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// Keep transient failures visible to the runtime monitor even when no usage row is saved.
export async function appendRequestLog(entry = {}) {
  const status = String(entry.status || "");
  if (!/^(FAILED\s+)?(?:4\d\d|5\d\d)/i.test(status)) return;
  const error = {
    ...getRequestLogContext(entry),
    timestamp: Date.now(), status,
    requestId: entry.requestId || null,
    retryCount: entry.retryCount || 0,
    model: entry.model || null,
    provider: entry.provider || null,
    connectionId: entry.connectionId || null,
    source: entry.source || "upstream",
    endpoint: entry.endpoint || null,
    message: String(entry.message || "").slice(0, 8000),
  };
  runtimeRequestErrors.push(error);
  const cutoff = Date.now() - 5 * 60 * 1000;
  while (runtimeRequestErrors.length && runtimeRequestErrors[0].timestamp < cutoff) runtimeRequestErrors.shift();
  await saveRequestError(error);
}

export function getRuntimeRequestErrors() {
  const cutoff = Date.now() - 5 * 60 * 1000;
  while (runtimeRequestErrors.length && runtimeRequestErrors[0].timestamp < cutoff) runtimeRequestErrors.shift();
  return runtimeRequestErrors.slice();
}

export async function getRecentLogs(limit = 200) {
  try {
    const db = await getAdapter();
    const rows = db.all(
      `SELECT timestamp, provider, model, connectionId, promptTokens, completionTokens, status, tokens, meta FROM usageHistory ORDER BY id DESC LIMIT ?`,
      [limit],
    );
    if (!rows.length) return [];

    const connMap = {};
    try {
      const { getProviderConnections } = await import("./connectionsRepo.js");
      const connections = await getProviderConnections();
      for (const c of connections) connMap[c.id] = c.name || c.email || "";
    } catch {}

    return rows.map((r) => {
      const ts = formatLogDate(new Date(r.timestamp));
      const p = r.provider?.toUpperCase() || "-";
      const m = r.model || "-";
      const account = connMap[r.connectionId] || (r.connectionId ? r.connectionId.slice(0, 8) : "-");
      const tk = r.tokens ? parseJson(r.tokens, {}) : {};
      const sent = r.promptTokens ?? tk.prompt_tokens ?? "-";
      const received = r.completionTokens ?? tk.completion_tokens ?? "-";
      const windows = r.provider === "codex" ? parseJson(r.meta)?.codexQuota?.windows : null;
      const quota = windows && [["session", "5h"], ["weekly", "7d"]].flatMap(([key, label]) => {
        const window = windows[key];
        return !window?.sharedWith && Number.isFinite(window?.remainingPercent)
          ? [`${label} ${window.remainingPercent.toFixed(1)}%`]
          : [];
      }).join(" · ");
      return `${ts} | ${m} | ${p} | ${account} | ${sent} | ${received} | ${r.status || "-"}${quota ? ` | ${quota}` : ""}`;
    });
  } catch (e) {
    console.error("[usageRepo] getRecentLogs failed:", e.message);
    return [];
  }
}
