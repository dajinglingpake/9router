import { extractCodexAccountInfo } from "./oauth/providerHelpers.js";

export function getCodexSubscriptionAccountId(connection) {
  const data = connection.providerSpecificData || {};
  const id = data.workspaceId || data.accountId || data.chatgptAccountId
    || extractCodexAccountInfo(connection.accessToken).chatgptAccountId
    || extractCodexAccountInfo(connection.idToken).chatgptAccountId;
  return typeof id === "string" ? id.trim() : "";
}

export function getCodexSubscriptionSnapshot(connection) {
  const snapshot = connection.codexSubscription;
  return connection.provider === "codex" && snapshot?.accountId &&
    snapshot.accountId === getCodexSubscriptionAccountId(connection) ? snapshot : null;
}
