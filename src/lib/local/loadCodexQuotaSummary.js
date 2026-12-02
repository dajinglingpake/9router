import { getProviderConnections } from "../db/repos/connectionsRepo.js";
import { loadCodexQuotaSnapshot } from "../../sse/local/quotaRouting.js";
import { buildCodexQuotaSummary } from "./codexQuotaSummary.js";
import { loadCodexQuotaEstimates, readCodexQuotaEstimates } from "./loadCodexQuotaEstimates.js";
import { getExclusiveApiKeyNames } from "../accountApiKeyBindings.js";
import { getExclusiveApiKeyIds } from "@/shared/utils/accountApiKeyBindings.js";
import { runQuotaRequests } from "@/shared/utils/quotaRequests.js";

export async function loadCodexQuotaSummary({ force = false, includeEstimates = false, deferEstimates = false, sharedOnly = false, signal } = {}) {
  const connections = (await getProviderConnections({ provider: "codex", isActive: true }))
    .filter(connection => connection.authType === "oauth" && (!sharedOnly || !getExclusiveApiKeyIds(connection).length));
  const snapshots = new Map();
  await runQuotaRequests(connections, async connection => {
    snapshots.set(connection.id, await loadCodexQuotaSnapshot(connection, { force }));
  }, signal);
  signal?.throwIfAborted();
  const names = await getExclusiveApiKeyNames(connections);
  const now = Date.now();
  let estimates = null;
  let estimatesPending = false;
  if (includeEstimates) {
    const shared = connections.filter(connection => !getExclusiveApiKeyIds(connection).length);
    const samples = shared.map(({ id }) => [id, snapshots.get(id)]);
    if (deferEstimates) ({ estimates, pending: estimatesPending } = readCodexQuotaEstimates(samples, now));
    else estimates = await loadCodexQuotaEstimates(samples, now);
  }
  const summary = buildCodexQuotaSummary(connections.map(connection => ({
    ...connection, exclusiveApiKeyNames: names.get(connection.id),
  })), snapshots, now, estimates);
  return estimatesPending ? { ...summary, estimatesPending } : summary;
}
