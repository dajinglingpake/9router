import { createHash, randomUUID } from "node:crypto";
import { getProviderConnectionById, getSettings } from "@/lib/localDb";
import { refreshAndUpdateCredentials } from "@/lib/providerUsage";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { ensureOutboundProxyInitialized } from "@/lib/network/initOutboundProxy";
import { launchAppealBrowser, VIEWPORT } from "./browser.mjs";
import { saveAppealMessages } from "./history";
import { CLEAN_FOLLOWUP, MAX_APPEAL_BROWSERS, hasForbiddenAppealTerm } from "./policy";

export const IDLE_MS = 15 * 60_000;
export const DISCONNECTED_MS = 60_000;
const MAX_BROWSERS = MAX_APPEAL_BROWSERS;
export const DEFAULT_APPEAL_DRAFT = `I've been using GPT for a long time, and only recently started noticing what feels like a real drop in quality or intelligence.I've always trusted you guys to provide the level of service and quality users should be able to expect. I also genuinely believe that better collaboration between people and AI can help us do better work and, in some small way, make the world a better place.So, if there's any chance you can press the "back to normal effort/model" button on your side, I'd be incredibly grateful.`;
const state = globalThis.__nineRouterAccountAppeals ||= { sessions: new Map(), timer: null, slotWaiters: new Set(), slotReservations: 0 };
export const appealError = (message, status = 400) => Object.assign(new Error(message), { status, public: true });
export const ownerFor = token => createHash("sha256").update(token).digest("hex");
export const shouldExpire = (session, now) => now - session.lastSeen > DISCONNECTED_MS || now - session.lastInput > IDLE_MS;

async function flushHistory(session) {
  clearTimeout(session.historyTimer);
  session.historyTimer = null;
  if (session.historyWriting) { await session.historyWriting; return flushHistory(session); }
  const pending = [...session.historyPending.entries()];
  if (!pending.length) return;
  session.historyWriting = saveAppealMessages(session.connectionId, pending.map(([, message]) => message)).then(() => {
    for (const [key, message] of pending) if (session.historyPending.get(key) === message) session.historyPending.delete(key);
    session.historySavedAt = new Date().toISOString(); session.historyError = "";
  }).catch(() => { session.historyError = "客服对话保存失败，请检查存储后再关闭窗口。"; })
    .finally(() => { session.historyWriting = null; });
  await session.historyWriting;
  if (session.historyPending.size && session.status === "closed" && !session.historyError) return flushHistory(session);
  if (session.historyPending.size && !["closed", "error"].includes(session.status)) {
    session.historyTimer = setTimeout(() => flushHistory(session), session.historyError ? 5000 : 1000);
    session.historyTimer.unref();
  }
}

function recomputeHistoryCounts(session) {
  let total = 0;
  const threads = new Set([
    ...(session.historyLiveByThread?.keys() || []),
    ...(session.historySnapshotsByThread?.keys() || []),
  ]);
  for (const threadId of threads) {
    const snap = session.historySnapshotsByThread?.get(threadId);
    const liveMap = session.historyLiveByThread?.get(threadId);
    if (!snap) {
      total += liveMap?.size || 0;
      continue;
    }
    const baseIds = snap.full ? snap.ids : snap.partialIds;
    const baseCount = snap.full ? Math.max(snap.count, snap.ids.size) : snap.partialIds.size;
    let extraLive = 0;
    if (liveMap) {
      for (const [id, ts] of liveMap.entries()) {
        if (!baseIds.has(id) && ts >= snap.at) extraLive++;
      }
    }
    total += baseCount + extraLive;
  }
  session.historyCount = total;
}

