import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  connections: [],
  catalogs: new Map(),
  readCatalogsArgs: [],
  codexCatalog: { models: [{ id: "gpt-6-luna", name: "gpt-6-luna", kind: "llm", capabilities: { contextWindow: 272000, maxOutput: 64000 } }] },
  geminiCatalog: { models: [{ id: "gemini-2.5-flash", name: "gemini-2.5-flash", kind: "llm", capabilities: { contextWindow: 1000000, maxOutput: 65536 } }], freeOnly: false },
  kiloCatalog: { models: [{ id: "kilo-free-model", name: "kilo-free-model", kind: "llm", isFree: true }] },
  openCodeCatalog: { models: [{ id: "deepseek-v4.1-flash-free", name: "DeepSeek", kind: "llm" }] },
  singleModelCalls: [],
  keyAccessAllowed: () => true,
  disabledCombos: new Set(),
  compactEnforceCalls: [],
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: async () => state.connections,
  getCombos: async () => [],
  getCustomModels: async () => [],
  getModelAliases: async () => ({}),
  getSettings: async () => ({}),
  getApiKeyByValue: async () => ({ id: "k1", name: "Key 1", isActive: true, maxConcurrentRequests: 0 }),
}));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({
  readProviderCatalogs: async (providers) => {
    state.readCatalogsArgs.push([...providers]);
    return state.catalogs;
  },
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/codexModels", () => ({ resolveCodexCatalog: async () => state.codexCatalog }));
vi.mock("@/lib/geminiModels", () => ({ resolveGeminiChatCatalog: async () => state.geminiCatalog }));
vi.mock("@/lib/kiloModels", () => ({ resolveKiloCatalog: async () => state.kiloCatalog }));
vi.mock("@/lib/opencodeModels", () => ({
  resolveOpenCodeCatalog: async () => state.openCodeCatalog,
  resetOpenCodeCatalogCache: () => {},
  withOpenCodeChatModels: (staticModels, live) => [...live],
}));
vi.mock("@/lib/codebuddyModels", () => ({ resolveCodebuddyModels: async () => ({ models: [] }) }));
vi.mock("@/lib/kimiModels", () => ({ resolveKimiModels: async () => ({ models: [] }) }));
vi.mock("@/lib/openaiModels", () => ({ resolveOpenAIModels: async () => ({ models: [] }) }));
vi.mock("@/lib/nvidiaModels", () => ({ resolveNvidiaModels: async () => ({ models: [] }) }));
vi.mock("@/sse/services/accountApiKeyAccess.js", () => ({
  filterAccountPoolForRequest: async (connections) => connections,
  getRequestKeyId: async () => "k1",
}));
vi.mock("@/sse/services/keyAccess.js", () => ({
  extractClientApiKey: () => null,
  getKeyAccessContext: async () => null,
  enforceKeyAccess: async (_ctx, model) => {
    state.compactEnforceCalls.push(model);
    return state.keyAccessAllowed(model) ? null : new Response("forbidden", { status: 403 });
  },
  filterModelsListForKey: (models) => models,
}));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: async (model) => ({ provider: "codex", model, disabled: state.disabledCombos.has(model) }),
}));
vi.mock("@/sse/local/modelRouting.js", () => ({
  handleSingleModelChat: async (body, modelStr, clientRawRequest) => {
    state.singleModelCalls.push({ bodyModel: body.model, modelStr, headers: clientRawRequest?.headers });
    return new Response(JSON.stringify({ routed: modelStr }), { status: 200 });
  },
}));
vi.mock("@/sse/local/requestContext.js", () => ({
  getRequestId: () => "req-1",
  rejectChatRequest: (status, message) => Response.json({ error: message }, { status }),
  resolveRequestProviderScope: async () => "codex",
}));
vi.mock("@/sse/services/concurrencyLimiter.js", () => ({
  acquireConcurrencySlot: async () => ({ release: () => {} }),
  ConcurrencyQueueError: class ConcurrencyQueueError extends Error {},
}));

import { buildModelsList } from "@/app/api/v1/models/route.js";
import { SELF_MANAGED_CATALOG_PROVIDERS, supportsManagedCatalogSync } from "@/shared/utils/selectableModels";
import { handleChat } from "@/sse/local/chat.js";
import { CLAUDE_COMPACT_HEADER } from "@/shared/constants/cliTools.js";
import { createStreamController } from "../../open-sse/utils/streamHandler.js";
import openai from "../../open-sse/providers/registry/openai.js";

