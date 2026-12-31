import { randomUUID } from "node:crypto";
import { startAppeal, appealAction, appealFrame } from "./sessions";
import { listAppealHistory } from "./history";

const MAX_WORKERS = 2;
const state = globalThis.__nineRouterAppealBatches ||= { tasks: new Map() };

const accountState = (id, account) => ({ id, account: account || id, status: "queued", stage: "排队中", messageCount: 0, summary: "" });

function snapshot(task) {
  return { id: task.id, mode: task.mode, status: task.status, createdAt: task.createdAt, accounts: [...task.accounts.values()] };
}

function scheduleCleanup(task) {
  clearTimeout(task.cleanupTimer);
  task.cleanupTimer = setTimeout(() => state.tasks.delete(task.id), 30 * 60_000);
  task.cleanupTimer.unref?.();
}

async function runOne(task, item) {
  if (task.cancelled) { item.status = "stopped"; item.stage = "已停止"; return; }
  const owner = `batch:${task.id}`;
  let session;
  item.status = "running"; item.stage = "启动隔离浏览器";
  try {
    session = await startAppeal(item.id, owner, `${task.id}-${item.id}`, { waitForSlot: true, signal: task.abort.signal });
    item.account = session.account || item.account;
    const live = globalThis.__nineRouterAccountAppeals?.sessions.get(session.id);
    if (live?.starting) await live.starting;
    if (task.cancelled) { item.status = "stopped"; item.stage = "已停止"; return; }
    item.stage = "等待客服身份";
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      if (task.cancelled) { item.status = "stopped"; item.stage = "已停止"; return; }
      const frame = await appealFrame(session.id, owner, false);
      if (frame.status === "ready") break;
      if (["error", "closed"].includes(frame.status)) throw new Error(frame.message || "申诉浏览器启动失败。");
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    const ready = globalThis.__nineRouterAccountAppeals?.sessions.get(session.id)?.status === "ready";
    if (!ready) throw new Error("等待客服页面超时。");
    item.stage = task.mode === "sync" ? "同步最新客服回复" : "自动申诉/跟进";
    let preferredThreadIds = [];
    const baselineCounts = new Map();
    try {
      const history = await listAppealHistory(item.id);
      for (const row of history?.items || []) {
        if (!row?.id) continue;
        preferredThreadIds.push(row.id);
        if (Number.isFinite(row.messageCount)) baselineCounts.set(row.id, row.messageCount);
      }
      preferredThreadIds = preferredThreadIds.slice(0, 10);
    } catch { /* History lookup is best-effort. */ }
    let actionResult = null;
    if (task.mode === "smart") {
      actionResult = await appealAction(session.id, owner, { type: "auto_appeal", draft: task.draft, preferredThreadIds });
      let stable = 0, previous = -1;
      const waitDeadline = Date.now() + 4_000;
      while (Date.now() < waitDeadline && stable < 3 && !task.cancelled) {
        const liveNow = globalThis.__nineRouterAccountAppeals?.sessions.get(session.id);
        const count = liveNow?.historyCount || 0;
        if (count > 0 && count === previous) stable++;
        else if (count !== previous) { previous = count; stable = 0; }
        await new Promise(resolve => setTimeout(resolve, 400));
      }
    } else {
      actionResult = await appealAction(session.id, owner, { type: "sync", preferredThreadIds });
      let stable = 0, previous = -1;
      const syncDeadline = Date.now() + 8_000;
      while (Date.now() < syncDeadline && stable < 3 && !task.cancelled) {
        const liveNow = globalThis.__nineRouterAccountAppeals?.sessions.get(session.id);
        const count = liveNow?.historyCount || 0;
        if (count > 0 && count === previous) stable++;
        else if (count !== previous) { previous = count; stable = 0; }
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
    const liveSession = globalThis.__nineRouterAccountAppeals?.sessions.get(session.id);
    const historyError = liveSession?.historyError || liveSession?.historyCaptureError || actionResult?.historyError || "";
    item.messageCount = liveSession?.historyCount || actionResult?.messageCount || session.historyCount || 0;
    const snapshotCount = liveSession?.historySnapshotCount || actionResult?.snapshotCount || 0;
    const emptySnapshotCount = liveSession?.historyEmptySnapshotCount || actionResult?.emptySnapshotCount || 0;
    const skippedBlankCount = actionResult?.skippedBlankThreads?.length || 0;
    if (task.cancelled) { item.status = "stopped"; item.stage = "已停止"; return; }
    if (historyError) {
      throw Object.assign(new Error(historyError), { public: true });
    }
    if (task.mode === "sync") {
      if (item.messageCount <= 0) {
        const diag = actionResult?.diagnostics || liveSession?.lastActionResult?.diagnostics || null;
        const stage = actionResult?.stage || liveSession?.lastActionResult?.stage || null;
        const openedThreads = actionResult?.openedThreads || liveSession?.lastActionResult?.openedThreads || [];
        const execTarget = actionResult?.execTarget || diag?.execTarget || "unknown";
        const clickedCount = openedThreads.length;
        const firstClicked = openedThreads[0];
        const btnInfo = Array.isArray(diag?.buttons) && diag.buttons.length
          ? `buttons=${diag.buttons.slice(0, 6).map(b => `${b.aria || b.title || b.testId || b.text || (b.svg ? "svg-icon" : b.tag)}`).join(",")}`
          : "buttons=none";
        const detail = emptySnapshotCount > 0
          ? `已打开 ${clickedCount || 1} 项工单但服务端返回空对话（snapshots=${snapshotCount}, empty=${emptySnapshotCount}, exec=${execTarget}）`
          : skippedBlankCount > 0 && clickedCount === skippedBlankCount
          ? `检测到 ${skippedBlankCount} 条空白工单且未获取到有效消息（exec=${execTarget}）`
          : clickedCount > 0 && snapshotCount === 0
          ? `已点击第 1/${clickedCount} 项（threadId=${firstClicked?.threadId || "unknown"}，label=${(firstClicked?.label || "").slice(0, 40)}），但未触发历史抓包响应（snapshots=0, exec=${execTarget}）`
          : stage === "history_button_not_found"
          ? `未找到时钟/历史按钮（exec=${execTarget}, ${btnInfo}）`
          : stage === "history_open_failed"
          ? `已点击历史按钮（method=${diag?.historyBtnMethod || "unknown"}），但未打开 Chat history 列表（exec=${execTarget}, ${btnInfo}）`
          : stage === "history_list_no_candidates"
          ? `历史列表已打开（groups=${(diag?.groupHeaders || []).join("/") || "none"}），但未识别到可点击条目（exec=${execTarget}, ${btnInfo}）`
          : stage === "sync_empty"
          ? `历史列表为空或未找到开放工单（exec=${execTarget}, histBtn=${diag?.historyBtnFound ? diag.historyBtnMethod : "no"}, histHdr=${diag?.historyHeaderVisible ? "yes" : "no"}, ${btnInfo}）`
          : snapshotCount === 0
          ? `未捕获到 ChatKit 历史响应（stage=${stage || "unknown"}, exec=${execTarget}, histBtn=${diag?.historyBtnFound ? diag.historyBtnMethod : "no"}, histHdr=${diag?.historyHeaderVisible ? "yes" : "no"}, candidates=${actionResult?.candidateCount ?? diag?.openThreadCount ?? "?"}, ${btnInfo}）`
          : `同步完成但消息数为 0（stage=${stage || "unknown"}, snapshots=${snapshotCount}, exec=${execTarget}）`;
        throw Object.assign(new Error(`同步未获取到任何客服消息：${detail}。`), { public: true });
      }
      item.status = "success"; item.stage = "已完成";
      item.summary = `已同步最新客服回复（${item.messageCount} 条）`;
    } else {
      const liveUserCount = liveSession?.historyLiveUserCount || actionResult?.liveUserMessageCount || 0;
      const enteredExisting = ["existing_thread", "duplicate"].includes(actionResult?.enteredVia);
      const baselineForThread = actionResult?.threadId ? (baselineCounts.get(actionResult.threadId) || 0) : 0;
      if (item.messageCount <= 0) {
        const reason = actionResult?.verified
          ? "页面已出现发送气泡，但未捕获到任何 ChatKit 历史/消息回执（messageCount=0），请人工复核。"
          : "未确认消息发送成功且未捕获到客服对话（messageCount=0），已拦截假成功，请人工核查。";
        throw Object.assign(new Error(reason), { public: true });
      }
      if (enteredExisting && baselineForThread > 0 && item.messageCount <= baselineForThread && liveUserCount <= 0) {
        throw Object.assign(
          new Error(`已进入旧工单 ${actionResult.threadId}，但未检测到新增消息增量（baseline=${baselineForThread}, current=${item.messageCount}, liveUserAdded=${liveUserCount}），已拦截假成功，请人工核查。`),
          { public: true }
        );
      }
      item.status = "success"; item.stage = "已完成";
      const deltaSuffix = enteredExisting && baselineForThread > 0 ? `，增量 +${Math.max(liveUserCount, item.messageCount - baselineForThread)}` : "";
      const threadSuffix = actionResult?.threadId ? `（工单 ${actionResult.threadId}，${item.messageCount} 条${deltaSuffix}）` : `（${item.messageCount} 条）`;
      item.summary = `${liveSession?.message || "自动申诉/跟进完成"}${threadSuffix}`;
    }
    console.info("[ACCOUNT_APPEAL_BATCH]", JSON.stringify({
      taskId: task.id, connectionId: item.id, account: item.account, mode: task.mode,
      status: item.status, stage: item.stage, messageCount: item.messageCount,
      enteredVia: actionResult?.enteredVia || null, method: actionResult?.method || null,
      verified: actionResult?.verified ?? null, threadId: actionResult?.threadId || null,
      snapshotCount, emptySnapshotCount, skippedBlankCount, summary: item.summary,
    }));
  } catch (error) {
    item.status = task.cancelled ? "stopped" : "error"; item.stage = task.cancelled ? "已停止" : "需人工介入";
    item.summary = error.public ? error.message : "自动申诉失败，请人工处理。";
    if (!task.cancelled) {
      const liveForLog = session ? globalThis.__nineRouterAccountAppeals?.sessions.get(session.id) : null;
      const last = liveForLog?.lastActionResult || null;
      const diag = error?.diagnostics || last?.diagnostics || null;
      const sanitizedDiag = diag ? {
        execTarget: diag.execTarget || last?.execTarget || null,
        view: diag.view || null,
        hasShadowRoot: diag.hasShadowRoot ?? null,
        openShadowRoots: diag.openShadowRoots ?? diag.openShadowRootCount ?? null,
        closedShadowRoots: diag.closedShadowRoots ?? null,
        hasCrossOriginIframe: diag.hasCrossOriginIframe ?? null,
        iframeOrigin: diag.iframeOrigin || null,
        readyState: diag.readyState || null,
        domElementCount: diag.domElementCount ?? null,
        bodyTextLen: diag.bodyTextLen ?? null,
        enumeratedFrames: Array.isArray(diag.enumeratedFrames) ? diag.enumeratedFrames.slice(0, 8) : undefined,
        frameErrors: Array.isArray(diag.frameErrors) ? diag.frameErrors.slice(0, 6) : undefined,
        historyBtnFound: diag.historyBtnFound ?? null,
        historyBtnMethod: diag.historyBtnMethod || null,
        historyHeaderVisible: diag.historyHeaderVisible ?? null,
        groupHeaders: Array.isArray(diag.groupHeaders) ? diag.groupHeaders : [],
        openThreadCount: diag.openThreadCount ?? null,
        closedThreadCount: diag.closedThreadCount ?? null,
        buttons: Array.isArray(diag.buttons) ? diag.buttons.slice(0, 8) : undefined,
      } : null;
      console.warn("[ACCOUNT_APPEAL_BATCH]", JSON.stringify({
        taskId: task.id, account: item.account, mode: task.mode, stage: item.stage,
        actionStage: error?.stage || last?.stage || null,
        openedThreads: Array.isArray(last?.openedThreads) ? last.openedThreads.slice(0, 5) : undefined,
        diagnostics: sanitizedDiag,
        summary: item.summary,
      }));
    }
  } finally {
    if (session) {
      try { await appealAction(session.id, owner, { type: "close" }); } catch { /* Session cleanup is best effort. */ }
    }
  }
}

async function worker(task) {
  while (!task.cancelled) {
    const item = [...task.accounts.values()].find(account => account.status === "queued");
    if (!item) break;
    await runOne(task, item);
  }
  if ([...task.accounts.values()].every(account => ["success", "error", "stopped"].includes(account.status))) { task.status = task.cancelled ? "stopped" : "completed"; scheduleCleanup(task); }
}

export function startAppealBatch({ owner, connectionIds, mode = "smart", draft = null }) {
  if (!Array.isArray(connectionIds) || !connectionIds.length || connectionIds.length > 50) throw Object.assign(new Error("请选择 1 至 50 个 Codex 账号。"), { status: 400, public: true });
  if (!["smart", "sync"].includes(mode)) throw Object.assign(new Error("申诉模式无效。"), { status: 400, public: true });
  const id = randomUUID();
  const task = { id, owner, mode, draft, createdAt: new Date().toISOString(), status: "running", cancelled: false, abort: new AbortController(), accounts: new Map(connectionIds.map(connectionId => [connectionId, accountState(connectionId)])) };
  state.tasks.set(id, task);
  for (let i = 0; i < MAX_WORKERS; i++) worker(task).catch(() => {});
  return snapshot(task);
}

export function getAppealBatch(id, owner) {
  const task = state.tasks.get(id);
  if (!task || task.owner !== owner) throw Object.assign(new Error("批量申诉任务不存在。"), { status: 404, public: true });
  return snapshot(task);
}

export async function stopAppealBatch(id, owner) {
  const task = state.tasks.get(id);
  if (!task || task.owner !== owner) throw Object.assign(new Error("批量申诉任务不存在。"), { status: 404, public: true });
  task.cancelled = true; task.status = "stopped"; task.abort.abort();
  scheduleCleanup(task);
  for (const session of globalThis.__nineRouterAccountAppeals?.sessions.values() || []) {
    if (session.owner === `batch:${task.id}`) { try { await appealAction(session.id, session.owner, { type: "close" }); } catch { /* Already closed. */ } }
  }
  for (const item of task.accounts.values()) if (["queued", "running"].includes(item.status)) { item.status = "stopped"; item.stage = "已停止"; }
  return snapshot(task);
}
