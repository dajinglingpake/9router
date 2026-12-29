import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn().mockResolvedValue([]),
  getCombos: vi.fn().mockResolvedValue([]),
  getCustomModels: vi.fn().mockResolvedValue([]),
  getModelAliases: vi.fn().mockResolvedValue({}),
  getDisabledModels: vi.fn().mockResolvedValue({}),
  getProviderModelPreferences: vi.fn().mockResolvedValue(new Map()),
  orderModelsByTestResult: vi.fn(async (models) => models),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getCombos: mocks.getCombos,
  getCustomModels: mocks.getCustomModels,
  getModelAliases: mocks.getModelAliases,
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: mocks.getDisabledModels }));
vi.mock("@/lib/modelTests", () => ({
  getProviderModelPreferences: mocks.getProviderModelPreferences,
  orderModelsByTestResult: mocks.orderModelsByTestResult,
}));

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-29T03:00:00Z"));
  delete globalThis.__ninerouterOpenCodeCatalog;
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("OpenCode catalog fetch protection in /v1/models", () => {
  it("backs off after a failed OpenCode fetch instead of blocking every request", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("network timeout"));
    vi.stubGlobal("fetch", fetchMock);
    const { resolveOpenCodeCatalog } = await import("@/lib/opencodeModels.js");

    const first = await resolveOpenCodeCatalog();
    expect(first.models).toEqual([]);
    expect(first.warning).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);

    const second = await resolveOpenCodeCatalog();
    expect(second.warning).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 30_000);
    await resolveOpenCodeCatalog();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never performs a redundant uncached timeout-less OpenCode fetch inside buildModelsList", async () => {
    const { buildModelsList } = await import("@/app/api/v1/models/route.js");
    // Install after route import because proxyFetch.js wraps globalThis.fetch at import time.
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      data: [{ id: "big-pickle", name: "Big Pickle", limit: { context: 128000, output: 16384 } }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    mocks.getProviderConnections.mockResolvedValue([
      { id: "oc-1", provider: "opencode", isActive: true },
    ]);

    const models = await buildModelsList(["llm"]);
    expect(models.some((m) => m.id === "oc/big-pickle")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);

    await buildModelsList(["llm"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
