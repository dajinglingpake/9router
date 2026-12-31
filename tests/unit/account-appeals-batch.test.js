import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  connection: vi.fn(),
  settings: vi.fn(),
  refresh: vi.fn(),
  proxy: vi.fn(),
  launch: vi.fn(),
  saveHistory: vi.fn(),
  listHistory: vi.fn(),
}));

vi.mock("@/lib/accountAppeals/history", () => ({
  saveAppealMessages: mocks.saveHistory,
  listAppealHistory: mocks.listHistory,
}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: mocks.connection,
  getSettings: mocks.settings,
}));
vi.mock("@/lib/providerUsage", () => ({
  refreshAndUpdateCredentials: mocks.refresh,
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.proxy,
}));
vi.mock("@/lib/network/initOutboundProxy", () => ({
  ensureOutboundProxyInitialized: vi.fn(),
}));
vi.mock("@/lib/accountAppeals/browser.mjs", () => ({
  launchAppealBrowser: mocks.launch,
  VIEWPORT: { width: 1280, height: 900 },
}));

let sessionsApi, batchApi, browser, connection, capturedOnMessage;

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  delete globalThis.__nineRouterAccountAppeals;
  delete globalThis.__nineRouterAppealBatches;
  capturedOnMessage = null;
  connection = {
    id: "conn-1",
    provider: "codex",
    email: "user@example.com",
    isActive: true,
    accessToken: "token-1",
    refreshToken: "refresh-1",
  };
  browser = {
    close: vi.fn().mockResolvedValue(),
    navigate: vi.fn().mockResolvedValue(),
    screenshot: vi.fn().mockResolvedValue("img"),
    authenticate: vi.fn().mockResolvedValue({ ready: true }),
    evaluate: vi.fn().mockResolvedValue(true),
    send: vi.fn().mockResolvedValue(),
    domAction: vi.fn(),
  };
  mocks.connection.mockResolvedValue(connection);
  mocks.settings.mockResolvedValue({});
  mocks.refresh.mockResolvedValue({ connection });
  mocks.proxy.mockResolvedValue({ connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.test:8080", strictProxy: false });
  mocks.saveHistory.mockResolvedValue();
  mocks.listHistory.mockResolvedValue({ items: [{ id: "500VU00001Le6baYAB" }] });
  mocks.launch.mockImplementation(async (opts) => {
    capturedOnMessage = opts.onMessage;
    return browser;
  });
  sessionsApi = await import("@/lib/accountAppeals/sessions.js");
  batchApi = await import("@/lib/accountAppeals/batch.js");
});

afterEach(async () => {
  const state = globalThis.__nineRouterAccountAppeals;
  clearInterval(state?.timer);
  if (state) {
    for (const session of state.sessions.values()) {
      await sessionsApi.appealAction(session.id, session.owner, { type: "close" });
    }
  }
  for (const task of globalThis.__nineRouterAppealBatches?.tasks.values() || []) {
    clearTimeout(task.cleanupTimer);
  }
  delete globalThis.__nineRouterAccountAppeals;
  delete globalThis.__nineRouterAppealBatches;
});

