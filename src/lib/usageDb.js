// Shim → re-export from new SQLite-based DB layer (src/lib/db/)
export {
  statsEmitter, trackPendingRequest, updatePendingRequest, getActiveRequests, getActiveProviders,
  saveRequestUsage, getUsageHistory, getUsageLatencyByBucket, getUsageStats, getKeyUsage, getChartData,
  appendRequestLog, getRuntimeRequestErrors, getRecentLogs,
  getClientIpAliases, getClientIpAliasMap,
  setClientIpAlias, deleteClientIpAlias,
  saveRequestDetail, getRequestDetails, getRequestDetailById,
} from "@/lib/db/index.js";