function recordMessage(session, message) {
  const key = `${message.threadId}:${message.id}`;
  session.historyPending.set(key, message);
  session.historyLiveByThread ||= new Map();
  session.historySnapshotsByThread ||= new Map();
  session.historyThreadIds ||= new Set();
  session.historyUserIds ||= new Set();
  session.historySupportIds ||= new Set();
  session.historyLiveUserIds ||= new Set();
  if (message.threadId) session.historyThreadIds.add(message.threadId);
  if (message.kind === "snapshot") {
    session.historySnapshotCount = (session.historySnapshotCount || 0) + 1;
    const validMessages = Array.isArray(message.messages) ? message.messages.filter(m => m?.text) : [];
    const count = validMessages.length;
    if (count === 0) {
      session.historyEmptySnapshotCount = (session.historyEmptySnapshotCount || 0) + 1;
    } else {
      const snapAt = Number.isFinite(message.startedAt) ? message.startedAt : Date.now();
      const validIds = validMessages.map(m => m.id).filter(Boolean);
      const prev = session.historySnapshotsByThread.get(message.threadId);
      if (!prev) {
        session.historySnapshotsByThread.set(message.threadId, {
          full: !!message.full,
          at: snapAt,
          count,
          ids: message.full ? new Set(validIds) : new Set(),
          partialIds: message.full ? new Set() : new Set(validIds),
          partialPageKeys: new Set(message.full ? [] : [message.id]),
        });
      } else if (message.full) {
        // Ignore stale out-of-order full snapshots so counts never regress.
        if (!prev.full || snapAt >= prev.at) {
          const nextIds = new Set(validIds);
          if (!prev.full && prev.at > snapAt) {
            for (const id of prev.partialIds) nextIds.add(id);
          }
          session.historySnapshotsByThread.set(message.threadId, {
            full: true,
            at: snapAt,
            count: Math.max(count, nextIds.size),
            ids: nextIds,
            partialIds: new Set(),
            partialPageKeys: new Set(),
          });
        }
      } else if (!prev.partialPageKeys.has(message.id)) {
        prev.partialPageKeys.add(message.id);
        if (prev.full) {
          // Only merge newer/same-window paginated records into an authoritative full snapshot.
          if (snapAt >= prev.at) {
            for (const id of validIds) prev.ids.add(id);
            prev.count = Math.max(prev.count, prev.ids.size);
            prev.at = Math.max(prev.at, snapAt);
          }
        } else {
          // Accumulate distinct messages across paginated non-full pages instead of overwriting.
          for (const id of validIds) prev.partialIds.add(id);
          prev.count = prev.partialIds.size;
          prev.at = Math.max(prev.at, snapAt);
        }
      }
      for (const item of validMessages) {
        if (!item?.id) continue;
        const itemKey = `${message.threadId}:${item.id}`;
        session.historySeen.add(itemKey);
        if (item.role === "user") session.historyUserIds.add(itemKey);
        if (item.role === "support") session.historySupportIds.add(itemKey);
      }
      session.historyUserCount = session.historyUserIds.size;
      session.historySupportCount = session.historySupportIds.size;
    }
    recomputeHistoryCounts(session);
  } else {
    if (!session.historySeen.has(key)) {
      session.historySeen.add(key);
    }
    if (message.threadId && message.id) {
      let liveMap = session.historyLiveByThread.get(message.threadId);
      if (!liveMap) { liveMap = new Map(); session.historyLiveByThread.set(message.threadId, liveMap); }
      if (!liveMap.has(message.id)) liveMap.set(message.id, Date.now());
    }
    if (message.role === "user") {
      session.historyUserIds.add(key);
      session.historyLiveUserIds.add(key);
      session.historyUserCount = session.historyUserIds.size;
      session.historyLiveUserCount = session.historyLiveUserIds.size;
    } else if (message.role === "support") {
      session.historySupportIds.add(key);
      session.historySupportCount = session.historySupportIds.size;
    }
    recomputeHistoryCounts(session);
  }
  if (!session.historyTimer && !session.historyWriting) {
    session.historyTimer = setTimeout(() => { session.historyTimer = null; flushHistory(session); }, 500);
    session.historyTimer.unref();
  }
}

async function close(session, message = "申诉窗口已关闭。") {
  if (session.closing) return session.closing;
  session.status = "closed"; session.message = message; session.user = null;
  session.closing = (async () => { await session.starting; await session.browser?.close(); session.browser = null; await flushHistory(session); for (const wake of state.slotWaiters) wake(); })();
  return session.closing;
}

function initialize() {
  if (state.timer) return;
  state.timer = setInterval(() => {
    for (const [id, session] of state.sessions) if (shouldExpire(session, Date.now())) {
      state.sessions.delete(id);
      close(session, "申诉窗口已自动关闭，浏览器资源已释放。").catch(() => {});
    }
  }, 10000);
  state.timer.unref();
  process.once("exit", () => { for (const session of state.sessions.values()) if (session.browser?.pid) { try { process.kill(-session.browser.pid, "SIGKILL"); } catch { /* Already exited. */ } } });
}

function lookup(id, owner) {
  const session = state.sessions.get(id);
  if (!session || session.owner !== owner) throw appealError("申诉窗口已结束，请重新打开。", 404);
  session.lastSeen = Date.now();
  return session;
}

