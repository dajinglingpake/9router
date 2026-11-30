import { getProviderConnections } from "../db/repos/connectionsRepo.js";
import { loadCodexQuotaSnapshot } from "../../sse/local/quotaRouting.js";
import { buildCodexQuotaSummary } from "./codexQuotaSummary.js";
import { loadCodexQuotaEstimates } from "./loadCodexQuotaEstimates.js";
import { getExclusiveApiKeyNames } from "../accountApiKeyBindings.js";
import { getExclusiveApiKeyIds } from "@/shared/utils/accountApiKeyBindings.js";

export async function loadCodexQuotaSummary({ force = false, includeEstimates = false, sharedOnly = false } = {}) {
  const connections = (await getProviderConnections({ provider: "codex", isActive: true }))
    .filter(connection => connection.authType === "oauth" && (!sharedOnly || !getExclusiveApiKeyIds(connection).length));
  const snapshots = new Map(await Promise.all(connections.map(async connection => [
    connection.id, await loadCodexQuotaSnapshot(connection, { force }),
  ])));
  const names = await getExclusiveApiKeyNames(connections);
  const now = Date.now();
  let estimates = null;
  if (includeEstimates) {
    const shared = connections.filter(connection => !getExclusiveApiKeyIds(connection).length);
    estimates = await loadCodexQuotaEstimates(shared.map(({ id }) => [id, snapshots.get(id)]), now);
  }
  return buildCodexQuotaSummary(connections.map(connection => ({
    ...connection, exclusiveApiKeyNames: names.get(connection.id),
  })), snapshots, now, estimates);
}