beforeEach(() => {
  state.connections = [
    { id: "c1", provider: "codex", isActive: true },
    { id: "g1", provider: "gemini", isActive: true },
    { id: "k1", provider: "kilocode", isActive: true },
    { id: "o1", provider: "opencode", isActive: true },
  ];
  state.catalogs = new Map([
    ["codex", { models: [{ id: "gpt-5.3-codex-review", name: "synthetic-review" }] }],
    ["gemini", { models: [{ id: "gemini-stale-paid", name: "stale" }] }],
    ["kilocode", { models: [{ id: "kilo-stale", name: "stale" }] }],
    ["opencode", { models: [{ id: "opencode-stale", name: "stale" }] }],
  ]);
  state.readCatalogsArgs = [];
  state.singleModelCalls = [];
  state.compactEnforceCalls = [];
  state.disabledCombos = new Set();
  state.keyAccessAllowed = () => true;
});

describe("merge followup fixes", () => {
  it("P1-1: excludes self-managed providers from background sync and stale KV override in /v1/models", async () => {
    for (const provider of SELF_MANAGED_CATALOG_PROVIDERS) {
      expect(supportsManagedCatalogSync({ provider, isActive: true })).toBe(false);
    }
    expect(supportsManagedCatalogSync({ provider: "openrouter", isActive: true })).toBe(true);

    const ids = (await buildModelsList(["llm"])).map((m) => m.id);
    expect(state.readCatalogsArgs[0]).toEqual([]);
    expect(ids).toContain("cx/gpt-6-luna");
    expect(ids).not.toContain("cx/gpt-5.3-codex-review");
    expect(ids).toContain("gemini/gemini-2.5-flash");
    expect(ids).not.toContain("gemini/gemini-stale-paid");
    expect(ids).toContain("kc/kilo-free-model");
    expect(ids).not.toContain("kc/kilo-stale");
    expect(ids).toContain("oc/deepseek-v4.1-flash-free");
    expect(ids).not.toContain("oc/opencode-stale");
  });

  it("P2-3: invokes onError before onFinish and runs onFinish + onDisconnect once on AbortError", () => {
    const errorOrder = [];
    const errCtrl = createStreamController({
      provider: "test", model: "m",
      onError: () => errorOrder.push("onError"),
      onFinish: () => errorOrder.push("onFinish"),
      onDisconnect: () => errorOrder.push("onDisconnect"),
    });
    errCtrl.handleError(new Error("stream boom"));
    expect(errorOrder).toEqual(["onError", "onFinish"]);

    const abortOrder = [];
    const abortCtrl = createStreamController({
      provider: "test", model: "m",
      onError: () => abortOrder.push("onError"),
      onFinish: () => abortOrder.push("onFinish"),
      onDisconnect: () => abortOrder.push("onDisconnect"),
    });
    abortCtrl.handleError(Object.assign(new Error("aborted"), { name: "AbortError" }));
    expect(abortOrder).toEqual(["onFinish", "onDisconnect"]);
  });

  it("P2-4: removes duplicate OpenAI registry model IDs", () => {
    const ids = openai.models.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("P2-6: routes Claude compaction via x-9router-compact-model and always strips the header", async () => {
    const compactReq = new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "claude-cli/2.1.0",
        "x-claude-code-compaction": "auto",
        [CLAUDE_COMPACT_HEADER]: "cx/gpt-6-luna",
      },
      body: JSON.stringify({ model: "cc/claude-sonnet-4", messages: [{ role: "user", content: "hi" }] }),
    });
    const compactRes = await handleChat(compactReq);
    expect(compactRes.status).toBe(200);
    expect(state.singleModelCalls[0].modelStr).toBe("cx/gpt-6-luna");
    expect(state.singleModelCalls[0].bodyModel).toBe("cx/gpt-6-luna");
    expect(state.singleModelCalls[0].headers[CLAUDE_COMPACT_HEADER]).toBeUndefined();
    expect(state.compactEnforceCalls).toEqual(["cc/claude-sonnet-4", "cx/gpt-6-luna"]);

    const normalReq = new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "claude-cli/2.1.0",
        [CLAUDE_COMPACT_HEADER]: "cx/gpt-6-luna",
      },
      body: JSON.stringify({ model: "cc/claude-sonnet-4", messages: [{ role: "user", content: "hi" }] }),
    });
    const normalRes = await handleChat(normalReq);
    expect(normalRes.status).toBe(200);
    expect(state.singleModelCalls[1].modelStr).toBe("cc/claude-sonnet-4");
    expect(state.singleModelCalls[1].headers[CLAUDE_COMPACT_HEADER]).toBeUndefined();
  });
});