async function prepare(session, connection) {
  try {
    await ensureOutboundProxyInitialized();
    const config = await resolveConnectionProxyConfig(connection.providerSpecificData);
    if (config.vercelRelayUrl) throw appealError("申诉浏览器需要 HTTP 或 SOCKS 代理，暂不支持此账号的网页中继代理。", 400);
    const settings = await getSettings();
    const proxyUrl = config.connectionProxyEnabled ? config.connectionProxyUrl : settings.outboundProxyEnabled ? settings.outboundProxyUrl : null;
    if (config.strictProxy && !proxyUrl) throw appealError("此账号要求使用代理，但没有可用代理。", 400);
    const proxyOptions = { ...config, ...(proxyUrl ? { connectionProxyEnabled: true, connectionProxyUrl: proxyUrl } : {}), strictProxy: !!proxyUrl || config.strictProxy, signal: AbortSignal.timeout(20000) };
    const refreshed = await refreshAndUpdateCredentials(connection, false, proxyOptions);
    const token = refreshed.connection.accessToken;
    if (!connection.email) throw appealError("此账号未记录登录邮箱，请重新授权后再申诉。", 409);
    if (session.status === "closed") return;
    // Verify identity once, inside the isolated browser using the same account proxy.
    session.user = { email: connection.email, accessToken: token };
    const browser = await launchAppealBrowser({ proxyUrl, onMessage: message => recordMessage(session, message), onCaptureError: message => { session.historyCaptureError = message; }, onExit: () => {
      if (session.status !== "closed" && session.status !== "error") {
        session.status = "error"; session.message = "申诉浏览器已退出，请重新打开。"; session.user = null;
        session.browser?.close().catch(() => {});
        flushHistory(session);
      }
    } });
    session.browser = browser;
    if (session.status === "closed") { await browser.close(); session.browser = null; return; }
    await browser.navigate();
    session.status = "loading"; session.message = "正在加载帮助中心。如出现网页验证，请在窗口内完成。";
  } catch (error) {
    if (session.status === "closed") return;
    await session.browser?.close(); session.browser = null; session.user = null;
    session.status = "error";
    session.message = error.public || /^[\u4e00-\u9fff]/.test(error.message) ? error.message : "无法打开申诉窗口，请检查账号授权和代理连接后重试。";
  }
}

async function waitForSlot(signal) {
  if (signal?.aborted) throw appealError("批量申诉任务已停止。", 409);
  const deadline = Date.now() + 5 * 60_000;
  while ([...state.sessions.values()].filter(s => !["closed", "error"].includes(s.status)).length + state.slotReservations >= MAX_BROWSERS) {
    if (signal?.aborted) throw appealError("批量申诉任务已停止。", 409);
    if (Date.now() >= deadline) throw appealError("申诉浏览器排队超时，请稍后重试。", 409);
    await new Promise((resolve, reject) => {
      const wake = () => { state.slotWaiters.delete(wake); clearTimeout(timer); resolve(); };
      const timer = setTimeout(wake, 1000);
      state.slotWaiters.add(wake);
      signal?.addEventListener("abort", () => { state.slotWaiters.delete(wake); clearTimeout(timer); reject(appealError("批量申诉任务已停止。", 409)); }, { once: true });
    });
  }
  state.slotReservations++;
}

export async function startAppeal(connectionId, owner, requestId, options = {}) {
  initialize();
  if (typeof connectionId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(connectionId)) throw appealError("账号 ID 无效。");
  const connection = await getProviderConnectionById(connectionId);
  if (!connection || connection.provider !== "codex" || !connection.accessToken) throw appealError("请选择已授权的 Codex 账号。", 404);
  if (typeof requestId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(requestId)) throw appealError("启动请求 ID 无效。");
  const existing = [...state.sessions.values()].find(s => s.owner === owner && s.requestId === requestId && s.connectionId === connectionId);
  if (existing) return { id: existing.id, account: existing.account };
  // Reserve a slot before asynchronous startup, including disabled accounts.
  if ([...state.sessions.values()].filter(s => !["closed", "error"].includes(s.status)).length + state.slotReservations >= MAX_BROWSERS) {
    if (!options.waitForSlot) throw appealError("已有两个申诉窗口，请先关闭其中一个再打开。", 409);
    await waitForSlot(options.signal);
  }
  if (state.slotReservations) state.slotReservations--;
  const session = {
    id: randomUUID(), requestId, owner, account: connection.email || connection.name, connectionId,
    status: "starting", message: "正在验证账号并启动独立浏览器…", lastSeen: Date.now(), lastInput: Date.now(),
    browser: null, user: null, authenticating: false, capturing: null,
    historyPending: new Map(), historySeen: new Set(), historyCount: 0,
    historyLiveByThread: new Map(), historySnapshotsByThread: new Map(), historyThreadIds: new Set(),
    historyUserIds: new Set(), historySupportIds: new Set(), historyLiveUserIds: new Set(),
    historyUserCount: 0, historySupportCount: 0, historyLiveUserCount: 0, historySnapshotCount: 0, historyEmptySnapshotCount: 0,
  };
  state.sessions.set(session.id, session);
  session.starting = prepare(session, connection);
  return { id: session.id, account: session.account };
}

