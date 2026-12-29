// Public API barrel — all DB functions
import { getAdapter } from "./driver.js";
import { stringifyJson, parseJson } from "./helpers/jsonCol.js";
import { serializeAllowedIps } from "../apiKeys/accessPolicy.js";
import { keyAccessFromColumns, keyAccessToColumns, validateKeyAccessInput } from "@/shared/utils/keyAccess.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";

function serializeImportedAllowedIps(value) {
  return serializeAllowedIps(value);
}

// Settings
export {
  getSettings, updateSettings, isCloudEnabled, getCloudUrl, exportSettings,
} from "./repos/settingsRepo.js";

// Provider connections
export {
  getProviderConnections, getProviderConnectionById,
  createProviderConnection, updateProviderConnection,
  deleteProviderConnection, deleteProviderConnectionsByProvider,
  reorderProviderConnections, cleanupProviderConnections,
} from "./repos/connectionsRepo.js";

// Provider nodes
export {
  getProviderNodes, getProviderNodeById,
  createProviderNode, updateProviderNode, deleteProviderNode,
} from "./repos/nodesRepo.js";

// Proxy pools
export {
  getProxyPools, getProxyPoolById,
  createProxyPool, updateProxyPool, deleteProxyPool,
} from "./repos/proxyPoolsRepo.js";

// API keys
export {
  getApiKeys, getApiKeyById, getApiKeyByValue, getApiKeyByKey, getApiKeyByName, claimApiKeyByName, createApiKey, updateApiKey,
  deleteApiKey, validateApiKey, getApiKeyPeriodUsage,
} from "./repos/apiKeysRepo.js";

export { findInvalidAllowedIps, parseAllowedIps } from "../apiKeys/accessPolicy.js";

// Combos
export {
  getCombos, getComboById, getComboByName,
  createCombo, updateCombo, deleteCombo,
} from "./repos/combosRepo.js";

// Aliases (model + custom + mitm)
export {
  getModelAliases, setModelAlias, deleteModelAlias,
  getCustomModels, addCustomModel, deleteCustomModel,
  getMitmAlias, setMitmAliasAll,
} from "./repos/aliasRepo.js";

// Pricing
export {
  getPricing, getPricingForModel, updatePricing, resetPricing, resetAllPricing,
} from "./repos/pricingRepo.js";

// Disabled models
export {
  getDisabledModels, getDisabledByProvider, disableModels, enableModels,
} from "./repos/disabledModelsRepo.js";

// Usage
export {
  statsEmitter, trackPendingRequest, updatePendingRequest, getActiveRequests, getActiveProviders,
  saveRequestUsage, getUsageHistory, getUsageLatencyByBucket, getUsageStats, getKeyUsage, getChartData,
  getDistinctUsageProviders, getDistinctUsageModels, getDistinctUsageClientIps,
  getUsageRequestDetails,
  appendRequestLog, getRuntimeRequestErrors, getRecentLogs,
} from "./repos/usageRepo.js";

// Client IP aliases
export {
  getClientIpAliases, getClientIpAliasMap,
  setClientIpAlias, deleteClientIpAlias,
} from "./repos/clientIpAliasesRepo.js";

// Request details
export {
  saveRequestDetail, getRequestDetails, getRequestDetailById, getDistinctProviders, getDistinctModels, getDistinctClientIps,
} from "./repos/requestDetailsRepo.js";

// Audit log maintenance
export {
  clearAuditLogs,
} from "./repos/auditLogsRepo.js";

// Export/import full DB
export async function exportDb() {
  const db = await getAdapter();
  const { getCombos } = await import("./repos/combosRepo.js");
  const { exportSettings } = await import("./repos/settingsRepo.js");

  const out = {
    settings: await exportSettings(),
    providerConnections: db.all(`SELECT * FROM providerConnections`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, provider: r.provider, authType: r.authType, name: r.name, email: r.email, priority: r.priority, isActive: r.isActive === 1, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    providerNodes: db.all(`SELECT * FROM providerNodes`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, type: r.type, name: r.name, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    proxyPools: db.all(`SELECT * FROM proxyPools`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, isActive: r.isActive === 1, testStatus: r.testStatus, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    apiKeys: db.all(`SELECT * FROM apiKeys`).map((r) => ({ id: r.id, key: r.key, name: r.name, note: r.note || null, limit: r.limitType && r.limitValue > 0 ? { type: r.limitType, value: r.limitValue, reset: r.limitReset || "never" } : null, expiresAt: r.expiresAt || null, machineId: r.machineId, isActive: r.isActive === 1, createdAt: r.createdAt, claimedAt: r.claimedAt || null, allowedIps: r.allowedIps || null, maxConcurrentRequests: Number(db.get(`SELECT value FROM kv WHERE scope = 'apiKeyConcurrency' AND key = ?`, [r.id])?.value || 0), access: keyAccessFromColumns(r.accessRestricted, r.accessAllow) })),
    combos: await getCombos(),
    clientIpAliases: db.all(`SELECT ip, alias, createdAt, updatedAt FROM clientIpAliases`),
    modelAliases: {},
    customModels: [],
    mitmAlias: {},
    pricing: {},
  };

  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'modelAliases'`)) out.modelAliases[r.key] = parseJson(r.value);
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'customModels'`)) out.customModels.push(parseJson(r.value));
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'mitmAlias'`)) out.mitmAlias[r.key] = parseJson(r.value);
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'pricing'`)) out.pricing[r.key] = parseJson(r.value);

  return out;
}

