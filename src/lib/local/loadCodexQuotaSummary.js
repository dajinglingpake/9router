import { getProviderConnections } from "../db/repos/connectionsRepo.js";
import { loadCodexQuotaSnapshot } from "../../sse/local/quotaRouting.js";
import { buildCodexQuotaSummary, getCodexQuotaEstimateAmounts } from "./codexQuotaSummary.js";
import { getSavedCodexQuotaEstimates } from "./loadCodexQuotaEstimates.js";
import { getExclusiveApiKeyNames } from "../accountApiKeyBindings.js";
import { getExclusiveApiKeyIds } from "@/shared/utils/accountApiKeyBindings.js";
import { runQuotaRequests } from "@/shared/utils/quotaRequests.js";

export async function loadCodexQuotaSummary({ force = false, includeEstimates = false, sharedOnly = false, signal } = {}) {
  const connections = (await getProviderConnections({ provider: "codex", isActive: true }))
    .filter(connection => connection.authType === "oauth" && (!sharedOnly || !getExclusiveApiKeyIds(connection).length));
  const snapshots = new Map();
  await runQuotaRequests(connections, async connection => {
    snapshots.set(connection.id, await loadCodexQuotaSnapshot(connection, { force }));
  }, signal);
  signal?.throwIfAborted();
  const names = await getExclusiveApiKeyNames(connections);
  const now = Date.now();
  const saved = includeEstimates ? await getSavedCodexQuotaEstimates() : null;
  const estimates = saved ? new Map(connections.map(({ id }) => [
    id, getCodexQuotaEstimateAmounts(snapshots.get(id), saved.accounts[id]),
  ])) : null;
  const summary = buildCodexQuotaSummary(connections.map(connection => ({
    ...connection, exclusiveApiKeyNames: names.get(connection.id),
  })), snapshots, now, estimates);
  return saved ? { ...summary, estimateRevision: saved.revision } : summary;
}