async function authenticate(session) {
  if (session.authenticating || !session.user || !session.browser || ["closed", "error"].includes(session.status) || Date.now() < (session.nextAuthAt || 0)) return;
  session.authenticating = true;
  try {
    const result = await session.browser.authenticate(session.user);
    if (["closed", "error"].includes(session.status)) return;
    if (result?.error) {
      if (result.retryable && (session.authFailures || 0) < 2) {
        session.authFailures = (session.authFailures || 0) + 1;
        const delay = session.authFailures * 5;
        session.nextAuthAt = Date.now() + delay * 1000;
        session.message = `${result.error} ${delay} 秒后自动重试（${session.authFailures}/2）。`;
        return;
      }
      await session.browser.close(); session.browser = null; session.user = null;
      session.status = "error"; session.message = result.error;
    } else if (result?.ready) { session.authFailures = 0; session.nextAuthAt = 0; session.status = "ready"; session.message = "账号已就绪，可在客服对话中自行填写并发送申诉。"; }
  } catch { /* A document can be replaced while navigating; retry on the next frame. */ }
  finally { session.authenticating = false; }
}

export async function appealFrame(id, owner, capture = true) {
  const session = lookup(id, owner);
  const result = () => ({ id, account: session.account, status: session.status, message: session.message, historySavedAt: session.historySavedAt || null, historyError: session.historyError || session.historyCaptureError || null, ...VIEWPORT });
  if (!session.browser || ["closed", "error"].includes(session.status)) return result();
  authenticate(session);
  if (!capture) return result();
  // One capture at a time even if the client reconnects or retries a slow frame.
  session.capturing ||= session.browser.screenshot().finally(() => { session.capturing = null; });
  try { return { ...result(), image: await session.capturing }; }
  catch { return result(); }
}

