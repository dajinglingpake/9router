import opencode from "open-sse/providers/registry/opencode.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getModelKind } from "@/shared/constants/models";

const CACHE_TTL_MS = 60_000;
const FAILURE_TTL_MS = 30_000;
const catalog = globalThis.__ninerouterOpenCodeCatalog ||= { models: [], warning: null, expiresAt: 0, pending: null };
const typedModelIds = new Set(opencode.models.filter(model => getModelKind(model, "llm") !== "llm").map(model => model.id));
const freeModelIds = new Set(["big-pickle", ...opencode.models.filter(model => !typedModelIds.has(model.id)).map(model => model.id)]);

async function fetchCatalog() {
  try {
    const response = await fetch(opencode.modelsFetcher.url, {
      headers: opencode.transport.headers,
      cache: "no-store",
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const rawModels = Array.isArray(data?.models) ? data.models : data?.data;
    if (!Array.isArray(rawModels)) throw new Error("Invalid model catalog");

    const models = new Map();
    for (const raw of rawModels) {
      const id = raw?.id || raw?.name;
      if (typeof id !== "string" || models.has(id) || typedModelIds.has(id)
        || id === "deepseek-v4-flash-free" || (!freeModelIds.has(id) && !id.endsWith("-free"))) continue;
      const capabilities = getCapabilitiesForModel(opencode.id, id);
      const { context, output } = raw.limit || {};
      if (Number.isFinite(context) && context > 0) capabilities.contextWindow = context;
      if (Number.isFinite(output) && output > 0) capabilities.maxOutput = output;
      if (raw.capabilities?.reasoning?.supported) capabilities.reasoning = true;
      if (raw.capabilities?.tools?.supported) capabilities.tools = true;
      models.set(id, { id, name: raw.name || id, kind: "llm", capabilities });
    }
    catalog.models = [...models.values()];
    catalog.warning = null;
    catalog.expiresAt = Date.now() + CACHE_TTL_MS;
    return { models: catalog.models };
  } catch {
    catalog.warning = catalog.models.length
      ? "无法刷新 OpenCode 模型，当前显示上次成功拉取的列表。"
      : "无法拉取 OpenCode 模型，请稍后重试。";
    catalog.expiresAt = Date.now() + FAILURE_TTL_MS;
    return { models: catalog.models, warning: catalog.warning };
  }
}

export function resetOpenCodeCatalogCache() {
  catalog.models = [];
  catalog.warning = null;
  catalog.expiresAt = 0;
  catalog.pending = null;
}

export async function resolveOpenCodeCatalog({ forceRefresh = false } = {}) {
  if (catalog.pending) return catalog.pending;
  if (!forceRefresh && Date.now() < catalog.expiresAt) {
    return catalog.warning ? { models: catalog.models, warning: catalog.warning } : { models: catalog.models };
  }
  catalog.pending = fetchCatalog().finally(() => { catalog.pending = null; });
  return catalog.pending;
}

export function withOpenCodeChatModels(registryModels, chatModels) {
  return [...chatModels, ...registryModels.filter(model => getModelKind(model, "llm") !== "llm")];
}
