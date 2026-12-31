import { randomUUID } from "node:crypto";
import { startAppeal, appealAction, appealFrame } from "./sessions";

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
    if (task.mode === "smart") await appealAction(session.id, owner, { type: "auto_appeal", draft: task.draft });
    else {
      let stable = 0, previous = -1;
      const syncDeadline = Date.now() + 15_000;
      while (Date.now() < syncDeadline && stable < 3 && !task.cancelled) {
        const count = globalThis.__nineRouterAccountAppeals?.sessions.get(session.id)?.historyCount || 0;
        if (count === previous) stable++; else { previous = count; stable = 0; }
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
    const liveSession = globalThis.__nineRouterAccountAppeals?.sessions.get(session.id);
    item.messageCount = liveSession?.historyCount || session.historyCount || 0;
    if (task.cancelled) { item.status = "stopped"; item.stage = "已停止"; return; }
    item.status = "success"; item.stage = "已完成"; item.summary = task.mode === "sync" ? `已同步最新客服回复（${item.messageCount} 条）` : (liveSession?.message || "自动申诉/跟进完成");
  } catch (error) {
    item.status = task.cancelled ? "stopped" : "error"; item.stage = task.cancelled ? "已停止" : "需人工介入";
    item.summary = error.public ? error.message : "自动申诉失败，请人工处理。";
    if (!task.cancelled) {
      console.warn("[ACCOUNT_APPEAL_BATCH]", JSON.stringify({ taskId: task.id, account: item.account, mode: task.mode, stage: item.stage, summary: item.summary }));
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