export function validateAppealAction(action) {
  if (!action || typeof action !== "object") throw appealError("操作无效。");
  if (action.type === "close") return;
  if (["fill_send", "dom_fill_send"].includes(action.type) && typeof action.text === "string" && action.text.trim() && action.text.length <= 20000) return;
  if (["escalate", "dom_escalate"].includes(action.type)) return;
  if (["auto", "auto_appeal", "dom_auto"].includes(action.type)) return;
  if (action.type === "sync") return;
  if (action.type === "text" && typeof action.text === "string" && action.text.trim() && action.text.length <= 20000) return;
  const point = Number.isFinite(action.x) && Number.isFinite(action.y) && action.x >= 0 && action.y >= 0 && action.x < VIEWPORT.width && action.y < VIEWPORT.height;
  if (action.type === "click" && point) return;
  if (action.type === "wheel" && point && Number.isFinite(action.deltaY) && Math.abs(action.deltaY) <= 2000) return;
  if (action.type === "key" && ["Enter", "Backspace", "Delete", "Tab", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(action.key)) return;
  throw appealError("操作无效。");
}

export async function appealAction(id, owner, action) {
  validateAppealAction(action);
  const session = lookup(id, owner);
  if (action.type === "close") { await close(session); state.sessions.delete(id); return { closed: true, historyError: session.historyError || session.historyCaptureError || null, historySavedAt: session.historySavedAt || null }; }
  if (!session.browser || ["closed", "error"].includes(session.status)) throw appealError("申诉浏览器尚未就绪。", 409);
  session.lastInput = Date.now();
  const browser = session.browser;
  if (["fill_send", "dom_fill_send", "escalate", "dom_escalate", "auto", "auto_appeal", "dom_auto", "sync"].includes(action.type)) {
    if (session.status !== "ready") throw appealError("请等待所选账号登录完成。", 409);
    session.lastInput = Date.now();
    const type = action.type === "sync" ? "sync"
      : ["fill_send", "dom_fill_send"].includes(action.type) ? "fill_send"
      : ["escalate", "dom_escalate"].includes(action.type) ? "escalate" : "auto";
    const draft = typeof action.draft === "string" && action.draft.trim() ? action.draft : DEFAULT_APPEAL_DRAFT;
    if (type !== "sync" && (hasForbiddenAppealTerm(type === "fill_send" ? action.text : draft) || hasForbiddenAppealTerm(CLEAN_FOLLOWUP))) throw appealError("申诉文案包含不允许的敏感词，已停止发送。", 400);
    const preferredThreadIds = Array.isArray(action.preferredThreadIds) ? action.preferredThreadIds.filter(item => typeof item === "string" && /^[a-zA-Z0-9_-]{1,200}$/.test(item)).slice(0, 10) : [];
    const input = type === "sync"
      ? { type, preferredThreadIds }
      : type === "fill_send" ? { type, text: action.text, preferredThreadIds }
      : type === "escalate" ? { type }
      : { type, draft, followup: CLEAN_FOLLOWUP, replyTimeoutMs: 90_000, preferredThreadIds };
    if (typeof browser.domAction !== "function") throw appealError("当前申诉浏览器不支持 DOM 自动操作。", 409);
    let result;
    const heartbeat = setInterval(() => { session.lastSeen = Date.now(); session.lastInput = Date.now(); }, 10_000);
    heartbeat.unref?.();
    try { result = await browser.domAction(input); }
    catch (error) { throw appealError(error.message || "客服页面操作失败，请人工处理。", 502); }
    finally { clearInterval(heartbeat); }
    if (!result?.ok) {
      await flushHistory(session);
      session.lastActionResult = {
        ok: false,
        stage: result?.stage || type,
        code: result?.code || null,
        execTarget: result?.execTarget || null,
        diagnostics: result?.diagnostics || null,
        openedThreads: Array.isArray(result?.openedThreads) ? result.openedThreads : [],
        skippedBlankThreads: Array.isArray(result?.skippedBlankThreads) ? result.skippedBlankThreads : [],
      };
      if (result?.code === "manual_intervention" || (type === "auto" && ["timeout", "not_found", "not_verified"].includes(result?.code))) {
        await close(session, result.reason || "客服页面操作失败，请人工处理。");
      } else session.message = result?.reason;
      const err = appealError(result?.reason || "客服页面操作失败，请人工处理。", result?.code === "timeout" ? 504 : 409);
      err.stage = result?.stage || null;
      err.diagnostics = result?.diagnostics || null;
      throw err;
    }
    await flushHistory(session);
    const summary = {
      ok: true,
      stage: result.stage || type,
      execTarget: result.execTarget || result.diagnostics?.execTarget || null,
      diagnostics: result.diagnostics || null,
      enteredVia: result.enteredVia || null,
      method: result.method || null,
      verified: result.verified ?? null,
      threadId: result.threadId || null,
      openedThreads: Array.isArray(result.openedThreads) ? result.openedThreads : [],
      skippedBlankThreads: Array.isArray(result.skippedBlankThreads) ? result.skippedBlankThreads : [],
      candidateCount: result.candidateCount ?? null,
      messageCount: session.historyCount || 0,
      userMessageCount: session.historyUserCount || 0,
      liveUserMessageCount: session.historyLiveUserCount || 0,
      snapshotCount: session.historySnapshotCount || 0,
      emptySnapshotCount: session.historyEmptySnapshotCount || 0,
      historySavedAt: session.historySavedAt || null,
      historyError: session.historyError || session.historyCaptureError || null,
    };
    session.lastActionResult = summary;
    session.message = type === "sync"
      ? (summary.messageCount > 0 ? `已同步最新客服回复（${summary.messageCount} 条）。` : "未捕获到客服对话，请人工检查。")
      : type === "auto" ? "自动申诉/跟进已完成，正在同步客服对话。"
      : type === "escalate" ? "已点击转人工，正在同步客服对话。"
      : "申诉文案已发送，正在同步客服对话。";
    return summary;
  }
  if (action.type === "text") {
    if (session.status !== "ready") throw appealError("请等待所选账号登录完成。", 409);
    const focused = await browser.evaluate(`(async()=>{const c=document.querySelector('openai-chatkit');if(!c?.focusComposer)return false;await c.focusComposer();return true;})()`);
    if (!focused) throw appealError("请先在窗口右下角打开客服对话。", 409);
    await browser.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65 });
    await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65 });
    await browser.send("Input.insertText", { text: action.text });
  } else if (action.type === "click") {
    await browser.send("Input.dispatchMouseEvent", { type: "mousePressed", x: action.x, y: action.y, button: "left", clickCount: 1 });
    await browser.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: action.x, y: action.y, button: "left", clickCount: 1 });
  } else if (action.type === "wheel") {
    await browser.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: action.x, y: action.y, deltaX: 0, deltaY: action.deltaY });
  } else if (action.type === "key") {
    const codes = { Enter: 13, Backspace: 8, Delete: 46, Tab: 9, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35 };
    const key = { key: action.key, code: action.key, windowsVirtualKeyCode: codes[action.key] };
    await browser.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...key });
    await browser.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
  }
  return { ok: true };
}