async function waitForBatch(id, owner) {
  for (let i = 0; i < 60; i++) {
    const snap = batchApi.getAppealBatch(id, owner);
    if (["completed", "stopped"].includes(snap.status)) return snap;
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error("batch timed out");
}

describe("appeal batch anti-false-success and sync", () => {
  it("counts real unique messages inside history snapshots instead of counting snapshot envelopes", async () => {
    const started = await sessionsApi.startAppeal(connection.id, "owner-1", "req-snap");
    const session = globalThis.__nineRouterAccountAppeals.sessions.get(started.id);
    await session.starting;
    await sessionsApi.appealFrame(started.id, "owner-1", false);
    await vi.waitFor(() => expect(session.status).toBe("ready"));

    // Empty snapshot must keep historyCount at 0
    capturedOnMessage({ kind: "snapshot", id: "snapshot_1", threadId: "500VU00001LslVDYAZ", full: true, startedAt: 100, messages: [] });
    expect(session.historyCount).toBe(0);
    expect(session.historyEmptySnapshotCount).toBe(1);

    // 8-message snapshot must report historyCount === 8 (not 1)
    const msgs = Array.from({ length: 8 }, (_, idx) => ({
      id: `m${idx}`,
      threadId: "500VU00001LdjaEYAR",
      role: idx % 2 === 0 ? "user" : "support",
      text: `message ${idx}`,
      complete: true,
    }));
    capturedOnMessage({ kind: "snapshot", id: "snapshot_2", threadId: "500VU00001LdjaEYAR", full: true, startedAt: 200, messages: msgs });
    expect(session.historyCount).toBe(8);
    expect(session.historyUserCount).toBe(4);
    expect(session.historySupportCount).toBe(4);
  });

  it("rejects smart batch fake success when messageCount is 0", async () => {
    browser.domAction.mockResolvedValue({ ok: true, stage: "followed_up", enteredVia: "composer", verified: false });
    const started = batchApi.startAppealBatch({ owner: "owner-b", connectionIds: [connection.id], mode: "smart" });
    const done = await waitForBatch(started.id, "owner-b");
    const acc = done.accounts[0];
    expect(acc.status).toBe("error");
    expect(acc.messageCount).toBe(0);
    expect(acc.summary).toContain("messageCount=0");
  });

  it("succeeds on smart batch when existing thread is followed up and real messages are captured", async () => {
    browser.domAction.mockImplementation(async (input) => {
      expect(input.type).toBe("auto");
      expect(input.preferredThreadIds).toEqual(["500VU00001Le6baYAB"]);
      capturedOnMessage({
        kind: "snapshot",
        id: "snapshot_1",
        threadId: "500VU00001Le6baYAB",
        full: true,
        startedAt: Date.now(),
        messages: [
          { id: "m1", threadId: "500VU00001Le6baYAB", role: "user", text: "Initial appeal", complete: true },
          { id: "m2", threadId: "500VU00001Le6baYAB", role: "support", text: "Support reply", complete: true },
        ],
      });
      capturedOnMessage({
        id: "m3",
        threadId: "500VU00001Le6baYAB",
        role: "user",
        text: "Follow-up message",
        complete: true,
      });
      return { ok: true, stage: "followed_up", enteredVia: "existing_thread", threadId: "500VU00001Le6baYAB", verified: true };
    });

    const started = batchApi.startAppealBatch({ owner: "owner-c", connectionIds: [connection.id], mode: "smart" });
    const done = await waitForBatch(started.id, "owner-c");
    const acc = done.accounts[0];
    expect(acc.status).toBe("success");
    expect(acc.messageCount).toBe(3);
    expect(acc.summary).toContain("500VU00001Le6baYAB");
    expect(mocks.saveHistory).toHaveBeenCalled();
  });

  it("sync mode invokes browser sync, passes preferredThreadIds, and returns real message count", async () => {
    browser.domAction.mockImplementation(async (input) => {
      expect(input.type).toBe("sync");
      expect(input.preferredThreadIds).toEqual(["500VU00001Le6baYAB"]);
      capturedOnMessage({
        kind: "snapshot",
        id: "snapshot_sync",
        threadId: "500VU00001Le6baYAB",
        full: true,
        startedAt: Date.now(),
        messages: Array.from({ length: 5 }, (_, i) => ({
          id: `s${i}`,
          threadId: "500VU00001Le6baYAB",
          role: i % 2 === 0 ? "user" : "support",
          text: `synced message ${i}`,
          complete: true,
        })),
      });
      return { ok: true, stage: "synced_dom", openedThreads: [{ threadId: "500VU00001Le6baYAB", isBlank: false }] };
    });

    const started = batchApi.startAppealBatch({ owner: "owner-s1", connectionIds: [connection.id], mode: "sync" });
    const done = await waitForBatch(started.id, "owner-s1");
    const acc = done.accounts[0];
    expect(acc.status).toBe("success");
    expect(acc.messageCount).toBe(5);
    expect(acc.summary).toBe("已同步最新客服回复（5 条）");
    expect(mocks.saveHistory).toHaveBeenCalled();
  });

  it("sync mode reports diagnostic error instead of fake success when 0 messages are captured", async () => {
    browser.domAction.mockImplementation(async (input) => {
      expect(input.type).toBe("sync");
      return { ok: true, stage: "synced_dom", openedThreads: [{ threadId: "500VU00001LslVDYAZ", isBlank: true }], skippedBlankThreads: [{ threadId: "500VU00001LslVDYAZ" }] };
    });

    const started = batchApi.startAppealBatch({ owner: "owner-s2", connectionIds: [connection.id], mode: "sync" });
    const done = await waitForBatch(started.id, "owner-s2");
    const acc = done.accounts[0];
    expect(acc.status).toBe("error");
    expect(acc.messageCount).toBe(0);
    expect(acc.summary).toContain("同步未获取到任何客服消息");
    expect(acc.summary).toContain("空白工单");
  }, 15_000);

  it("merges paginated non-full snapshots and rejects stale out-of-order full snapshots", async () => {
    const started = await sessionsApi.startAppeal(connection.id, "owner-p", "req-page");
    const session = globalThis.__nineRouterAccountAppeals.sessions.get(started.id);
    await session.starting;
    await sessionsApi.appealFrame(started.id, "owner-p", false);
    await vi.waitFor(() => expect(session.status).toBe("ready"));

    const page1 = Array.from({ length: 20 }, (_, i) => ({ id: `p1_${i}`, threadId: "thr_page", role: "user", text: `p1 ${i}`, complete: true }));
    const page2 = Array.from({ length: 15 }, (_, i) => ({ id: `p2_${i}`, threadId: "thr_page", role: "support", text: `p2 ${i}`, complete: true }));
    capturedOnMessage({ kind: "snapshot", id: "snap_p1", threadId: "thr_page", full: false, startedAt: 1000, messages: page1 });
    capturedOnMessage({ kind: "snapshot", id: "snap_p2", threadId: "thr_page", full: false, startedAt: 1010, messages: page2 });
    expect(session.historyCount).toBe(35);

    // Newer full snapshot with 10 messages sets authoritative count; older full snapshot must NOT overwrite it.
    const newerFull = Array.from({ length: 10 }, (_, i) => ({ id: `nf_${i}`, threadId: "thr_full", role: "user", text: `nf ${i}`, complete: true }));
    const staleFull = Array.from({ length: 3 }, (_, i) => ({ id: `sf_${i}`, threadId: "thr_full", role: "user", text: `sf ${i}`, complete: true }));
    capturedOnMessage({ kind: "snapshot", id: "snap_nf", threadId: "thr_full", full: true, startedAt: 5000, messages: newerFull });
    capturedOnMessage({ kind: "snapshot", id: "snap_sf", threadId: "thr_full", full: true, startedAt: 2000, messages: staleFull });
    expect(session.historyCount).toBe(45);
  });

  it("blocks existing-thread smart follow-up when no message delta or live user message is captured", async () => {
    mocks.listHistory.mockResolvedValue({ items: [{ id: "500VU00001Le6baYAB", messageCount: 5 }] });
    browser.domAction.mockImplementation(async () => {
      // Only old 5 messages recaptured; NO new user message event and NO delta above baseline 5.
      capturedOnMessage({
        kind: "snapshot",
        id: "snap_old",
        threadId: "500VU00001Le6baYAB",
        full: true,
        startedAt: Date.now(),
        messages: Array.from({ length: 5 }, (_, i) => ({
          id: `old_${i}`,
          threadId: "500VU00001Le6baYAB",
          role: i % 2 === 0 ? "user" : "support",
          text: `old ${i}`,
          complete: true,
        })),
      });
      return { ok: true, stage: "followed_up", enteredVia: "existing_thread", threadId: "500VU00001Le6baYAB", verified: true };
    });

    const started = batchApi.startAppealBatch({ owner: "owner-d1", connectionIds: [connection.id], mode: "smart" });
    const done = await waitForBatch(started.id, "owner-d1");
    expect(done.accounts[0].status).toBe("error");
    expect(done.accounts[0].summary).toContain("未检测到新增消息增量");
  });

  it("surfaces exact clicked threadId and execTarget diagnostic when sync clicked a thread but capture got 0 snapshots", async () => {
    browser.domAction.mockResolvedValue({
      ok: true,
      stage: "synced_dom",
      execTarget: "same_process_frame",
      openedThreads: [{ threadId: "500VU00001Le6baYAB", label: "I use Codex on desktop", isBlank: false }],
      skippedBlankThreads: [],
      candidateCount: 2,
      diagnostics: { execTarget: "same_process_frame", historyBtnFound: true, historyBtnMethod: "header_clock_svg", historyHeaderVisible: true },
    });
    const started = batchApi.startAppealBatch({ owner: "owner-diag", connectionIds: [connection.id], mode: "sync" });
    const done = await waitForBatch(started.id, "owner-diag");
    expect(done.accounts[0].status).toBe("error");
    expect(done.accounts[0].summary).toContain("500VU00001Le6baYAB");
    expect(done.accounts[0].summary).toContain("未触发历史抓包响应");
    expect(done.accounts[0].summary).toContain("same_process_frame");
  }, 15_000);
});
