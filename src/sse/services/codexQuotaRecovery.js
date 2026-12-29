/**
 * Recover Codex quota locks invalidated by a usage reset outside 9router.
 *
 * A Codex usage_limit_reached response carries resets_at, and the local quota
 * lock keeps that deadline. A reset credit consumed in the Codex app (or any
 * other out-of-band reset) frees the upstream window immediately, but the lock
 * would keep rejecting requests until the old deadline. Before reporting every
 * account as limited, ask the usage endpoint whether the limit is still in
 * force and clear the stale lock when it is not.
 */

import { getProviderConnections, updateProviderConnection } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { getCodexUsage } from "open-sse/services/usage.js";
import { refreshAndUpdateCredentials } from "@/app/api/usage/[connectionId]/route.js";
import { invalidateCodexQuotaSnapshot, isCodexQuotaLockReleased, quotaLockKey } from "../local/quotaRouting.js";
import { QUOTA_FETCH_TIMEOUT_MS } from "../local/routingPolicy.js";
import * as log from "../utils/logger.js";

// A genuinely limited account keeps failing requests, so cap the probes at one
// usage read per connection every 3 min instead of adding one GET per request.
const PROBE_TTL_MS = 180_000;
const probeTimes = new Map();

function buildProxyOptions(config) {
  return {
    connectionProxyEnabled: config.connectionProxyEnabled === true,
    connectionProxyUrl: config.connectionProxyUrl || "",
    connectionNoProxy: config.connectionNoProxy || "",
    vercelRelayUrl: config.vercelRelayUrl || "",
    strictProxy: config.strictProxy === true || config.connectionProxyEnabled === true,
    signal: AbortSignal.timeout(QUOTA_FETCH_TIMEOUT_MS),
  };
}

async function probeConnection(conn, key, probedAt) {
  let connection = conn;
  try {
    const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
    const proxyOptions = buildProxyOptions(proxyConfig);

    try {
      const refreshed = await refreshAndUpdateCredentials(connection, false, proxyOptions);
      connection = refreshed.connection || connection;
    } catch (refreshError) {
      log.debug("AUTH", `codex | refresh before usage probe failed: ${refreshError.message}`);
    }
    if (!connection.accessToken) return false;

    const usage = await getCodexUsage(connection.accessToken, proxyOptions, connection.providerSpecificData);
    if (!isCodexQuotaLockReleased(key, usage)) return false;
    // Probes are throttled per connection. Recover every quota family confirmed
    // by this read without touching ordinary model or account cooldowns.
    const keys = Object.keys(conn).filter(k => conn[k] && isCodexQuotaLockReleased(k, usage));
    const saved = await updateProviderConnection(connection.id, {
      testStatus: "active",
      ...Object.fromEntries(keys.map(k => [k, null])),
    }, {
      resetHealthState: false,
      expectedModelLocks: Object.fromEntries(keys.map(k => [k, conn[k]])),
      matches: current => current.accessToken === connection.accessToken && current.lastErrorAt === conn.lastErrorAt,
    });
    if (!saved) {
      // Upstream confirmed recovery, but a concurrent update rejected the CAS write.
      // Release the probe slot so the next request retries instead of waiting 3 minutes.
      if (probeTimes.get(conn.id) === probedAt) probeTimes.delete(conn.id);
      return false;
    }
    invalidateCodexQuotaSnapshot(connection.id);
    log.info("AUTH", `codex | upstream usage reset detected, cleared locks for ${connection.id?.slice(0, 8)}`);
    return true;
  } catch (error) {
    log.debug("AUTH", `codex | usage recovery probe failed: ${error.message}`);
    return false;
  }
}

/**
 * Probe locked Codex connections and clear locks the upstream has released.
 * @param {string} providerId - resolved provider id
 * @param {string|null|Function} model - requested model or per-connection model resolver
 * @param {object[]} [candidates] - connections eligible for the request
 * @returns {Promise<boolean>} true when at least one connection was unlocked
 */
export async function recoverCodexRateLimitLocks(providerId, model, candidates) {
  if (providerId !== "codex") return false;

  try {
    const connections = candidates ?? await getProviderConnections({ provider: providerId, isActive: true });
    const now = Date.now();
    for (const [id, probedAt] of probeTimes) {
      if (now - probedAt >= PROBE_TTL_MS) probeTimes.delete(id);
    }

    let recovered = false;
    for (const conn of connections) {
      const requestedModel = typeof model === "function" ? model(conn) : model;
      const key = quotaLockKey(requestedModel);
      if (!(Date.parse(conn[key]) > now)) continue;
      if (now - (probeTimes.get(conn.id) || 0) < PROBE_TTL_MS) continue;
      // Claim the slot before awaiting so concurrent requests share one probe.
      probeTimes.set(conn.id, now);
      if (await probeConnection(conn, key, now)) recovered = true;
    }
    return recovered;
  } catch (error) {
    log.debug("AUTH", `codex | usage recovery failed: ${error.message}`);
    return false;
  }
}