export async function importDb(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Invalid database payload");
  }
  const db = await getAdapter();

  db.transaction(() => {
    // Wipe all tables (keep _meta)
    db.run(`DELETE FROM settings`);
    db.run(`DELETE FROM providerConnections`);
    db.run(`DELETE FROM providerNodes`);
    db.run(`DELETE FROM proxyPools`);
    db.run(`DELETE FROM apiKeys`);
    db.run(`DELETE FROM combos`);
    db.run(`DELETE FROM clientIpAliases`);
    db.run(`DELETE FROM kv WHERE scope IN ('modelAliases', 'customModels', 'mitmAlias', 'pricing', 'comboAccountOverrides', 'comboEnabled', 'comboAllowedApiKeys', 'providerModels')`);

    // Settings
    if (payload.settings) {
      db.run(`INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`, [stringifyJson(payload.settings)]);
    }

    for (const c of payload.providerConnections || []) {
      const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ...rest } = c;
      db.run(
        `INSERT OR REPLACE INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, provider, authType || "oauth", name || null, email || null, priority || null, isActive === false ? 0 : 1, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const n of payload.providerNodes || []) {
      const { id, type, name, createdAt, updatedAt, ...rest } = n;
      db.run(
        `INSERT OR REPLACE INTO providerNodes(id, type, name, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [id, type || null, name || null, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const p of payload.proxyPools || []) {
      const { id, isActive, testStatus, createdAt, updatedAt, ...rest } = p;
      db.run(
        `INSERT OR REPLACE INTO proxyPools(id, isActive, testStatus, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [id, isActive === false ? 0 : 1, testStatus || "unknown", stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const k of payload.apiKeys || []) {
      // Per-key access: a backup without `access` (older version) restores
      // unrestricted, exactly as before; a malformed `access` is refused.
      let access = KEY_ACCESS_UNRESTRICTED;
      if (k.access !== undefined) {
        const checked = validateKeyAccessInput(k.access);
        if (!checked.ok) throw new Error(`apiKeys ${k.id}: ${checked.error}`);
        access = checked.value;
      }
      const cols = keyAccessToColumns(access);
      db.run(
        `INSERT OR REPLACE INTO apiKeys(id, key, name, machineId, isActive, createdAt, claimedAt, allowedIps, accessRestricted, accessAllow, note, limitType, limitValue, limitReset, expiresAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [k.id, k.key, k.name || null, k.machineId || null, k.isActive === false ? 0 : 1, k.createdAt || new Date().toISOString(), k.claimedAt || null, serializeImportedAllowedIps(k.allowedIps), cols.accessRestricted, cols.accessAllow, k.note || null, k.limit?.type || null, k.limit?.value ?? null, k.limit?.reset || null, k.expiresAt || null]
      );
      const limit = Number(k.maxConcurrentRequests || 0);
      if (Number.isInteger(limit) && limit > 0 && limit <= 1000) db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('apiKeyConcurrency', ?, ?)`, [k.id, String(limit)]);
    }
    for (const c of payload.combos || []) {
      db.run(
        `INSERT OR REPLACE INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [c.id, c.name, c.kind || null, stringifyJson(c.models || []), c.createdAt || new Date().toISOString(), c.updatedAt || new Date().toISOString()]
      );
      if (c.accountOverrides && typeof c.accountOverrides === "object") {
        db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('comboAccountOverrides', ?, ?)`, [c.id, stringifyJson(c.accountOverrides)]);
      }
      if (c.isActive === false) db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('comboEnabled', ?, 'false')`, [c.id]);
      if (Array.isArray(c.allowedApiKeyIds)) db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('comboAllowedApiKeys', ?, ?)`, [c.id, stringifyJson(c.allowedApiKeyIds)]);
    }
    for (const a of payload.clientIpAliases || []) {
      db.run(
        `INSERT OR REPLACE INTO clientIpAliases(ip, alias, createdAt, updatedAt) VALUES(?, ?, ?, ?)`,
        [a.ip, a.alias, a.createdAt || new Date().toISOString(), a.updatedAt || new Date().toISOString()]
      );
    }
    for (const [a, m] of Object.entries(payload.modelAliases || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('modelAliases', ?, ?)`, [a, stringifyJson(m)]);
    }
    for (const m of payload.customModels || []) {
      const k = `${m.providerAlias}|${m.id}|${m.type || "llm"}`;
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('customModels', ?, ?)`, [k, stringifyJson(m)]);
    }
    for (const [tool, mappings] of Object.entries(payload.mitmAlias || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('mitmAlias', ?, ?)`, [tool, stringifyJson(mappings || {})]);
    }
    for (const [provider, models] of Object.entries(payload.pricing || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('pricing', ?, ?)`, [provider, stringifyJson(models || {})]);
    }
  });

  return await exportDb();
}

// Eager init helper (optional)
export async function initDb() {
  await getAdapter();
}
