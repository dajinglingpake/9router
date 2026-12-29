import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnectionById: vi.fn(),
  loadConnectionUsage: vi.fn(),
  releaseRateLimitFromUsage: vi.fn(),
  notifyAccountUsage: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({ getProviderConnectionById: mocks.getProviderConnectionById }));
vi.mock("@/lib/providerUsage", () => ({ loadConnectionUsage: mocks.loadConnectionUsage, refreshAndUpdateCredentials: vi.fn() }));
vi.mock("@/lib/alerts/monitor", () => ({ notifyAccountUsage: mocks.notifyAccountUsage }));
vi.mock("@/sse/services/auth.js", () => ({ releaseRateLimitFromUsage: mocks.releaseRateLimitFromUsage }));

const { GET } = await import("@/app/api/usage/[connectionId]/route.js");
const call = (query = "") => GET(
  new Request(`http://localhost/api/usage/c1${query}`),
  { params: Promise.resolve({ connectionId: "c1" }) },
);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadConnectionUsage.mockResolvedValue({ limitReached: false, quotas: { session: { used: 10, total: 100 } } });
  mocks.releaseRateLimitFromUsage.mockResolvedValue(true);
  mocks.notifyAccountUsage.mockResolvedValue(undefined);
});

describe("GET /api/usage/[connectionId] Codex quota lock release gating", () => {
  it.each([503, 502])("forces a fresh usage read and checks release for an active Codex quota lock when errorCode is %s", async errorCode => {
    const conn = {
      id: "c1",
      provider: "codex",
      authType: "oauth",
      errorCode,
      "modelLock_codex-quota-normal": new Date(Date.now() + 3_600_000).toISOString(),
    };
    mocks.getProviderConnectionById.mockResolvedValue(conn);

    const res = await call();
    expect(res.status).toBe(200);
    expect(mocks.loadConnectionUsage).toHaveBeenCalledWith(conn, expect.objectContaining({ force: true }));
    expect(mocks.releaseRateLimitFromUsage).toHaveBeenCalledWith("c1", expect.objectContaining({ limitReached: false }), expect.any(Number));
  });

  it("does not force refresh or check release when a non-429 Codex connection has no active quota lock", async () => {
    const conn = {
      id: "c1",
      provider: "codex",
      authType: "oauth",
      errorCode: 503,
      "modelLock_codex-quota-normal": new Date(Date.now() - 1_000).toISOString(),
      modelLock___all: new Date(Date.now() + 60_000).toISOString(),
    };
    mocks.getProviderConnectionById.mockResolvedValue(conn);

    const res = await call();
    expect(res.status).toBe(200);
    expect(mocks.loadConnectionUsage).toHaveBeenCalledWith(conn, expect.objectContaining({ force: false }));
    expect(mocks.releaseRateLimitFromUsage).not.toHaveBeenCalled();
  });
});
