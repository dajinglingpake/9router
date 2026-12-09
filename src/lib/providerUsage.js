// Ensure proxyFetch is loaded to patch globalThis.fetch
import "open-sse/index.js";

import { getProviderConnectionById, updateProviderConnection } from "@/lib/localDb";
import { getUsageForProvider } from "open-sse/services/usage.js";
import { getExecutor } from "open-sse/executors/index.js";
import { isUnrecoverableRefreshError } from "open-sse/services/tokenRefresh.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { AI_PROVIDERS, USAGE_APIKEY_PROVIDERS, USAGE_SUPPORTED_PROVIDERS } from "@/shared/constants/providers";
import { ensureOutboundProxyInitialized } from "@/lib/network/initOutboundProxy";
import { getLocalOpenAIUsage, getOpenAIUsage } from "@/lib/openaiUsage.js";
import { getLocalGeminiUsage } from "@/lib/geminiUsage.js";
import { isLeaseConnection } from "open-sse/services/minimaxCodeLease.js";

// Detect auth-expired messages returned by usage providers instead of throwing
const AUTH_EXPIRED_PATTERNS = ["expired", "authentication", "unauthorized", "401", "re-authorize"];
function isAuthExpiredMessage(usage) {
  if (!usage?.message) return false;
  const msg = usage.message.toLowerCase();
  return AUTH_EXPIRED_PATTERNS.some((p) => msg.includes(p));
}

/**
 * Refresh credentials using executor and update database
 * @param {boolean} force - Skip needsRefresh check and always attempt refresh
 * @param {Function} [matches] - Check the login before refreshing and inside the write transaction
 * @returns Promise<{ connection, refreshed: boolean }>
 */
export async function refreshAndUpdateCredentials(connection, force = false, proxyOptions = null, matches = null) {
  const latest = connection.id ? await getProviderConnectionById(connection.id) : null;
  if (matches && (!latest || !matches(latest))) return { connection: null, refreshed: false };
  if (latest) connection = latest;
  const executor = getExecutor(connection.provider);

  // Build credentials object from connection
  const credentials = {
    accessToken: connection.accessToken,
    refreshToken: connection.refreshToken,
    idToken: connection.idToken,
    expiresAt: connection.expiresAt || connection.tokenExpiresAt,
    lastRefreshAt: connection.lastRefreshAt,
    connectionId: connection.id,
    providerSpecificData: connection.providerSpecificData,
    // For GitHub
    copilotToken: connection.providerSpecificData?.copilotToken,
    copilotTokenExpiresAt: connection.providerSpecificData?.copilotTokenExpiresAt,
  };

  // Check if refresh is needed (skip when force=true)
  const needsRefresh = force || executor.needsRefresh(credentials);

  if (!needsRefresh) {
    return { connection, refreshed: false };
  }

  // Use executor's refreshCredentials method (with optional proxy)
  const refreshResult = await executor.refreshCredentials(credentials, console, proxyOptions);
  if (isUnrecoverableRefreshError(refreshResult)) {
    throw new Error("Refresh token invalid or reused. Please re-authorize the connection.");
  }

  if (!refreshResult) {
    // Refresh failed but we still have an accessToken — try with existing token
    if (connection.accessToken) {
      return { connection, refreshed: false };
    }
    throw new Error("Failed to refresh credentials. Please re-authorize the connection.");
  }

  // Build update object
  const now = new Date().toISOString();
  const updateData = {
    updatedAt: now,
  };

  // Update accessToken if present
  if (refreshResult.accessToken) {
    updateData.accessToken = refreshResult.accessToken;
  }

  // Update refreshToken if present
  if (refreshResult.refreshToken) {
    updateData.refreshToken = refreshResult.refreshToken;
  }

  if (refreshResult.idToken) {
    updateData.idToken = refreshResult.idToken;
  }

  if (refreshResult.lastRefreshAt) {
    updateData.lastRefreshAt = refreshResult.lastRefreshAt;
  }

  // Update token expiry
  if (refreshResult.expiresIn) {
    updateData.expiresAt = new Date(Date.now() + refreshResult.expiresIn * 1000).toISOString();
    updateData.expiresIn = refreshResult.expiresIn;
  } else if (refreshResult.expiresAt) {
    updateData.expiresAt = refreshResult.expiresAt;
  }

  // Handle provider-specific data (copilotToken for GitHub, etc.)
  const providerSpecificUpdates = {
    ...(refreshResult.providerSpecificData || {}),
    ...(refreshResult.copilotToken ? { copilotToken: refreshResult.copilotToken } : {}),
    ...(refreshResult.copilotTokenExpiresAt ? { copilotTokenExpiresAt: refreshResult.copilotTokenExpiresAt } : {}),
  };
  if (Object.keys(providerSpecificUpdates).length > 0) {
    updateData.providerSpecificData = {
      ...(connection.providerSpecificData || {}),
      ...providerSpecificUpdates,
    };
  }

  // Update database
  if (matches) {
    const saved = await updateProviderConnection(connection.id, updateData, { matches });
    return { connection: saved, refreshed: Boolean(saved) };
  }
  await updateProviderConnection(connection.id, updateData);

  // Return updated connection
  const updatedConnection = {
    ...connection,
    ...updateData,
    providerSpecificData: updateData.providerSpecificData || connection.providerSpecificData,
  };

  return {
    connection: updatedConnection,
    refreshed: true,
  };
}

export function supportsConnectionUsage(connection) {
  if (connection.provider === "openai" && !connection.openaiAdminKey) return false;
  return USAGE_SUPPORTED_PROVIDERS.includes(connection.provider) && (connection.authType === "oauth" || isLeaseConnection(connection) ||
    (["apikey", "api_key"].includes(connection.authType) && USAGE_APIKEY_PROVIDERS.includes(connection.provider)));
}

export async function loadConnectionUsage(connection, { force = false, signal, refreshCredentials = true } = {}) {
  if (connection.provider === "gemini") return getLocalGeminiUsage(connection);
  if (!supportsConnectionUsage(connection)) {
    if (connection.provider === "openai") return getLocalOpenAIUsage(connection);
    return AI_PROVIDERS[connection.provider]?.quotaNotice || { message: "Usage not available for this connection" };
  }
  await ensureOutboundProxyInitialized();
  const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData);
  const proxyOptions = { ...proxyConfig, strictProxy: proxyConfig.strictProxy === true || proxyConfig.connectionProxyEnabled === true, signal };
  if (connection.provider === "openai") {
    try {
      return await getOpenAIUsage(connection, proxyOptions, { force });
    } catch (error) {
      if (!connection.openaiBalance) throw error;
      return getLocalOpenAIUsage(connection, error.message);
    }
  }
  if (refreshCredentials && connection.authType === "oauth") {
    try {
      const result = await refreshAndUpdateCredentials(connection, false, proxyOptions);
      connection = result.connection;
    } catch (error) {
      throw Object.assign(new Error(`Credential refresh failed: ${error.message}`), { status: 401 });
    }
  }
  let usage = await getUsageForProvider(connection, proxyOptions, { force });
  if (refreshCredentials && connection.authType === "oauth" && isAuthExpiredMessage(usage) && connection.refreshToken) {
    try {
      const result = await refreshAndUpdateCredentials(connection, true, proxyOptions);
      usage = await getUsageForProvider(result.connection, proxyOptions, { force });
    } catch {
      console.warn(`[Usage] ${connection.provider}: force refresh failed`);
    }
  }
  return usage;
}
