import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { installAppealCapture, createAppealCollector } from "./capture.mjs";

export const HELP_URL = "https://help.openai.com/zh-hans-cn";
export const VIEWPORT = { width: 1280, height: 900 };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function sanitizeDiagUrl(raw) {
  const str = String(raw || "").trim();
  if (!str) return "";
  try {
    const u = new URL(str);
    return `${u.origin}${u.pathname}`;
  } catch {
    return str
      .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@?#\s]+@/i, "$1")
      .split(/[?#]/)[0]
      .slice(0, 120);
  }
}

function sanitizeDiagError(err) {
  const raw = typeof err === "string" ? err : String(err?.message || err || "");
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/Basic\s+[A-Za-z0-9+/=]+/gi, "Basic [redacted]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s"'<>]+@/gi, "$1")
    .replace(/(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token)\s*:\s*[^\r\n;,}]+/gi, "$1: [redacted]")
    .replace(/("(?:access_?token|refresh_?token|id_?token|api_?key|authorization|cookie|set-cookie|secret|password|session(?:_?id)?|token)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"')
    .replace(/(cookie|token|authorization|secret|password|session|code)=([^&\s;"']+)/gi, "$1=[redacted]")
    .replace(/https?:\/\/[^\s"'<>?#]+[?#][^\s"'<>)]*/gi, match => sanitizeDiagUrl(match))
    .replace(/[?#][^\s"'<>)]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

function isChallengeFrameUrl(raw) {
  return /challenges\.cloudflare\.com|recaptcha|hcaptcha|turnstile/i.test(String(raw || ""));
}

function walkPiercedDom(node, stats, currentFrameId = null) {
  if (!node || typeof node !== "object") return;
  stats.nodeCount++;
  const name = String(node.nodeName || "").toUpperCase();
  if (name === "OPENAI-CHATKIT") {
    stats.hasChatKit = true;
    stats.chatKitBackendNodeId = node.backendNodeId || stats.chatKitBackendNodeId;
  }
  if (name === "IFRAME") {
    const attrs = Array.isArray(node.attributes) ? node.attributes : [];
    let src = "";
    for (let i = 0; i + 1 < attrs.length; i += 2) {
      if (String(attrs[i]).toLowerCase() === "src") { src = String(attrs[i + 1] || ""); break; }
    }
    const isChallenge = isChallengeFrameUrl(src);
    if (src && src !== "about:blank") {
      const sanitized = sanitizeDiagUrl(src);
      stats.iframeCount++;
      if (isChallenge) stats.challengeIframeCount++;
      if (stats.iframeUrls.length < 12) stats.iframeUrls.push(sanitized);
      if (!isChallenge && node.frameId && stats.iframeEntries.length < 12) {
        stats.iframeEntries.push({ frameId: node.frameId, url: src, sanitizedUrl: sanitized });
      }
      if (!isChallenge && !stats.firstIframeSrc) {
        stats.firstIframeSrc = src;
        stats.firstIframeOrigin = (() => { try { return new URL(src, "https://help.openai.com").origin; } catch { return ""; } })();
      }
    }
    // Never descend into challenge iframe contentDocuments.
    if (!isChallenge && node.contentDocument) {
      walkPiercedDom(node.contentDocument, stats, node.frameId || "__subframe__");
    }
  }
  if (Array.isArray(node.shadowRoots)) {
    for (const sr of node.shadowRoots) {
      const type = String(sr?.shadowRootType || "").toLowerCase();
      if (type === "closed") {
        stats.closedShadowRoots++;
        if (sr?.backendNodeId && stats.closedShadowEntries.length < 8) {
          stats.closedShadowEntries.push({ backendNodeId: sr.backendNodeId, frameId: currentFrameId });
        }
        if (sr?.backendNodeId && currentFrameId === null && stats.closedShadowBackendNodeIds.length < 8) {
          stats.closedShadowBackendNodeIds.push(sr.backendNodeId);
        }
      } else {
        stats.openShadowRoots++;
      }
      walkPiercedDom(sr, stats, currentFrameId);
    }
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) walkPiercedDom(child, stats, currentFrameId);
  }
}

async function probeDomTreeViaCdp(send, targetSessionId) {
  const stats = {
    ok: false,
    nodeCount: 0,
    hasChatKit: false,
    chatKitBackendNodeId: null,
    openShadowRoots: 0,
    closedShadowRoots: 0,
    closedShadowBackendNodeIds: [],
    closedShadowEntries: [],
    iframeCount: 0,
    challengeIframeCount: 0,
    iframeUrls: [],
    iframeEntries: [],
    firstIframeSrc: "",
    firstIframeOrigin: "",
    error: null,
  };
  if (typeof send !== "function") return stats;
  try {
    try { await send("DOM.enable", {}, targetSessionId, 5_000); } catch { /* Optional if already enabled. */ }
    const docRes = await send("DOM.getDocument", { depth: -1, pierce: true }, targetSessionId, 10_000);
    if (docRes?.root) {
      stats.ok = true;
      walkPiercedDom(docRes.root, stats, null);
    }
  } catch (err) {
    stats.error = sanitizeDiagError(err);
  }
  return stats;
}

function summarizeProbeStats(stats) {
  if (!stats?.ok && !stats?.error) return null;
  return {
    nodeCount: stats.nodeCount || 0,
    hasChatKit: !!stats.hasChatKit,
    openShadowRoots: stats.openShadowRoots || 0,
    closedShadowRoots: stats.closedShadowRoots || 0,
    iframeCount: stats.iframeCount || 0,
    iframeUrls: Array.isArray(stats.iframeUrls) ? stats.iframeUrls.slice(0, 8) : [],
    error: stats.error || null,
  };
}

// This function is serialized and evaluated inside the isolated Help Center page.
// It intentionally uses visible DOM controls only and stops on security gates.
export async function inspectAppealPage(options = {}) {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const getBox = node => {
    try { return typeof node?.getBoundingClientRect === "function" ? node.getBoundingClientRect() : null; }
    catch { return null; }
  };
  const isVisible = node => {
    if (!node || node.nodeType !== 1) return false;
    const view = node.ownerDocument?.defaultView || (typeof window !== "undefined" ? window : null);
    const cs = typeof view?.getComputedStyle === "function" ? view.getComputedStyle
      : typeof getComputedStyle === "function" ? getComputedStyle : null;
    if (cs) {
      const style = cs(node);
      if (style && (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")) return false;
    }
    const box = getBox(node);
    if (box && (box.width <= 0 || box.height <= 0)) return false;
    return true;
  };
  const safeUrl = raw => {
    try { const u = new URL(String(raw || "")); return `${u.origin}${u.pathname}`; }
    catch { return String(raw || "").split(/[?#]/)[0]; }
  };
  const labelPartsOf = node => {
    const raw = [node?.innerText, node?.textContent, node?.getAttribute?.("aria-label"), node?.getAttribute?.("title")];
    const seen = new Set(), out = [];
    for (const part of raw) {
      const trimmed = typeof part === "string" ? part.trim() : "";
      if (trimmed && !seen.has(trimmed)) { seen.add(trimmed); out.push(trimmed); }
    }
    return out;
  };
  const matchesAnyLabel = (node, patterns) => labelPartsOf(node).some(part => patterns.some(p => p.test(part)));
  const collectAll = (scope = document) => {
    const result = [], seen = new Set(), visit = root => {
      if (!root || seen.has(root)) return;
      seen.add(root);
      if (root.shadowRoot) visit(root.shadowRoot);
      for (const node of root.querySelectorAll?.("*") || []) {
        result.push(node);
        if (node.shadowRoot) visit(node.shadowRoot);
        if (node.tagName === "IFRAME") {
          try { if (node.contentDocument) visit(node.contentDocument); } catch { /* Cross-origin frames are inspected via CDP targets. */ }
        }
      }
    };
    visit(scope);
    return result;
  };
  const collectText = (scope = document) => {
    const chunks = new Set([scope === document ? (document.body?.innerText || document.body?.textContent || "") : (scope?.innerText || scope?.textContent || "")]);
    if (scope?.shadowRoot) chunks.add(scope.shadowRoot.textContent || "");
    for (const node of collectAll(scope)) {
      if (node.shadowRoot) chunks.add(node.shadowRoot.textContent || "");
      if (node.tagName === "IFRAME") {
        try { chunks.add(node.contentDocument?.body?.innerText || ""); } catch { /* Cross-origin frame. */ }
      }
    }
    return [...chunks].join(" ").slice(0, 500_000);
  };
  const findLauncher = () => {
    const direct = document.querySelector?.('button[aria-label="打开对话"], button[aria-label="Open chat"], button[aria-label="Open support chat"], button[aria-label="打开客服对话"]');
    if (direct && isVisible(direct)) return direct;
    const launcherPattern = /^(打开对话|open\s+chat|打开客服|打开客服对话|open\s+support(?:\s+chat)?|support\s+chat|chat\s+with\s+us|联系客服|在线客服|help\s+chat)$/i;
    const candidates = [...(document.querySelectorAll?.("button, [role='button']") || [])].filter(isVisible);
    return candidates.find(node => {
      const parts = labelPartsOf(node);
      if (parts.some(p => /close|minimize|关闭|最小化|收起|search|搜索/i.test(p))) return false;
      return matchesAnyLabel(node, [launcherPattern]);
    }) || null;
  };
  const hasVisibleChallengeFrame = () => [...(document.querySelectorAll?.("iframe") || [])].some(frame => {
    const src = String(frame.getAttribute?.("src") || frame.src || "");
    return /challenges\.cloudflare\.com|recaptcha|hcaptcha|turnstile/i.test(src) && isVisible(frame);
  });
  const hostname = typeof location !== "undefined" ? String(location.hostname || "") : "";
  const href = typeof location !== "undefined" ? String(location.href || "") : "";
  const sanitizedHref = safeUrl(href);
  if (/^(auth|login)\.openai\.com$/i.test(hostname) || /\/(?:auth\/)?login\b/i.test(href)) {
    return {
      ok: false, code: "manual_intervention", stage: "login_expired",
      reason: `检测到登录失效或跳转到登录页（stage=login_expired；host=${hostname || "unknown"}），请人工处理。`,
      url: sanitizedHref,
    };
  }
  const hostText = collectText(document);
  const captchaPattern = /captcha|verify\s+you\s+are\s+human|confirm\s+you\s+are\s+human|验证你是人类|确认你是人类|完成人机验证|人机校验/i;
  if (captchaPattern.test(hostText)) {
    return {
      ok: false, code: "manual_intervention", stage: "security_gate",
      reason: "检测到人机校验（stage=security_gate），请人工处理。",
      url: sanitizedHref,
    };
  }
  if (hasVisibleChallengeFrame()) {
    return {
      ok: false, code: "manual_intervention", stage: "security_gate",
      reason: "检测到页面存在人机校验框架（stage=security_gate），请人工处理。",
      url: sanitizedHref,
    };
  }
  if (/UH OH[.,]\s*SOMETHING WENT WRONG|糟糕[，,]\s*出现问题/i.test(hostText.slice(0, 300))) {
    return {
      ok: false, code: "not_ready", stage: "help_error_page",
      reason: "帮助中心页面加载失败（stage=help_error_page），请重新打开申诉窗口。",
      url: sanitizedHref,
    };
  }
  let chat = document.querySelector?.("openai-chatkit") || null;
  let triggerClicked = false;
  const expandTimeoutMs = Math.max(0, Math.min(20_000, Number(options.expandTimeoutMs ?? 0)));
  const deadline = Date.now() + expandTimeoutMs;
  while ((!chat || !isVisible(chat)) && Date.now() <= deadline) {
    const launcher = findLauncher();
    if (launcher && !triggerClicked) {
      launcher.click?.();
      triggerClicked = true;
      if (typeof window !== "undefined") {
        window.__nineRouterAppealChatOpened = true;
        window.__nineRouterAppealChatOpenAt = Date.now();
        window.__nineRouterAppealChatOpenAttempts = Number(window.__nineRouterAppealChatOpenAttempts || 0) + 1;
      }
    }
    chat = document.querySelector?.("openai-chatkit") || null;
    if (chat && isVisible(chat)) break;
    if (Date.now() >= deadline) break;
    await wait(250);
  }
  const chatVisible = !!(chat && isVisible(chat));
  let iframe = null;
  let iframeSameOrigin = false;
  let iframeSrc = "";
  const inspectChatContent = () => {
    if (!chat) return { hasAnyContent: false, iframe: null, iframeSameOrigin: false, iframeSrc: "", openShadowRootCount: 0, iframeCount: 0 };
    const chatNodes = collectAll(chat);
    const openShadowRootCount = (chat.shadowRoot ? 1 : 0) + chatNodes.filter(node => !!node.shadowRoot).length;
    const allFrames = chatNodes.filter(node => node.tagName === "IFRAME");
    const foundFrame = allFrames.find(node => !/challenges\.cloudflare\.com|recaptcha|hcaptcha|turnstile/i.test(String(node.getAttribute?.("src") || node.src || ""))) || allFrames[0] || null;
    let sameOrigin = false, src = "", sameOriginReady = false;
    if (foundFrame) {
      src = String(foundFrame.getAttribute?.("src") || foundFrame.src || "");
      try {
        const doc = foundFrame.contentDocument;
        sameOrigin = !!doc;
        if (sameOrigin) {
          const textLen = String(doc.body?.innerText || doc.body?.textContent || "").trim().length;
          sameOriginReady = (doc.readyState === "complete" && textLen > 0) || !!doc.querySelector?.("textarea,button,[role='button'],[contenteditable='true'],[contenteditable=''],[data-thread-id]");
        }
      } catch { sameOrigin = false; }
    }
    const hasInteractive = chatNodes.some(node => isVisible(node) && (
      node.tagName === "TEXTAREA" || node.tagName === "BUTTON"
      || node.getAttribute?.("contenteditable") === "true"
      || node.getAttribute?.("contenteditable") === ""
      || node.getAttribute?.("role") === "textbox"
      || node.getAttribute?.("data-thread-id") !== null
    ));
    return {
      hasAnyContent: !!(foundFrame && (sameOrigin ? sameOriginReady : !!src)) || hasInteractive,
      iframe: foundFrame,
      iframeSameOrigin: sameOrigin,
      iframeSrc: src,
      openShadowRootCount,
      iframeCount: allFrames.length,
    };
  };
  let contentInfo = inspectChatContent();
  const iframeWaitMs = Math.max(0, Math.min(15_000, Number(options.iframeWaitMs ?? 0)));
  const iframeDeadline = Date.now() + iframeWaitMs;
  while (chatVisible && !contentInfo.hasAnyContent && Date.now() < iframeDeadline) {
    await wait(250);
    if (hasVisibleChallengeFrame()) {
      return {
        ok: false, code: "manual_intervention", stage: "security_gate",
        reason: "检测到页面存在人机校验框架（stage=security_gate），请人工处理。",
        url: sanitizedHref,
      };
    }
    contentInfo = inspectChatContent();
  }
  iframe = contentInfo.iframe;
  iframeSameOrigin = contentInfo.iframeSameOrigin;
  iframeSrc = contentInfo.iframeSrc;
  const explicitLoginExpired = /(please\s+(sign|log)\s+in(\s+again|\s+to\s+continue)?|sign\s+in\s+to\s+(chat|continue|view)|session\s+(has\s+)?expired|重新登录|登录已失效|请先登录|登录以继续)/i;
  if (!chat && explicitLoginExpired.test(hostText)) {
    return {
      ok: false, code: "manual_intervention", stage: "login_expired",
      reason: "检测到账号登录失效提示（stage=login_expired），请人工处理。",
      url: sanitizedHref, chatFound: false, chatVisible: false, triggerClicked,
    };
  }
  return {
    ok: true,
    chatFound: !!chat,
    chatVisible,
    hasShadowRoot: !!chat?.shadowRoot,
    openShadowRootCount: contentInfo.openShadowRootCount || 0,
    hasIframe: !!iframe,
    iframeCount: contentInfo.iframeCount || 0,
    iframeSrc,
    iframeOrigin: iframeSrc ? (() => { try { return new URL(iframeSrc, href || "https://help.openai.com").origin; } catch { return ""; } })() : "",
    iframeSameOrigin,
    hasFocusComposer: typeof chat?.focusComposer === "function",
    hasSendUserMessage: typeof chat?.sendUserMessage === "function",
    readyState: typeof document !== "undefined" ? String(document.readyState || "") : "",
    triggerClicked,
    url: sanitizedHref,
    title: typeof document.title === "string" ? document.title : "",
  };
}

// This function is serialized and evaluated inside the isolated Help Center page
// or inside the ChatKit OOPIF iframe target (when action.inFrame === true).
// It intentionally uses visible DOM controls only and stops on security gates.
export async function performAppealDomAction(action = {}) {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const inFrame = action.inFrame === true;
  const textOf = node => `${node?.innerText || node?.textContent || ""} ${node?.getAttribute?.("aria-label") || ""} ${node?.getAttribute?.("title") || ""} ${node?.getAttribute?.("placeholder") || ""}`.trim();
  const shortTextOf = node => `${node?.innerText || node?.textContent || ""} ${node?.getAttribute?.("aria-label") || ""} ${node?.getAttribute?.("title") || ""}`.trim();
  const labelPartsOf = node => {
    const raw = [node?.innerText, node?.textContent, node?.getAttribute?.("aria-label"), node?.getAttribute?.("title")];
    const seen = new Set(), out = [];
    for (const part of raw) {
      const trimmed = typeof part === "string" ? part.trim() : "";
      if (trimmed && !seen.has(trimmed)) { seen.add(trimmed); out.push(trimmed); }
    }
    return out;
  };
  const matchesAnyLabel = (node, patterns) => labelPartsOf(node).some(part => patterns.some(p => p.test(part)));
  const matches = (node, selector) => {
    try { return typeof node?.matches === "function" && node.matches(selector); }
    catch { return false; }
  };
  const visible = node => {
    if (!node || node.nodeType !== 1) return false;
    const view = node.ownerDocument?.defaultView || (typeof window !== "undefined" ? window : null);
    const cs = typeof view?.getComputedStyle === "function" ? view.getComputedStyle
      : typeof getComputedStyle === "function" ? getComputedStyle : null;
    if (cs) {
      const style = cs(node);
      if (style && (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")) return false;
    }
    if (typeof node.getBoundingClientRect === "function") {
      const box = node.getBoundingClientRect();
      if (box && (box.width <= 0 || box.height <= 0)) return false;
    }
    return true;
  };
  const hasVisibleChallengeFrame = () => [...(document.querySelectorAll?.("iframe") || [])].some(frame => {
    const src = String(frame.getAttribute?.("src") || frame.src || "");
    return /challenges\.cloudflare\.com|recaptcha|hcaptcha|turnstile/i.test(src) && visible(frame);
  });
  const isDisabled = node => {
    if (!node) return true;
    if (node.disabled === true) return true;
    const aria = node.getAttribute?.("aria-disabled");
    return aria === "true";
  };
  const all = (scope = document) => {
    const result = [], seen = new Set(), visit = root => {
      if (!root || seen.has(root)) return;
      seen.add(root);
      if (root.shadowRoot) visit(root.shadowRoot);
      for (const node of root.querySelectorAll?.("*") || []) {
        result.push(node);
        if (node.shadowRoot) visit(node.shadowRoot);
        if (node.tagName === "IFRAME") {
          try { if (node.contentDocument) visit(node.contentDocument); } catch { /* Cross-origin frames remain inaccessible here. */ }
        }
      }
    };
    visit(scope);
    return result;
  };
  const collectText = (scope = document) => {
    const chunks = new Set();
    if (scope === document) chunks.add(document.body?.innerText || document.body?.textContent || "");
    else chunks.add(scope?.innerText || scope?.textContent || "");
    if (scope?.shadowRoot) chunks.add(scope.shadowRoot.textContent || "");
    for (const node of all(scope)) {
      if (node.shadowRoot) chunks.add(node.shadowRoot.textContent || "");
      if (node.tagName === "IFRAME") {
        try { chunks.add(node.contentDocument?.body?.innerText || node.contentDocument?.body?.textContent || ""); }
        catch { /* Cross-origin frames remain inaccessible. */ }
      }
    }
    return [...chunks].join(" ").slice(0, 500_000);
  };
  const captchaPattern = /captcha|verify\s+you\s+are\s+human|confirm\s+you\s+are\s+human|验证你是人类|确认你是人类|完成人机验证|人机校验/i;
  const loginExpiredPattern = /(please\s+(sign|log)\s+in(\s+again|\s+to\s+continue)?|sign\s+in\s+to\s+(chat|continue|view)|log\s+in\s+to\s+(chat|continue|view)|session\s+(has\s+)?expired|重新登录|登录已失效|请先登录|登录以继续)/i;
  const duplicatePattern = /open\s+existing\s+thread|existing\s+thread|duplicate(\s+ticket|\s+thread)?|already\s+have\s+an?\s+(open\s+)?(thread|ticket|conversation)|已有工单|重复工单|现有对话|打开现有工单/i;
  const closedPattern = /\b(closed|resolved|archived|ended|completed|cancelled|canceled|solved)\b|已关闭|已解决|已结束|已归档|已完成|已结单/i;
  const openStatusPattern = /\b(open|active|in\s*progress|waiting|pending|assigned|escalated)\b|处理中|进行中|待回复|等待中|已转人工|未关闭/i;
  const caseIdPattern = /\b(500[A-Za-z0-9]{12,18})\b/;
  const bareCaseIdPattern = /^500[A-Za-z0-9]{12,18}$/;
  const groupHeaderPattern = /^(today|yesterday|last\s+\d+\s+days?|previous\s+\d+\s+days?|last\s+week|last\s+month|earlier|older|this\s+week|this\s+month|今天|昨天|最近\s*\d+\s*天|上周|上个月|更早|更早之前|本周|本月)$/i;
  const emptyHistoryPattern = /(no\s+(conversations?|chats?|history|threads?|messages?)|nothing\s+here\s+yet|暂无对话|暂无历史|暂无记录|没有历史对话)/i;
  const newThreadPatterns = [
    /new\s+(conversation|chat|thread|message|inquiry)/i,
    /start\s+(a\s+)?(new\s+)?(conversation|chat|thread)/i,
    /send\s+us\s+a\s+message/i,
    /ask\s+(a\s+)?(support\s+)?question/i,
    /contact\s+support/i,
    /询问支持问题/i, /支持问题/i,
    /新建对话/i, /新对话/i, /发起新对话/i, /开始对话/i, /开始新对话/i, /联系支持/i, /发起咨询/i,
  ];
  const historyButtonPatterns = [
    /\bchat\s+history\b/i,
    /\bconversation\s+history\b/i,
    /\bthread\s+history\b/i,
    /\b(previous|past|recent|all)\s+(conversations?|chats?|threads?)\b/i,
    /\b(view|open|show|toggle)\s+history\b/i,
    /\bhistory\b/i,
    /^messages$/i,
    /^conversations$/i,
    /聊天记录/i, /聊天历史/i, /对话历史/i, /历史记录/i, /历史对话/i, /会话历史/i, /会话记录/i, /会话列表/i,
    /查看历史/i, /打开历史/i, /显示历史/i, /最近对话/i, /最近聊天/i, /过往对话/i, /全部对话/i,
    /历史/i, /^对话$/i, /^消息$/i,
  ];
  const historyHeaderPattern = /\b(chat\s+history|conversation\s+history|past\s+conversations|recent\s+chats)\b|聊天记录|聊天历史|对话历史|历史记录|历史对话/i;
  const closeButtonPatterns = [/^close$/i, /close\s+(chat|widget|panel|dialog|window|support)/i, /^dismiss$/i, /^minimize$/i, /^[×✕✖]$/, /关闭/i, /收起/i, /最小化/i];
  const backButtonPatterns = [/^back$/i, /^返回$/i, /back\s+to\s+(chat\s+)?history/i, /back\s+to\s+list/i, /go\s+back/i, /返回历史/i, /^[←‹]$/];
  const preferredThreadIds = Array.isArray(action.preferredThreadIds)
    ? action.preferredThreadIds.filter(id => typeof id === "string" && id.trim())
    : [];
  const openExistingPatterns = [
    /open\s+existing\s+thread/i, /open\s+existing/i, /existing\s+thread/i,
    /打开现有工单/i, /打开已有工单/i, /已有工单/i, /查看现有对话/i, /继续现有对话/i,
  ];
  const sendButtonPatterns = [
    /^send$/i, /^send\s+message$/i, /^send\s+prompt$/i, /^send\s+question$/i,
    /send\s+message/i, /^submit$/i, /^submit\s+(message|prompt)$/i,
    /^发送$/i, /^发送消息$/i, /^发送问题$/i, /^发送对话$/i, /^提交$/i, /^提交消息$/i,
  ];
  const nonSendButtonPattern = /(send\s+us\s+a\s+message|close|minimize|dismiss|attach|upload|paperclip|emoji|voice|mic|dictate|search|feedback|thumbs|like|dislike|copy|share|history|back|stop|cancel|delete|clear|edit|menu|more|settings|model|plus|add\s+file|new\s+chat|new\s+conversation|关闭|最小化|收起|附件|上传|表情|语音|搜索|反馈|点赞|点踩|复制|分享|历史|返回|停止|取消|删除|清空|编辑|菜单|更多|设置|模型|新建|添加)/i;
  const escalatePatterns = [
    /\bescalate\b/i,
    /talk\s+to\s+(a\s+)?(human|agent|specialist|person)/i,
    /speak\s+(to|with)\s+(a\s+)?(human|agent|specialist|person)/i,
    /transfer\s+to\s+(a\s+)?(human|agent|specialist)/i,
    /human\s+(specialist|agent|support|review)/i,
    /转人工/i, /人工客服/i, /人工专员/i, /联系人工/i,
  ];
  const findLauncher = () => {
    const direct = document.querySelector?.('button[aria-label="打开对话"], button[aria-label="Open chat"], button[aria-label="Open support chat"], button[aria-label="打开客服对话"]');
    if (direct && visible(direct)) return direct;
    const launcherPattern = /^(打开对话|open\s+chat|打开客服|打开客服对话|open\s+support(?:\s+chat)?|support\s+chat|chat\s+with\s+us|联系客服|在线客服|help\s+chat)$/i;
    return [...(document.querySelectorAll?.("button, [role='button']") || [])].filter(visible).find(node => {
      const parts = labelPartsOf(node);
      if (parts.some(p => /close|minimize|关闭|最小化|收起|search|搜索/i.test(p))) return false;
      return matchesAnyLabel(node, [launcherPattern]);
    }) || null;
  };
  const hostname = typeof location !== "undefined" ? String(location.hostname || "") : "";
  const href = typeof location !== "undefined" ? String(location.href || "") : "";
  if (/^(auth|login)\.openai\.com$/i.test(hostname) || /\/(?:auth\/)?login\b/i.test(href)) {
    return {
      ok: false, code: "manual_intervention", stage: "login_expired",
      reason: "检测到登录失效或跳转到登录页（stage=login_expired），请人工处理。",
    };
  }
  if (captchaPattern.test(collectText(document))) {
    return { ok: false, code: "manual_intervention", stage: "security_gate", reason: "检测到人机校验（stage=security_gate），请人工处理。" };
  }
  const closedRootRef = action.useThisAsRoot === true && typeof this === "object" && this?.nodeType === 11 ? this : null;
  let chat = closedRootRef || (inFrame ? document : (document.querySelector?.("openai-chatkit") || null));
  if (!inFrame && !closedRootRef && (!chat || !visible(chat))) {
    const expandTimeoutMs = Math.max(0, Math.min(15_000, Number(action.expandTimeoutMs ?? 4000)));
    const expandDeadline = Date.now() + expandTimeoutMs;
    let clicked = false;
    while ((!chat || !visible(chat)) && Date.now() <= expandDeadline) {
      const launcher = findLauncher();
      if (launcher && !clicked) {
        launcher.click?.();
        clicked = true;
        if (typeof window !== "undefined") window.__nineRouterAppealChatOpened = true;
      }
      chat = document.querySelector?.("openai-chatkit") || null;
      if (chat && visible(chat)) break;
      if (Date.now() >= expandDeadline) break;
      await wait(250);
    }
    if (!chat) {
      const hostText = collectText(document);
      if (loginExpiredPattern.test(hostText)) {
        return { ok: false, code: "manual_intervention", stage: "login_expired", reason: "检测到账号登录失效提示（stage=login_expired），请人工处理。" };
      }
      return {
        ok: false, code: "not_ready", stage: "widget_missing",
        reason: `帮助中心已加载，但未找到客服挂件 <openai-chatkit>（stage=widget_missing${clicked ? "；已尝试点击展开入口" : ""}），请人工检查。`,
      };
    }
    if (!visible(chat)) {
      return {
        ok: false, code: "not_ready", stage: "widget_collapsed",
        reason: `检测到客服挂件但处于折叠或隐藏状态（stage=widget_collapsed${clicked ? "；已尝试点击展开入口" : ""}），请人工检查。`,
      };
    }
  }

  const bodyText = () => collectText(chat);
  const nodes = () => all(chat).filter(visible);
  const getCrossOriginIframe = () => all(chat).find(node => {
    if (node.tagName !== "IFRAME") return false;
    try { return !node.contentDocument; } catch { return true; }
  }) || null;
  const originOf = raw => {
    try { return new URL(raw, typeof location !== "undefined" ? location.href : "https://help.openai.com").origin; }
    catch { return String(raw || "unknown"); }
  };
  const isComposerNode = node => {
    if (!node) return false;
    if (matches(node, "textarea,input,[contenteditable='true'],[contenteditable='']")) return true;
    return node.getAttribute?.("role") === "textbox";
  };
  const insideComposer = node => {
    let cur = node;
    while (cur) {
      if (isComposerNode(cur)) return true;
      cur = cur.parentElement;
    }
    return false;
  };
  const findComposer = () => nodes().find(node => {
    if (matches(node, "textarea") && !isDisabled(node)) return true;
    if (matches(node, "[contenteditable='true'], [contenteditable='']")) return true;
    const role = node.getAttribute?.("role");
    return role === "textbox" && !/search|搜索/i.test(textOf(node)) && !isDisabled(node);
  });
  const collectNonComposerText = (scope = chat) => {
    const out = [];
    const seen = new Set();
    for (const node of all(scope)) {
      if (!visible(node) || insideComposer(node)) continue;
      if (node.childNodes?.length) {
        let direct = "";
        for (const child of node.childNodes) {
          if (child.nodeType === 3) direct += child.textContent || "";
        }
        const trimmed = direct.trim();
        if (trimmed && !seen.has(trimmed)) { seen.add(trimmed); out.push(trimmed); }
        continue;
      }
      const kids = node.children;
      if (kids && kids.length > 0) continue;
      const raw = String(node.innerText || node.textContent || "").trim();
      if (raw && !seen.has(raw)) { seen.add(raw); out.push(raw); }
    }
    return out.join(" ").replace(/\s+/g, " ").trim().slice(0, 500_000);
  };
  const normalizeText = value => String(value || "")
    .replace(/[\u2018\u2019\u2032]/g, "'")
    .replace(/[\u201C\u201D\u2033]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  const messageSnippet = value => {
    const normalized = normalizeText(value);
    if (!normalized) return "";
    return normalized.length > 48 ? normalized.slice(0, 48).trim() : normalized;
  };
  const getRoleNodes = roleName => nodes().filter(node => {
    if (insideComposer(node)) return false;
    const role = String(node.getAttribute?.("data-message-role") || node.getAttribute?.("data-role") || node.getAttribute?.("data-author") || "").toLowerCase();
    const testId = String(node.getAttribute?.("data-testid") || "");
    const cls = String(node.getAttribute?.("class") || "");
    if (/(avatar|icon|loading|spinner|typing|skeleton|status|header|label|badge)/i.test(`${testId} ${cls}`)) return false;
    const testIdPattern = roleName === "assistant"
      ? /(?:^|[-_])assistant(?:[-_](?:message|msg|bubble|turn))?$/i
      : /(?:^|[-_])user(?:[-_](?:message|msg|bubble|turn))?$/i;
    const clsPattern = roleName === "assistant" ? /\bassistant[-_](?:message|msg|bubble)\b/i : /\buser[-_](?:message|msg|bubble)\b/i;
    return role === roleName || testIdPattern.test(testId) || clsPattern.test(cls);
  });
  const isInsideMessageBubble = node => {
    let cur = node;
    while (cur) {
      const role = String(cur.getAttribute?.("data-message-role") || cur.getAttribute?.("data-role") || cur.getAttribute?.("data-author") || "").toLowerCase();
      const cls = String(cur.getAttribute?.("class") || "");
      if (role === "user" || role === "assistant" || /\b(user|assistant)[-_](message|msg|bubble)\b/i.test(cls)) return true;
      cur = cur.parentElement;
    }
    return false;
  };
  const isThreadLoading = () => nodes().some(node => {
    if (insideComposer(node) || isInsideMessageBubble(node)) return false;
    if (node.getAttribute?.("aria-busy") === "true") return true;
    if (node.getAttribute?.("role") === "progressbar") return true;
    const testId = String(node.getAttribute?.("data-testid") || "");
    const cls = String(node.getAttribute?.("class") || "");
    if (/(loading|spinner|skeleton)/i.test(`${testId} ${cls}`)) return true;
    const kids = node.children;
    if (kids && kids.length > 0) return false;
    const txt = String(node.innerText || node.textContent || "").trim();
    return txt.length > 0 && txt.length <= 32 && /^(loading|fetching|please\s+wait|加载中|正在加载|请稍候)[.…\s]*$/i.test(txt);
  });
  const getUserSnapshot = () => {
    const userNodes = getRoleNodes("user");
    return { count: userNodes.length, text: userNodes.map(n => (n.innerText || n.textContent || "").trim()).join("\n").trim() };
  };
  const getAssistantSnapshot = () => {
    const assistantNodes = getRoleNodes("assistant");
    return { count: assistantNodes.length, text: assistantNodes.map(n => (n.innerText || n.textContent || "").trim()).join("\n").trim() };
  };
  const stripUiChrome = (text, extraLabels = []) => {
    let out = String(text || "").replace(/\s+/g, " ").trim();
    for (const label of extraLabels) {
      const target = String(label || "").trim();
      if (target) out = out.split(target).join(" ");
    }
    out = out
      .replace(/\b500[A-Za-z0-9]{12,18}\b/g, " ")
      .replace(/\b(ask a support question|chat history|conversation history|new conversation|new chat|send message|send|back|loading|thinking|sending|generating|today|yesterday|last \d+ days?|previous \d+ days?|last week|last month|earlier|older|just now|close|minimize|escalate|openai support)\b/gi, " ")
      .replace(/(获取\s*openai\s*支持帮助|openai\s*支持帮助|支持帮助|询问支持问题|简体中文|聊天记录|聊天历史|对话历史|历史记录|历史对话|新建对话|发送消息|发送|返回|加载中|正在加载|正在思考|正在生成|发送中|刚刚|今天|昨天|最近\s*\d+\s*天|上周|上个月|更早之前|更早|关闭|最小化|转人工)/gi, " ")
      .replace(/\b\d{1,2}:\d{2}\b/g, " ")
      .replace(/[+•·.…—–\-_:;,.!?()[\]{}'"]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return out;
  };
  const isThreadBlank = (threadLabel = "", threadId = "") => {
    if (getUserSnapshot().count > 0 || getAssistantSnapshot().count > 0) return false;
    const raw = collectNonComposerText(chat);
    const cleaned = stripUiChrome(raw, [threadLabel, threadId]);
    return cleaned.length < 6;
  };
  const getBoxSafe = node => {
    try { return typeof node?.getBoundingClientRect === "function" ? node.getBoundingClientRect() : null; }
    catch { return null; }
  };
  const hasSvgChild = node => {
    try { return !!node?.querySelector?.("svg") || node?.tagName === "SVG"; }
    catch { return false; }
  };
  const isClockSvg = node => {
    try {
      const svg = node?.querySelector?.("svg");
      if (!svg) return false;
      const cls = String(svg.getAttribute?.("class") || "");
      const testId = String(svg.getAttribute?.("data-testid") || "");
      const iconName = String(svg.getAttribute?.("data-icon") || svg.getAttribute?.("data-lucide") || "");
      if (/(history|clock|timer|recent)/i.test(`${cls} ${testId} ${iconName}`)) return true;
      const hasCircle = !!svg.querySelector?.("circle");
      const hasHand = !!(svg.querySelector?.("polyline") || svg.querySelector?.("path") || svg.querySelector?.("line"));
      return hasCircle && hasHand;
    } catch { return false; }
  };
  const findCloseButton = () => nodes().filter(item => matches(item, "button,[role='button']") && !isDisabled(item)).find(item => {
    const testId = String(item.getAttribute?.("data-testid") || "");
    if (/close|dismiss|minimize/i.test(testId)) return true;
    return matchesAnyLabel(item, closeButtonPatterns);
  }) || null;
  const findHistoryButtonInfo = () => {
    const clickable = nodes().filter(item => matches(item, "button,[role='button'],[role='tab']") && !isDisabled(item));
    const isExcluded = item => {
      if (item.getAttribute?.("data-thread-id") !== null) return true;
      const parts = labelPartsOf(item);
      const testId = String(item.getAttribute?.("data-testid") || "");
      if (/close|dismiss|minimize|new[-_ ]?(chat|conversation|thread)|clear|delete|send|attach|upload|voice|mic|emoji|back|prev|关闭|最小化|收起|新建|清空|删除|发送|附件|返回/i.test(`${parts.join(" ")} ${testId}`)) return true;
      if (matchesAnyLabel(item, closeButtonPatterns) || matchesAnyLabel(item, backButtonPatterns) || matchesAnyLabel(item, sendButtonPatterns)) return true;
      return false;
    };
    // Tier 1: Explicit aria-label / title / visible text match.
    const byLabel = clickable.find(item => !isExcluded(item) && matchesAnyLabel(item, historyButtonPatterns));
    if (byLabel) return { button: byLabel, method: "label" };
    // Tier 2: data-testid or SVG class/icon name hint.
    const byAttr = clickable.find(item => {
      if (isExcluded(item)) return false;
      const testId = String(item.getAttribute?.("data-testid") || "");
      const iconMeta = (() => {
        try {
          const svg = item.querySelector?.("svg");
          if (!svg) return "";
          return `${svg.getAttribute?.("class") || ""} ${svg.getAttribute?.("data-testid") || ""} ${svg.getAttribute?.("data-icon") || ""} ${svg.getAttribute?.("data-lucide") || ""}`;
        } catch { return ""; }
      })();
      return /(history|clock|recent|past[-_]?chats?|threads?)/i.test(`${testId} ${iconMeta}`);
    });
    if (byAttr) return { button: byAttr, method: "attr" };
    // Tier 3: Top-right icon-only [clock] button immediately left of [x] close button in header.
    const closeBtn = findCloseButton();
    const closeBox = closeBtn ? getBoxSafe(closeBtn) : null;
    const headerCandidates = clickable.filter(item => {
      if (item === closeBtn || isExcluded(item)) return false;
      const rawText = String(item.innerText || item.textContent || "").trim();
      if (rawText.length > 2) return false;
      if (!hasSvgChild(item)) return false;
      const inHeaderTag = !!item.closest?.("header,[role='banner'],[data-testid*='header' i]");
      const box = getBoxSafe(item);
      if (closeBox && box) {
        const sameRow = Math.abs((box.top + box.height / 2) - (closeBox.top + closeBox.height / 2)) <= 24;
        const leftOfClose = box.right <= closeBox.left + 8;
        return sameRow && leftOfClose;
      }
      if (closeBtn && item.parentElement && closeBtn.parentElement === item.parentElement) return true;
      return inHeaderTag;
    });
    if (headerCandidates.length > 0) {
      const clockFirst = headerCandidates.find(isClockSvg);
      if (clockFirst) return { button: clockFirst, method: "header_clock_svg" };
      // Otherwise pick the rightmost icon button left of close (the exact [clock] [x] layout).
      headerCandidates.sort((a, b) => {
        const ba = getBoxSafe(a), bb = getBoxSafe(b);
        return (bb?.left || 0) - (ba?.left || 0);
      });
      return { button: headerCandidates[0], method: "header_icon_left_of_close" };
    }
    return { button: null, method: null };
  };
  const findHistoryButton = () => findHistoryButtonInfo().button;
  const isHistoryListVisible = () => {
    const headerHit = nodes().some(node => {
      if (insideComposer(node) || isInsideMessageBubble(node)) return false;
      const kids = node.children;
      if (kids && kids.length > 0) return false;
      const txt = String(node.innerText || node.textContent || "").trim();
      return txt.length > 0 && txt.length <= 40 && (historyHeaderPattern.test(txt) || groupHeaderPattern.test(txt));
    });
    return headerHit;
  };
  const findGroupHeadersFound = () => {
    const found = new Set();
    for (const node of nodes()) {
      if (insideComposer(node) || isInsideMessageBubble(node)) continue;
      const kids = node.children;
      if (kids && kids.length > 0) continue;
      const txt = String(node.innerText || node.textContent || "").trim();
      if (txt && txt.length <= 40 && groupHeaderPattern.test(txt)) found.add(txt);
    }
    return [...found].slice(0, 8);
  };
  const summarizeButtons = (limit = 12) => nodes()
    .filter(item => matches(item, "button,[role='button'],[role='tab']"))
    .slice(0, limit)
    .map(item => {
      const box = getBoxSafe(item);
      return {
        tag: String(item.tagName || "").toLowerCase(),
        role: item.getAttribute?.("role") || null,
        aria: String(item.getAttribute?.("aria-label") || "").slice(0, 60) || null,
        title: String(item.getAttribute?.("title") || "").slice(0, 60) || null,
        testId: String(item.getAttribute?.("data-testid") || "").slice(0, 60) || null,
        text: String(item.innerText || item.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40) || null,
        svg: hasSvgChild(item),
        rect: box ? { x: Math.round(box.left), y: Math.round(box.top), w: Math.round(box.width), h: Math.round(box.height) } : null,
      };
    });
  const findBackButton = () => findButton(backButtonPatterns);
  const isPlusIconSvg = node => {
    try {
      const svg = node?.querySelector?.("svg");
      if (!svg) return false;
      const meta = `${svg.getAttribute?.("class") || ""} ${svg.getAttribute?.("data-testid") || ""} ${svg.getAttribute?.("data-icon") || ""} ${svg.getAttribute?.("data-lucide") || ""}`;
      if (/(plus|add|attach|paperclip|clip|upload|mic|voice|emoji|smile|close|x-mark|clock|history|chevron)/i.test(meta)) return true;
      const lines = [...(svg.querySelectorAll?.("line") || [])];
      if (lines.length === 2) {
        const isHoriz = l => Math.abs(Number(l.getAttribute?.("y1")) - Number(l.getAttribute?.("y2"))) <= 2;
        const isVert = l => Math.abs(Number(l.getAttribute?.("x1")) - Number(l.getAttribute?.("x2"))) <= 2;
        if ((isHoriz(lines[0]) && isVert(lines[1])) || (isVert(lines[0]) && isHoriz(lines[1]))) return true;
      }
      return false;
    } catch { return false; }
  };
  const isArrowUpOrSendSvg = node => {
    try {
      // Do not treat an explicitly labeled non-send button as an unlabeled send icon.
      const aria = String(node?.getAttribute?.("aria-label") || "").trim();
      const title = String(node?.getAttribute?.("title") || "").trim();
      if ((aria || title) && !sendButtonPatterns.some(p => p.test(aria) || p.test(title))) return false;
      const svg = node?.querySelector?.("svg");
      if (!svg || isPlusIconSvg(node)) return false;
      const meta = `${svg.getAttribute?.("class") || ""} ${svg.getAttribute?.("data-testid") || ""} ${svg.getAttribute?.("data-icon") || ""} ${svg.getAttribute?.("data-lucide") || ""} ${node?.getAttribute?.("class") || ""} ${node?.getAttribute?.("data-testid") || ""}`;
      if (/(arrow[-_]?up|send|paper[-_]?plane|submit|up[-_]?arrow|chevron[-_]?up)/i.test(meta)) return true;
      // Positive structural geometry hints only (never default unknown SVGs to send):
      // e.g. upward arrow polyline + vertical line, or arrow-up SVG path data.
      const hasVerticalLine = [...(svg.querySelectorAll?.("line") || [])].some(l => {
        const dx = Math.abs(Number(l.getAttribute?.("x1")) - Number(l.getAttribute?.("x2")));
        const dy = Math.abs(Number(l.getAttribute?.("y1")) - Number(l.getAttribute?.("y2")));
        return dx <= 2 && dy >= 6;
      });
      const hasPolyline = !!svg.querySelector?.("polyline");
      if (hasVerticalLine && hasPolyline) return true;
      const pathData = [...(svg.querySelectorAll?.("path") || [])].map(p => String(p.getAttribute?.("d") || "")).join(" ");
      if (/(?:v-?\d|V\d).*(?:l|L).*7-7|l7-7\s*7\s*7|M12\s*19\s*V\s*5|paper[-_]?plane/i.test(pathData)) return true;
      if (svg.querySelector?.("polygon")) return true;
      return false;
    } catch { return false; }
  };
  const getViewportRect = node => {
    const box = getBoxSafe(node);
    if (!box) return { rect: null, offsetUnknown: false, inSameOriginIframe: false };
    let left = box.left;
    let top = box.top;
    let inSameOriginIframe = false;
    const ownerDoc = node?.ownerDocument || null;
    if (ownerDoc && typeof document !== "undefined" && ownerDoc !== document) {
      inSameOriginIframe = true;
    }
    let win = ownerDoc?.defaultView || null;
    const seenWins = new Set();
    for (let depth = 0; win && !seenWins.has(win) && depth < 8; depth++) {
      seenWins.add(win);
      let frameEl = null;
      try { frameEl = win.frameElement || null; }
      catch {
        return { rect: null, offsetUnknown: true, inSameOriginIframe: true };
      }
      if (!frameEl) break;
      inSameOriginIframe = true;
      const fbox = getBoxSafe(frameEl);
      if (!fbox) return { rect: null, offsetUnknown: true, inSameOriginIframe: true };
      const clientLeft = Number(frameEl.clientLeft || 0);
      const clientTop = Number(frameEl.clientTop || 0);
      let padLeft = 0, padTop = 0;
      try {
        const pwin = frameEl.ownerDocument?.defaultView;
        const cs = typeof pwin?.getComputedStyle === "function" ? pwin.getComputedStyle(frameEl) : null;
        if (cs) {
          padLeft = parseFloat(cs.paddingLeft) || 0;
          padTop = parseFloat(cs.paddingTop) || 0;
        }
      } catch { /* Padding defaults to 0. */ }
      left += fbox.left + clientLeft + padLeft;
      top += fbox.top + clientTop + padTop;
      win = frameEl.ownerDocument?.defaultView || null;
    }
    // If node lives in a different document than top-level `document` without a traversable frameElement,
    // we cannot prove its coordinates match mainSessionId's viewport.
    if (inSameOriginIframe && win && typeof window !== "undefined" && win !== window) {
      return { rect: null, offsetUnknown: true, inSameOriginIframe: true };
    }
    return {
      rect: { x: Math.round(left), y: Math.round(top), w: Math.round(box.width), h: Math.round(box.height), left, top, width: box.width, height: box.height },
      offsetUnknown: false,
      inSameOriginIframe,
    };
  };
  const describeButtonMeta = (item, method, composerRef = null) => {
    if (!item) return null;
    const box = getBoxSafe(item);
    const form = composerRef?.closest?.("form");
    return {
      method,
      tag: String(item.tagName || "").toLowerCase(),
      type: item.getAttribute?.("type") || null,
      aria: String(item.getAttribute?.("aria-label") || "").slice(0, 60) || null,
      title: String(item.getAttribute?.("title") || "").slice(0, 60) || null,
      testId: String(item.getAttribute?.("data-testid") || "").slice(0, 60) || null,
      text: String(item.innerText || item.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40) || null,
      inForm: !!(form && form.contains?.(item)),
      rect: box ? { x: Math.round(box.left), y: Math.round(box.top), w: Math.round(box.width), h: Math.round(box.height) } : null,
    };
  };
  const findSendButtonInfo = () => {
    const composer = findComposer();
    const form = composer?.closest?.("form") || null;
    const buttons = findButtons().filter(item => !insideComposer(item) && !isInsideMessageBubble(item));
    const isNotExcluded = item => {
      const parts = labelPartsOf(item);
      const testId = String(item.getAttribute?.("data-testid") || "");
      const iconMeta = (() => {
        try {
          const svg = item.querySelector?.("svg");
          return svg ? `${svg.getAttribute?.("data-icon") || ""} ${svg.getAttribute?.("data-lucide") || ""} ${svg.getAttribute?.("class") || ""}` : "";
        } catch { return ""; }
      })();
      if (nonSendButtonPattern.test(`${parts.join(" ")} ${testId} ${iconMeta}`)) return false;
      const rawText = String(item.innerText || item.textContent || "").trim();
      if (/^[+×✕✖←‹]$/.test(rawText)) return false;
      if (rawText === "" && isPlusIconSvg(item)) return false;
      return true;
    };
    const pickRightmost = list => {
      if (list.length <= 1) return list[0] || null;
      return [...list].sort((a, b) => {
        const ba = getBoxSafe(a), bb = getBoxSafe(b);
        return ((bb?.right ?? bb?.left ?? 0) - (ba?.right ?? ba?.left ?? 0));
      })[0];
    };
    const inForm = form ? buttons.filter(item => form.contains?.(item)) : [];
    const formLabelHit = pickRightmost(inForm.filter(item => isNotExcluded(item) && matchesAnyLabel(item, sendButtonPatterns)));
    if (formLabelHit) return { button: formLabelHit, method: "form_label", meta: describeButtonMeta(formLabelHit, "form_label", composer) };
    const formSubmitHit = pickRightmost(inForm.filter(item => isNotExcluded(item) && String(item.getAttribute?.("type") || "").toLowerCase() === "submit"));
    if (formSubmitHit) return { button: formSubmitHit, method: "form_submit", meta: describeButtonMeta(formSubmitHit, "form_submit", composer) };
    const formTestIdHit = pickRightmost(inForm.filter(item => isNotExcluded(item) && /(send|submit)/i.test(String(item.getAttribute?.("data-testid") || ""))));
    if (formTestIdHit) return { button: formTestIdHit, method: "form_testid", meta: describeButtonMeta(formTestIdHit, "form_testid", composer) };

    if (composer) {
      const composerBox = getBoxSafe(composer);
      let wrapper = composer.parentElement;
      for (let depth = 0; wrapper && depth < 3 && wrapper !== chat && wrapper !== document.body; depth++) {
        const localBtns = buttons.filter(item => wrapper.contains?.(item) && isNotExcluded(item));
        const localLabel = pickRightmost(localBtns.filter(item => matchesAnyLabel(item, sendButtonPatterns)));
        if (localLabel) return { button: localLabel, method: "composer_row_label", meta: describeButtonMeta(localLabel, "composer_row_label", composer) };
        const localSubmit = pickRightmost(localBtns.filter(item => String(item.getAttribute?.("type") || "").toLowerCase() === "submit"));
        if (localSubmit) return { button: localSubmit, method: "composer_row_submit", meta: describeButtonMeta(localSubmit, "composer_row_submit", composer) };
        const iconCandidates = localBtns.filter(item => {
          const rawText = String(item.innerText || item.textContent || "").trim();
          if (rawText.length > 2) return false;
          if (!hasSvgChild(item) || !isArrowUpOrSendSvg(item)) return false;
          const b = getBoxSafe(item);
          if (composerBox && b) {
            const alignedY = b.top >= composerBox.top - 24 && b.bottom <= composerBox.bottom + 80;
            const onRightSide = b.left >= composerBox.left + composerBox.width * 0.5;
            return alignedY && onRightSide;
          }
          return false;
        });
        if (iconCandidates.length > 0) {
          const picked = pickRightmost(iconCandidates);
          return { button: picked, method: "composer_row_icon", meta: describeButtonMeta(picked, "composer_row_icon", composer) };
        }
        wrapper = wrapper.parentElement;
      }
    }

    const byPattern = buttons.find(item => isNotExcluded(item) && matchesAnyLabel(item, sendButtonPatterns));
    if (byPattern) return { button: byPattern, method: "global_label", meta: describeButtonMeta(byPattern, "global_label", composer) };
    const byTestId = buttons.find(item => isNotExcluded(item) && /send/i.test(String(item.getAttribute?.("data-testid") || "")));
    if (byTestId) return { button: byTestId, method: "global_testid", meta: describeButtonMeta(byTestId, "global_testid", composer) };
    return { button: null, method: null, meta: null };
  };
  const findSendButton = () => findSendButtonInfo().button;
  const hasOpenExistingButton = () => !!findButton(openExistingPatterns);
  const hasDuplicatePrompt = () => {
    if (hasOpenExistingButton()) return true;
    if (findComposer()) return false;
    const alertNode = nodes().find(item => (item.getAttribute?.("role") === "alert" || /alert|banner|duplicate/i.test(String(item.getAttribute?.("data-testid") || ""))) && duplicatePattern.test(shortTextOf(item)));
    if (alertNode) return true;
    const txt = bodyText().trim();
    return txt.length > 0 && txt.length <= 400 && duplicatePattern.test(txt);
  };
  const clickButton = patterns => {
    const node = findButton(patterns);
    if (!node) return false;
    node.click?.();
    return true;
  };
  const threadIdOf = item => {
    const direct = item?.getAttribute?.("data-thread-id");
    if (direct && String(direct).trim()) return String(direct).trim();
    const container = item?.closest?.("[data-thread-id]");
    const parentId = container?.getAttribute?.("data-thread-id");
    if (parentId && String(parentId).trim()) return String(parentId).trim();
    const combined = `${shortTextOf(item)} ${String(item?.getAttribute?.("href") || "")} ${String(item?.getAttribute?.("data-testid") || "")}`;
    const match = combined.match(caseIdPattern);
    return match ? match[1] : "";
  };
  const threadLabelOf = item => {
    const container = item?.closest?.("[role='listitem'],li,[data-thread-id]") || item?.parentElement || item;
    return shortTextOf(item).trim() || shortTextOf(container).trim();
  };
  const findButtons = () => nodes().filter(item => matches(item, "button,[role='button'],a") && !isDisabled(item));
  const findButton = patterns => findButtons().find(item => matchesAnyLabel(item, patterns));
  const hasGroupHeaderContext = item => {
    if (isInsideMessageBubble(item) || item.closest?.("[role='log']")) return false;
    const headingTag = node => {
      const tag = String(node?.tagName || "").toUpperCase();
      return /^(H[1-6]|DIV|P|SPAN|DT|LEGEND)$/.test(tag) || node?.getAttribute?.("role") === "heading";
    };
    let cur = item;
    for (let depth = 0; cur && depth < 4; depth++) {
      let prev = cur.previousElementSibling;
      for (let sib = 0; prev && sib < 3; sib++) {
        if (headingTag(prev) && !isInsideMessageBubble(prev)) {
          const text = String(prev.innerText || prev.textContent || "").trim();
          if (text && text.length <= 40 && groupHeaderPattern.test(text)) return true;
        }
        prev = prev.previousElementSibling;
      }
      const parent = cur.parentElement;
      if (parent && parent !== chat && !isInsideMessageBubble(parent)) {
        const firstChild = parent.children?.[0];
        if (firstChild && firstChild !== cur && headingTag(firstChild) && !isInsideMessageBubble(firstChild)) {
          const text = String(firstChild.innerText || firstChild.textContent || "").trim();
          if (text && text.length <= 40 && groupHeaderPattern.test(text)) return true;
        }
      }
      cur = parent;
    }
    return false;
  };
  const findThreadCandidates = () => {
    const faqHrefPattern = /\/(articles|collections|sections|docs|hc)\//i;
    const faqLabelPattern = /^(how\s+to|faq|help\s+article|learn\s+more|read\s+more|guide|pricing|billing\s+faq|documentation|privacy|terms|status|changelog|如何|常见问题|帮助文章|了解更多|查看详情|使用指南|定价|条款|隐私)/i;
    const dateBadgePattern = /\b(\d+[mhdw]\s*ago|yesterday|today|last\s+\d+\s+days?|previous\s+\d+\s+days?|last\s+week|last\s+month|earlier|older|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b|\d+\s*(分钟|小时|天)前|昨天|今天|最近\s*\d+\s*天|上周|上个月|更早之前|更早|\d{1,2}[:/]\d{2}/i;
    const historyBtn = findHistoryButton();
    const allVisible = nodes();
    const candidates = allVisible.filter(item => {
      if (item === historyBtn || insideComposer(item)) return false;
      if (!matches(item, "button,[role='button'],a,[role='listitem'],li,[role='option'],[role='menuitem'],[data-thread-id],[tabindex='0']")) return false;
      if (item.tagName === "TEXTAREA" || item.tagName === "INPUT" || item.getAttribute?.("role") === "textbox") return false;
      if (isDisabled(item)) return false;
      const href = String(item.getAttribute?.("href") || "");
      if (href && faqHrefPattern.test(href)) return false;
      const parts = labelPartsOf(item);
      const label = shortTextOf(item).trim();
      if (!label || label.length < 3) return false;
      if (groupHeaderPattern.test(label)) return false;
      if (parts.some(p => faqLabelPattern.test(p))) return false;
      if (matchesAnyLabel(item, newThreadPatterns)) return false;
      if (matchesAnyLabel(item, openExistingPatterns)) return false;
      if (matchesAnyLabel(item, sendButtonPatterns)) return false;
      if (matchesAnyLabel(item, escalatePatterns)) return false;
      if (matchesAnyLabel(item, historyButtonPatterns)) return false;
      if (matchesAnyLabel(item, backButtonPatterns)) return false;
      if (matchesAnyLabel(item, [/^(close|minimize|back|menu|settings|search|home|help|faq|history|messages|conversations|关闭|最小化|返回|菜单|设置|搜索|首页|帮助|历史|消息|对话)$/i])) return false;
      const testId = String(item.getAttribute?.("data-testid") || "");
      const hasExplicitId = item.getAttribute?.("data-thread-id") !== null || /thread|conversation|ticket|case/i.test(testId) || caseIdPattern.test(label);
      const inThreadContainer = !!item.closest?.("[data-testid*='thread' i],[data-testid*='conversation' i],[data-testid*='history' i],[aria-label*='conversation' i],[aria-label*='thread' i],[aria-label*='history' i],[aria-label*='recent' i],[aria-label*='对话'],[aria-label*='工单'],[aria-label*='历史']");
      const container = item.closest?.("[role='listitem'],li,[data-thread-id]") || item.parentElement || item;
      const contextText = shortTextOf(container).trim() || label;
      const hasStatus = openStatusPattern.test(contextText) || closedPattern.test(contextText);
      const inListWithDate = !!(item.closest?.("[role='list'],ul,ol") && dateBadgePattern.test(contextText));
      const inGroupedHistory = hasGroupHeaderContext(item);
      return hasExplicitId || inThreadContainer || hasStatus || inListWithDate || inGroupedHistory;
    });
    const unique = candidates.filter(item => !candidates.some(other => other !== item && item.contains?.(other)));
    const rowText = item => {
      const container = item.closest?.("[role='listitem'],li,[data-thread-id]") || item.parentElement || item;
      return shortTextOf(container).trim() || shortTextOf(item).trim();
    };
    const priorityOf = item => {
      const id = threadIdOf(item);
      const label = threadLabelOf(item);
      const isPreferred = id && preferredThreadIds.includes(id);
      const isBareId = bareCaseIdPattern.test(label);
      if (isPreferred && !isBareId) return 0;
      if (isPreferred) return 1;
      if (!isBareId) return 2;
      return 3;
    };
    const open = [];
    const closed = [];
    for (const item of unique) {
      const text = rowText(item);
      if (closedPattern.test(text)) closed.push(item);
      else open.push(item);
    }
    const stableSortByPriority = list => list
      .map((item, index) => ({ item, index, priority: priorityOf(item) }))
      .sort((a, b) => a.priority - b.priority || a.index - b.index)
      .map(entry => entry.item);
    return { open: stableSortByPriority(open), closed: stableSortByPriority(closed) };
  };
  const diagnostics = (extra = {}) => {
    const { open, closed } = findThreadCandidates();
    const crossOrigin = inFrame ? null : getCrossOriginIframe();
    const histInfo = findHistoryButtonInfo();
    const allNodes = all(chat);
    let openShadowRootCount = !inFrame && chat?.shadowRoot ? 1 : 0;
    for (const node of allNodes) if (node?.shadowRoot) openShadowRootCount++;
    const bodyTextLen = (() => {
      try {
        const src = closedRootRef ? (closedRootRef.textContent || "")
          : inFrame ? (document.body?.innerText || document.body?.textContent || "")
          : (chat?.innerText || chat?.textContent || "");
        return String(src).trim().length;
      } catch { return 0; }
    })();
    return {
      inFrame,
      inClosedShadow: !!closedRootRef,
      readyState: typeof document !== "undefined" ? (document.readyState || null) : null,
      domElementCount: allNodes.length,
      bodyTextLen,
      openShadowRootCount,
      hasShadowRoot: !inFrame && !!chat?.shadowRoot,
      hasCrossOriginIframe: !!crossOrigin,
      iframeOrigin: crossOrigin ? originOf(crossOrigin.getAttribute?.("src") || crossOrigin.src) : null,
      hasComposer: !!findComposer(),
      hasSendButton: !!findSendButton(),
      historyBtnFound: !!histInfo.button,
      historyBtnMethod: histInfo.method,
      historyHeaderVisible: isHistoryListVisible(),
      groupHeaders: findGroupHeadersFound(),
      openThreadCount: open.length,
      closedThreadCount: closed.length,
      hasNewThreadButton: !!findButton(newThreadPatterns),
      view: findComposer() ? "conversation" : (open.length || closed.length) ? "thread_list" : isHistoryListVisible() ? "history_empty" : findButton(newThreadPatterns) ? "home" : "unknown",
      ...extra,
    };
  };
  const diagText = d => {
    const shadowLabel = d.hasShadowRoot ? "yes"
      : d.closedShadowRoots ? `closed:${d.closedShadowRoots}`
      : d.openShadowRootCount ? `open:${d.openShadowRootCount}`
      : "no";
    const iframeLabel = d.hasCrossOriginIframe ? d.iframeOrigin : (d.inFrame ? "inFrame" : "no");
    const parts = [
      `view=${d.view}`,
      ...(d.execTarget ? [`exec=${d.execTarget}`] : []),
      `shadow=${shadowLabel}`,
      `iframe=${iframeLabel}`,
      `histBtn=${d.historyBtnFound ? d.historyBtnMethod : "no"}`,
      `histHdr=${d.historyHeaderVisible ? "yes" : "no"}`,
      `open=${d.openThreadCount}`,
      `closed=${d.closedThreadCount}`,
    ];
    if (d.inFrame || d.view === "unknown" || (Array.isArray(d.buttons) && d.buttons.length === 0)) {
      parts.push(`ready=${d.readyState || "?"}`, `dom=${d.domElementCount ?? "?"}`, `bodyLen=${d.bodyTextLen ?? "?"}`);
    }
    if (d.clickedButton) {
      const b = d.clickedButton;
      parts.push(`clicked=${b.method || "?"}:${b.aria || b.testId || b.type || b.text || b.tag || "?"}`);
    }
    return parts.join(", ");
  };
  const failIfBlocked = () => {
    const text = bodyText();
    const hostText = inFrame ? text : `${document.body?.innerText || ""} ${text}`;
    if (captchaPattern.test(hostText) || hasVisibleChallengeFrame()) {
      return { ok: false, code: "manual_intervention", stage: "security_gate", reason: "检测到人机校验（stage=security_gate），请人工处理。", diagnostics: diagnostics() };
    }
    // Only treat login-expired inside the widget/page as fatal when no composer is available
    // (Help Center top navigation always contains a passive "登录"/"Log in" link).
    if (!findComposer() && loginExpiredPattern.test(text)) {
      return { ok: false, code: "manual_intervention", stage: "login_expired", reason: "检测到账号登录失效提示（stage=login_expired），请人工处理。", diagnostics: diagnostics() };
    }
    return null;
  };
  const readComposerValue = composer => {
    if (!composer) return "";
    if (matches(composer, "[contenteditable='true'], [contenteditable='']")) return String(composer.textContent || "");
    return String(composer.value || "");
  };
  const setComposer = value => {
    const composer = findComposer();
    if (!composer) return false;
    composer.focus?.();
    const doc = composer.ownerDocument || document;
    const win = doc?.defaultView || (typeof window !== "undefined" ? window : null);
    if (matches(composer, "[contenteditable='true'], [contenteditable='']")) {
      let inserted = false;
      try {
        const sel = typeof win?.getSelection === "function" ? win.getSelection() : null;
        if (sel && typeof doc?.createRange === "function") {
          const range = doc.createRange();
          range.selectNodeContents(composer);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      } catch { /* Selection setup is best effort. */ }
      try {
        if (typeof doc.execCommand === "function") {
          doc.execCommand("selectAll", false, null);
          inserted = !!doc.execCommand("insertText", false, value);
        }
      } catch { inserted = false; }
      if (!inserted || String(composer.textContent || "").trim() !== value.trim()) {
        composer.textContent = value;
      }
    } else {
      const prevValue = String(composer.value ?? "");
      const proto = composer.tagName === "INPUT"
        ? (win?.HTMLInputElement?.prototype || (typeof HTMLInputElement !== "undefined" ? HTMLInputElement.prototype : null))
        : (win?.HTMLTextAreaElement?.prototype || (typeof HTMLTextAreaElement !== "undefined" ? HTMLTextAreaElement.prototype : null));
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : null;
      if (setter) {
        try { setter.call(composer, value); } catch { composer.value = value; }
      } else {
        composer.value = value;
      }
      try {
        const tracker = composer._valueTracker;
        if (tracker && typeof tracker.setValue === "function") {
          const resetValue = prevValue === value ? (value ? "" : " ") : prevValue;
          tracker.setValue(resetValue);
        }
      } catch { /* Non-React or locked tracker. */ }
    }
    const InputEventCtor = win?.InputEvent || (typeof InputEvent === "function" ? InputEvent : null);
    const EventCtor = win?.Event || (typeof Event === "function" ? Event : null);
    if (InputEventCtor) {
      composer.dispatchEvent?.(new InputEventCtor("input", { bubbles: true, composed: true, inputType: "insertText", data: value }));
    } else if (EventCtor) {
      composer.dispatchEvent?.(new EventCtor("input", { bubbles: true, composed: true }));
    }
    if (EventCtor) composer.dispatchEvent?.(new EventCtor("change", { bubbles: true, composed: true }));
    const actual = readComposerValue(composer).trim();
    const target = String(value || "").trim();
    return !target || actual === target || actual.includes(messageSnippet(target));
  };
  const submitViaEnter = composer => {
    if (!composer || typeof KeyboardEvent !== "function") return false;
    const init = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
    composer.dispatchEvent?.(new KeyboardEvent("keydown", init));
    composer.dispatchEvent?.(new KeyboardEvent("keypress", init));
    composer.dispatchEvent?.(new KeyboardEvent("keyup", init));
    return true;
  };
  const verifyDelivery = async (value, beforeUser, beforeAssistant, beforeNonComposer) => {
    const snippet = messageSnippet(value);
    const beforeHasSnippet = snippet && normalizeText(beforeNonComposer).includes(snippet);
    const verifyTimeoutMs = Math.max(0, Math.min(12_000, Number(action.verifySendTimeoutMs ?? 4_500)));
    const verifyDeadline = Date.now() + verifyTimeoutMs;
    while (Date.now() <= verifyDeadline) {
      const gate = failIfBlocked();
      if (gate) return { gate };
      const afterUser = getUserSnapshot();
      const afterAssistant = getAssistantSnapshot();
      if (afterUser.count > beforeUser.count) return { verified: true, verifiedBy: "user_bubble_count" };
      if (snippet && afterUser.text && normalizeText(afterUser.text).includes(snippet) && !normalizeText(beforeUser.text).includes(snippet)) {
        return { verified: true, verifiedBy: "user_bubble_text" };
      }
      if (afterAssistant.count > beforeAssistant.count) return { verified: true, verifiedBy: "assistant_reply" };
      if (snippet && !beforeHasSnippet && normalizeText(collectNonComposerText(chat)).includes(snippet)) {
        return { verified: true, verifiedBy: "conversation_text" };
      }
      if (Date.now() >= verifyDeadline) break;
      await wait(150);
    }
    return { verified: false };
  };
  const send = async value => {
    const beforeUser = getUserSnapshot();
    const beforeAssistant = getAssistantSnapshot();
    const beforeNonComposer = collectNonComposerText(chat);
    if (!inFrame && typeof chat.focusComposer === "function") {
      try { await chat.focusComposer(); } catch { /* focusComposer is optional across ChatKit versions. */ }
    }
    let method = null;
    let clickedButton = null;
    let composerStillHasText = null;
    if (!findComposer()) {
      const crossOrigin = !inFrame && getCrossOriginIframe();
      if (action.allowImperative !== false && !inFrame && typeof chat.sendUserMessage === "function") {
        await chat.sendUserMessage({ text: value });
        method = "sendUserMessage";
      } else if (crossOrigin) {
        const d = diagnostics();
        return {
          ok: false, code: "not_ready", stage: "iframe_inaccessible",
          reason: `客服挂件内部为跨域 iframe 且未能直接定位输入框（stage=iframe_inaccessible；${diagText(d)}），请人工检查。`,
          diagnostics: d,
        };
      } else {
        const d = diagnostics();
        return {
          ok: false, code: "not_ready", stage: "composer_not_found",
          reason: `找不到客服输入框（stage=composer_not_found；${diagText(d)}），请人工检查。`,
          diagnostics: d,
        };
      }
    } else {
      if (!setComposer(value)) {
        const d = diagnostics();
        return {
          ok: false, code: "not_ready", stage: "composer_fill_failed",
          reason: `客服输入框填入文案失败（stage=composer_fill_failed；${diagText(d)}），请人工检查。`,
          diagnostics: d,
        };
      }
      const sendWaitMs = Math.max(0, Math.min(3000, Number(action.sendWaitMs ?? 1200)));
      const settleMs = Math.max(0, Math.min(sendWaitMs, Number(action.sendSettleMs ?? (sendWaitMs > 0 ? 120 : 0))));
      if (settleMs > 0) await wait(settleMs);
      const sendDeadline = Date.now() + sendWaitMs;
      let sendInfo = findSendButtonInfo();
      while (!sendInfo.button && Date.now() < sendDeadline) {
        await wait(100);
        sendInfo = findSendButtonInfo();
      }
      if (sendInfo.button) {
        clickedButton = sendInfo.meta;
        if (action.cdpPrepareOnly === true) {
          try { sendInfo.button.scrollIntoView?.({ block: "nearest", inline: "nearest" }); } catch { /* Best effort. */ }
          const vp = getViewportRect(sendInfo.button);
          if (vp.rect && !vp.offsetUnknown) {
            return {
              ok: true,
              stage: "ready_to_click",
              method: "button",
              clickedButton: { ...clickedButton, inSameOriginIframe: vp.inSameOriginIframe },
              clickPoint: {
                x: vp.rect.left + vp.rect.width / 2,
                y: vp.rect.top + vp.rect.height / 2,
              },
              inSameOriginIframe: vp.inSameOriginIframe,
              beforeUserCount: beforeUser.count,
              beforeUserText: beforeUser.text,
              beforeAssistantCount: beforeAssistant.count,
              beforeNonComposerSnippet: messageSnippet(value) && normalizeText(beforeNonComposer).includes(messageSnippet(value)),
            };
          }
          return {
            ok: true,
            stage: "ready_to_click",
            method: "button",
            clickedButton: { ...clickedButton, offsetUnknown: true, inSameOriginIframe: vp.inSameOriginIframe },
            clickPoint: null,
            offsetUnknown: true,
            inSameOriginIframe: vp.inSameOriginIframe,
            beforeUserCount: beforeUser.count,
            beforeUserText: beforeUser.text,
            beforeAssistantCount: beforeAssistant.count,
            beforeNonComposerSnippet: messageSnippet(value) && normalizeText(beforeNonComposer).includes(messageSnippet(value)),
          };
        }
        sendInfo.button.click?.();
        method = "button";
      } else if (action.allowImperative !== false && !inFrame && typeof chat.sendUserMessage === "function") {
        await chat.sendUserMessage({ text: value });
        method = "sendUserMessage";
      } else {
        const composer = findComposer();
        if (composer && action.allowEnterFallback === true && submitViaEnter(composer)) {
          method = "enter";
        } else {
          const d = diagnostics({ buttons: summarizeButtons(12) });
          return {
            ok: false, code: "not_ready", stage: "send_button_not_found",
            reason: `已填入客服输入框，但找不到可用发送按钮（stage=send_button_not_found；${diagText(d)}），请人工检查。`,
            diagnostics: d,
          };
        }
      }
    }
    if (action.verifySend === false) {
      return { ok: true, method, clickedButton, verified: true, verifiedBy: "skipped" };
    }
    const check = await verifyDelivery(value, beforeUser, beforeAssistant, beforeNonComposer);
    if (check.gate) return check.gate;
    if (!check.verified) {
      const composerNow = findComposer();
      const snippet = messageSnippet(value);
      composerStillHasText = !!(composerNow && snippet && normalizeText(readComposerValue(composerNow)).includes(snippet));
      const d = diagnostics({ clickedButton, composerStillHasText, buttons: summarizeButtons(12) });
      return {
        ok: false, code: "not_verified", stage: "send_unverified", method,
        clickedButton, composerStillHasText,
        verified: false, sentAttempted: true,
        reason: `已触发发送（method=${method}）但未在对话中确认消息出现（stage=send_unverified；${diagText(d)}），已拦截假成功，请人工核查。`,
        diagnostics: d,
      };
    }
    return { ok: true, method, clickedButton, verified: true, verifiedBy: check.verifiedBy };
  };
  const escalate = () => clickButton(escalatePatterns);
  const waitForComposerOrDuplicate = async (timeoutMs, { preferComposer = false } = {}) => {
    const deadline = Date.now() + Math.max(0, Math.min(20_000, Number(timeoutMs ?? 8000)));
    while (Date.now() <= deadline) {
      const gate = failIfBlocked();
      if (gate) return { gate };
      if (preferComposer) {
        if (findComposer() && !hasOpenExistingButton()) return { composer: true };
      } else {
        if (hasDuplicatePrompt()) return { duplicate: true };
        if (findComposer()) return { composer: true };
      }
      if (Date.now() >= deadline) break;
      await wait(250);
    }
    if (preferComposer) return { composer: !!findComposer(), duplicate: hasOpenExistingButton() };
    return { composer: !!findComposer(), duplicate: hasDuplicatePrompt() };
  };
  const waitForHistoryList = async (timeoutMs) => {
    const deadline = Date.now() + Math.max(0, Math.min(10_000, Number(timeoutMs ?? 2500)));
    while (Date.now() <= deadline) {
      const gate = failIfBlocked();
      if (gate) return { gate };
      const list = findThreadCandidates();
      if (list.open.length > 0 || list.closed.length > 0) return { list };
      if (emptyHistoryPattern.test(collectNonComposerText(chat))) return { list, empty: true };
      if (Date.now() >= deadline) break;
      await wait(200);
    }
    return { list: findThreadCandidates(), empty: emptyHistoryPattern.test(collectNonComposerText(chat)) };
  };
  const openHistoryPanel = async (timeoutMs) => {
    const existing = findThreadCandidates();
    if (existing.open.length > 0 || existing.closed.length > 0) {
      return { opened: true, alreadyOpen: true, list: existing, historyBtnFound: true, historyBtnMethod: "already_open", historyHeaderVisible: true };
    }
    const histInfo = findHistoryButtonInfo();
    if (!histInfo.button) {
      return {
        opened: false,
        list: existing,
        historyBtnFound: false,
        historyBtnMethod: null,
        historyHeaderVisible: isHistoryListVisible(),
      };
    }
    histInfo.button.click?.();
    const waited = await waitForHistoryList(timeoutMs ?? action.historyWaitMs ?? 2500);
    if (waited.gate) return { gate: waited.gate };
    return {
      opened: true,
      list: waited.list,
      empty: waited.empty,
      historyBtnFound: true,
      historyBtnMethod: histInfo.method,
      historyHeaderVisible: isHistoryListVisible(),
    };
  };
  const waitForThreadContent = async (threadLabel, threadId, timeoutMs) => {
    const waitMs = Math.max(0, Math.min(15_000, Number(timeoutMs ?? action.threadContentWaitMs ?? 6_000)));
    const settleMs = Math.max(0, Math.min(waitMs, Number(action.minBlankSettleMs ?? Math.min(800, waitMs))));
    const startedAt = Date.now();
    const deadline = startedAt + waitMs;
    let blankStablePolls = 0;
    while (Date.now() <= deadline) {
      const gate = failIfBlocked();
      if (gate) return { gate };
      if (!isThreadBlank(threadLabel, threadId)) return { blank: false, confirmed: true };
      const loading = isThreadLoading();
      if (!loading && Date.now() - startedAt >= settleMs) {
        blankStablePolls++;
        if (blankStablePolls >= 2) return { blank: true, confirmed: true };
      } else {
        blankStablePolls = 0;
      }
      if (Date.now() >= deadline) break;
      await wait(200);
    }
    const stillBlank = isThreadBlank(threadLabel, threadId);
    if (!stillBlank) return { blank: false, confirmed: true };
    const loading = isThreadLoading();
    return { blank: true, confirmed: !loading && blankStablePolls >= 2, loading };
  };
  const candidateKeyOf = (item, index) => {
    const id = threadIdOf(item);
    if (id) return `id:${id}`;
    return `lbl:${threadLabelOf(item)}#${index}`;
  };
  const tryOpenThreads = async ({ includeClosed = false } = {}) => {
    const skippedBlankThreads = [];
    const unconfirmedBlankThreads = [];
    const triedKeys = new Set();
    let sawOpen = false;
    const maxAttempts = Math.max(1, Math.min(8, Number(action.maxThreadAttempts ?? 5)));
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const list = findThreadCandidates();
      const pool = includeClosed ? [...list.open, ...list.closed] : list.open;
      if (list.open.length > 0) sawOpen = true;
      const nextIndex = pool.findIndex((item, idx) => {
        const key = candidateKeyOf(item, idx);
        return key && !triedKeys.has(key);
      });
      if (nextIndex < 0) break;
      const next = pool[nextIndex];
      const threadId = threadIdOf(next);
      const threadLabel = threadLabelOf(next);
      triedKeys.add(candidateKeyOf(next, nextIndex));
      next.click?.();
      const waited = await waitForComposerOrDuplicate(action.threadOpenTimeoutMs ?? 8000);
      if (waited.gate) return { error: waited.gate };
      if (waited.duplicate) return { enteredVia: "duplicate", threadId, threadLabel, skippedBlankThreads };
      if (!waited.composer) {
        const re = await openHistoryPanel(action.historyWaitMs ?? 1500);
        if (re.gate) return { error: re.gate };
        if (!re.opened && findBackButton()) {
          findBackButton().click?.();
          await wait(300);
        }
        continue;
      }
      const content = await waitForThreadContent(threadLabel, threadId, action.threadContentWaitMs ?? 6_000);
      if (content.gate) return { error: content.gate };
      if (content.blank) {
        const entry = { threadId: threadId || null, label: threadLabel.slice(0, 120), confirmed: !!content.confirmed, loading: !!content.loading };
        if (content.confirmed) skippedBlankThreads.push(entry);
        else unconfirmedBlankThreads.push(entry);
        const re = await openHistoryPanel(action.historyWaitMs ?? 1500);
        if (re.gate) return { error: re.gate };
        if (!re.opened && findBackButton()) {
          findBackButton().click?.();
          await wait(300);
          const reAfterBack = await openHistoryPanel(action.historyWaitMs ?? 1500);
          if (reAfterBack.gate) return { error: reAfterBack.gate };
        }
        continue;
      }
      return { enteredVia: "existing_thread", threadId, threadLabel, skippedBlankThreads, unconfirmedBlankThreads };
    }
    return { enteredVia: null, sawOpen, skippedBlankThreads, unconfirmedBlankThreads };
  };
  const ensureConversation = async () => {
    const shouldCheckHistory = action.type === "auto" && action.checkHistory !== false;
    const loadDeadline = Date.now() + Math.max(0, Math.min(15_000, Number(action.loadTimeoutMs ?? 4000)));
    while (Date.now() <= loadDeadline) {
      const gate = failIfBlocked();
      if (gate) return { error: gate };
      if (hasDuplicatePrompt()) return { enteredVia: "duplicate" };
      if (shouldCheckHistory && findHistoryButton()) break;
      const { open, closed } = findThreadCandidates();
      if (open.length || closed.length || findButton(newThreadPatterns)) break;
      if (findComposer() && !shouldCheckHistory) return { enteredVia: "composer" };
      if (findComposer() && !findHistoryButton()) {
        // Only treat composer as ready when no Chat history toggle is exposed.
        if (Date.now() + 250 >= loadDeadline) return { enteredVia: "composer" };
      }
      if (!inFrame && getCrossOriginIframe()) {
        return { enteredVia: "cross_origin_iframe" };
      }
      if (Date.now() >= loadDeadline) break;
      await wait(250);
    }
    if (hasDuplicatePrompt()) return { enteredVia: "duplicate" };
    // Always open Chat history FIRST for smart/auto when the toggle is visible,
    // even if ChatKit booted onto a blank "+ Ask a support question..." composer.
    let historyChecked = false;
    let skippedBlankThreads = [];
    let unconfirmedBlankThreads = [];
    let historySawOpen = false;
    if (shouldCheckHistory && findHistoryButton()) {
      historyChecked = true;
      const hist = await openHistoryPanel(action.historyWaitMs ?? 2500);
      if (hist.gate) return { error: hist.gate };
      const attempt = await tryOpenThreads({ includeClosed: false });
      if (attempt.error) return { error: attempt.error };
      skippedBlankThreads = attempt.skippedBlankThreads || [];
      unconfirmedBlankThreads = attempt.unconfirmedBlankThreads || [];
      historySawOpen = !!attempt.sawOpen;
      if (attempt.enteredVia) return attempt;
    }
    const existingList = findThreadCandidates();
    if (existingList.open.length > 0 && !historyChecked) {
      const attempt = await tryOpenThreads({ includeClosed: false });
      if (attempt.error) return { error: attempt.error };
      skippedBlankThreads = [...skippedBlankThreads, ...(attempt.skippedBlankThreads || [])];
      unconfirmedBlankThreads = [...unconfirmedBlankThreads, ...(attempt.unconfirmedBlankThreads || [])];
      historySawOpen = historySawOpen || !!attempt.sawOpen;
      if (attempt.enteredVia) return attempt;
    }
    // Never silently open a duplicate new thread if an existing open thread was still loading
    // or timed out before we could confirm it is genuinely blank.
    if (unconfirmedBlankThreads.length > 0) {
      const d = diagnostics();
      return {
        error: {
          ok: false, code: "not_ready", stage: "thread_loading_timeout",
          reason: `检测到开放工单但内容仍在加载或超时未确认是否为空（stage=thread_loading_timeout；${diagText(d)}），为防止重复新建工单已安全停止，请人工核查。`,
          diagnostics: { ...d, unconfirmedBlankThreads },
        },
      };
    }
    if (historySawOpen && skippedBlankThreads.length === 0 && !findComposer()) {
      const d = diagnostics();
      return {
        error: {
          ok: false, code: "not_ready", stage: "thread_list_stuck",
          reason: `已尝试点击开放工单，但未出现客服输入框（stage=thread_list_stuck；${diagText(d)}），请人工处理。`,
          diagnostics: d,
        },
      };
    }
    if (clickButton(newThreadPatterns)) {
      const waited = await waitForComposerOrDuplicate(action.threadOpenTimeoutMs ?? 8000);
      if (waited.gate) return { error: waited.gate };
      if (waited.duplicate) return { enteredVia: "duplicate", skippedBlankThreads };
      if (waited.composer) return { enteredVia: "new_thread", skippedBlankThreads };
      const d = diagnostics();
      return {
        error: {
          ok: false, code: "not_ready", stage: "composer_not_found",
          reason: `已点击新建对话，但未出现客服输入框（stage=composer_not_found；${diagText(d)}），请人工检查。`,
          diagnostics: d,
        },
      };
    }
    // If a brand-new account opened an empty Chat history panel with no "New conversation"
    // button, close/back out of the history panel to return to the composer.
    if (historyChecked && !findComposer()) {
      const backBtn = findBackButton() || findButton([/^close$/i, /^关闭$/i, /close\s+history/i, /关闭历史/i]) || findHistoryButton();
      if (backBtn) {
        backBtn.click?.();
        const waited = await waitForComposerOrDuplicate(Math.min(4000, action.threadOpenTimeoutMs ?? 4000));
        if (waited.gate) return { error: waited.gate };
        if (waited.duplicate) return { enteredVia: "duplicate", skippedBlankThreads };
        if (waited.composer) return { enteredVia: "new_thread", skippedBlankThreads };
      }
    }
    if (findComposer()) {
      return { enteredVia: historyChecked ? "new_thread" : "composer", skippedBlankThreads };
    }
    const d = diagnostics();
    if (existingList.open.length || existingList.closed.length || d.hasNewThreadButton || historySawOpen) {
      return {
        error: {
          ok: false, code: "not_ready", stage: "thread_list_stuck",
          reason: `停留在客服会话列表或首页，无法进入开放工单或新建对话（stage=thread_list_stuck；${diagText(d)}），请人工处理。`,
          diagnostics: d,
        },
      };
    }
    if (!inFrame && d.hasCrossOriginIframe) {
      return { enteredVia: "cross_origin_iframe" };
    }
    return {
      error: {
        ok: false, code: "not_ready", stage: "composer_not_found",
        reason: `找不到客服输入框或发送按钮（stage=composer_not_found；${diagText(d)}），请人工检查。`,
        diagnostics: d,
      },
    };
  };

  if (action.type === "inspect") {
    const gate = failIfBlocked();
    if (gate) return gate;
    return { ok: true, stage: "inspected", diagnostics: diagnostics() };
  }
  if (action.type === "click_prepared_send") {
    const value = String(action.text || "");
    const beforeUser = { count: Number(action.beforeUserCount || 0), text: String(action.beforeUserText || "") };
    const beforeAssistant = { count: Number(action.beforeAssistantCount || 0), text: "" };
    const sendInfo = findSendButtonInfo();
    if (!sendInfo.button) {
      const d = diagnostics({ buttons: summarizeButtons(12) });
      return {
        ok: false, code: "not_ready", stage: "send_button_not_found",
        reason: `已填入客服输入框，但找不到可用发送按钮（stage=send_button_not_found；${diagText(d)}），请人工检查。`,
        diagnostics: d,
      };
    }
    sendInfo.button.click?.();
    const snippet = messageSnippet(value);
    const verifyTimeoutMs = Math.max(0, Math.min(12_000, Number(action.verifySendTimeoutMs ?? 4_500)));
    const verifyDeadline = Date.now() + verifyTimeoutMs;
    while (Date.now() <= verifyDeadline) {
      const gate = failIfBlocked();
      if (gate) return gate;
      const afterUser = getUserSnapshot();
      const afterAssistant = getAssistantSnapshot();
      if (afterUser.count > beforeUser.count) return { ok: true, stage: "sent", method: "button", clickedButton: sendInfo.meta, verified: true, verifiedBy: "user_bubble_count" };
      if (snippet && afterUser.text && normalizeText(afterUser.text).includes(snippet) && !normalizeText(beforeUser.text).includes(snippet)) {
        return { ok: true, stage: "sent", method: "button", clickedButton: sendInfo.meta, verified: true, verifiedBy: "user_bubble_text" };
      }
      if (afterAssistant.count > beforeAssistant.count) return { ok: true, stage: "sent", method: "button", clickedButton: sendInfo.meta, verified: true, verifiedBy: "assistant_reply" };
      if (snippet && !action.beforeNonComposerSnippet && normalizeText(collectNonComposerText(chat)).includes(snippet)) {
        return { ok: true, stage: "sent", method: "button", clickedButton: sendInfo.meta, verified: true, verifiedBy: "conversation_text" };
      }
      if (Date.now() >= verifyDeadline) break;
      await wait(150);
    }
    const composerNow = findComposer();
    const composerStillHasText = !!(composerNow && snippet && normalizeText(readComposerValue(composerNow)).includes(snippet));
    const d = diagnostics({ clickedButton: sendInfo.meta, composerStillHasText, buttons: summarizeButtons(12) });
    return {
      ok: false, code: "not_verified", stage: "send_unverified", method: "button",
      clickedButton: sendInfo.meta, composerStillHasText,
      verified: false, sentAttempted: true,
      reason: `已触发发送（method=button）但未在对话中确认消息出现（stage=send_unverified；${diagText(d)}），已拦截假成功，请人工核查。`,
      diagnostics: d,
    };
  }
  if (action.type === "verify_send") {
    const value = String(action.text || "");
    const beforeUser = { count: Number(action.beforeUserCount || 0), text: String(action.beforeUserText || "") };
    const beforeAssistant = { count: Number(action.beforeAssistantCount || 0), text: "" };
    const snippet = messageSnippet(value);
    const verifyTimeoutMs = Math.max(0, Math.min(12_000, Number(action.verifySendTimeoutMs ?? 4_500)));
    const verifyDeadline = Date.now() + verifyTimeoutMs;
    while (Date.now() <= verifyDeadline) {
      const gate = failIfBlocked();
      if (gate) return gate;
      const afterUser = getUserSnapshot();
      const afterAssistant = getAssistantSnapshot();
      if (afterUser.count > beforeUser.count) return { ok: true, stage: "sent", method: "cdp_button", verified: true, verifiedBy: "user_bubble_count" };
      if (snippet && afterUser.text && normalizeText(afterUser.text).includes(snippet) && !normalizeText(beforeUser.text).includes(snippet)) {
        return { ok: true, stage: "sent", method: "cdp_button", verified: true, verifiedBy: "user_bubble_text" };
      }
      if (afterAssistant.count > beforeAssistant.count) return { ok: true, stage: "sent", method: "cdp_button", verified: true, verifiedBy: "assistant_reply" };
      if (snippet && !action.beforeNonComposerSnippet && normalizeText(collectNonComposerText(chat)).includes(snippet)) {
        return { ok: true, stage: "sent", method: "cdp_button", verified: true, verifiedBy: "conversation_text" };
      }
      if (Date.now() >= verifyDeadline) break;
      await wait(150);
    }
    const composerNow = findComposer();
    const composerStillHasText = !!(composerNow && snippet && normalizeText(readComposerValue(composerNow)).includes(snippet));
    const d = diagnostics({ clickedButton: action.clickedButton || null, composerStillHasText, buttons: summarizeButtons(12) });
    return {
      ok: false, code: "not_verified", stage: "send_unverified", method: "cdp_button",
      clickedButton: action.clickedButton || null, composerStillHasText,
      verified: false, sentAttempted: true,
      reason: `已触发发送（method=cdp_button）但未在对话中确认消息出现（stage=send_unverified；${diagText(d)}），已拦截假成功，请人工核查。`,
      diagnostics: d,
    };
  }
  if (action.type === "sync") {
    const gate = failIfBlocked();
    if (gate) return gate;
    const syncLoadTimeoutMs = Math.max(0, Math.min(20_000, Number(action.loadTimeoutMs ?? (inFrame ? 12_000 : 0))));
    if (syncLoadTimeoutMs > 0) {
      const syncLoadStart = Date.now();
      const syncLoadDeadline = syncLoadStart + syncLoadTimeoutMs;
      const syncGraceMs = Math.min(1_500, syncLoadTimeoutMs);
      while (Date.now() <= syncLoadDeadline) {
        const waitGate = failIfBlocked();
        if (waitGate) return waitGate;
        if (findHistoryButtonInfo().button) break;
        const t = findThreadCandidates();
        if (t.open.length > 0 || t.closed.length > 0) break;
        if (isHistoryListVisible()) break;
        if (emptyHistoryPattern.test(collectNonComposerText(chat))) break;
        const readyComplete = typeof document === "undefined" || !document.readyState || document.readyState === "complete";
        if (findComposer() && readyComplete && Date.now() - syncLoadStart >= syncGraceMs) break;
        if (Date.now() >= syncLoadDeadline) break;
        await wait(250);
      }
    }
    const openedThreads = [];
    const skippedBlankThreads = [];
    const visitedKeys = new Set();
    const maxSyncThreads = Math.max(1, Math.min(8, Number(action.maxSyncThreads ?? 4)));
    const hist = await openHistoryPanel(action.historyWaitMs ?? 3000);
    if (hist.gate) return hist.gate;
    const initialList = findThreadCandidates();
    const candidateCount = initialList.open.length + initialList.closed.length;
    if (candidateCount === 0) {
      const currentBlank = isThreadBlank();
      const buttons = summarizeButtons(12);
      const d = diagnostics({ historyBtnFound: hist.historyBtnFound, historyBtnMethod: hist.historyBtnMethod, historyHeaderVisible: hist.historyHeaderVisible, buttons });
      if (!hist.opened && currentBlank) {
        return {
          ok: false,
          code: "not_ready",
          stage: "history_button_not_found",
          reason: `未找到时钟/历史按钮（stage=history_button_not_found；${diagText(d)}），请人工核查。`,
          openedThreads,
          skippedBlankThreads,
          candidateCount: 0,
          diagnostics: d,
        };
      }
      if (hist.opened && !hist.empty && !hist.historyHeaderVisible && currentBlank) {
        return {
          ok: false,
          code: "not_ready",
          stage: "history_open_failed",
          reason: `已点击历史按钮（method=${hist.historyBtnMethod}），但未打开 Chat history 列表（stage=history_open_failed；${diagText(d)}），请人工核查。`,
          openedThreads,
          skippedBlankThreads,
          candidateCount: 0,
          diagnostics: d,
        };
      }
      if (hist.opened && !hist.empty && hist.historyHeaderVisible) {
        return {
          ok: false,
          code: "not_ready",
          stage: "history_list_no_candidates",
          reason: `历史列表已打开（groups=${d.groupHeaders.join("/") || "none"}），但未识别到可点击条目（stage=history_list_no_candidates；${diagText(d)}），请人工核查。`,
          openedThreads,
          skippedBlankThreads,
          candidateCount: 0,
          diagnostics: d,
        };
      }
      if (!currentBlank) {
        openedThreads.push({ threadId: null, label: "current", isBlank: false });
      }
      return {
        ok: true,
        stage: currentBlank ? "sync_empty" : "current_thread_only",
        openedThreads,
        skippedBlankThreads,
        candidateCount: 0,
        diagnostics: d,
      };
    }
    const initialPool = [...initialList.open, ...initialList.closed];
    const preferredFound = new Set(initialPool.map(item => threadIdOf(item)).filter(id => id && preferredThreadIds.includes(id)));
    const preferredVisited = new Set();
    for (let i = 0; i < maxSyncThreads; i++) {
      if (i > 0) {
        const re = await openHistoryPanel(action.historyWaitMs ?? 1500);
        if (re.gate) return re.gate;
        if (!re.opened && findBackButton()) {
          findBackButton().click?.();
          await wait(300);
          const re2 = await openHistoryPanel(action.historyWaitMs ?? 1500);
          if (re2.gate) return re2.gate;
        }
      }
      const list = findThreadCandidates();
      const pool = [...list.open, ...list.closed];
      const nextIndex = pool.findIndex((item, idx) => {
        const key = candidateKeyOf(item, idx);
        return key && !visitedKeys.has(key);
      });
      if (nextIndex < 0) break;
      const next = pool[nextIndex];
      const threadId = threadIdOf(next);
      const threadLabel = threadLabelOf(next);
      visitedKeys.add(candidateKeyOf(next, nextIndex));
      next.click?.();
      await waitForComposerOrDuplicate(action.threadOpenTimeoutMs ?? 4000);
      const content = await waitForThreadContent(threadLabel, threadId, action.syncThreadWaitMs ?? 2000);
      if (content.gate) return content.gate;
      openedThreads.push({ threadId: threadId || null, label: threadLabel.slice(0, 120), isBlank: !!content.blank });
      if (content.blank) skippedBlankThreads.push({ threadId: threadId || null, label: threadLabel.slice(0, 120) });
      else if (threadId && preferredFound.has(threadId)) preferredVisited.add(threadId);
      // Stop early only after every discovered preferred thread has been visited.
      if (preferredFound.size > 0 && preferredVisited.size >= preferredFound.size) break;
    }
    return failIfBlocked() || {
      ok: true,
      stage: "synced_dom",
      openedThreads,
      skippedBlankThreads,
      candidateCount,
      diagnostics: diagnostics(),
    };
  }
  if (action.type === "fill_send") {
    const gate = failIfBlocked();
    if (gate) return gate;
    if (!findComposer()) {
      const nav = await ensureConversation();
      if (nav.error) return nav.error;
    }
    const sent = await send(String(action.text || ""));
    if (!sent.ok) return sent;
    if (sent.stage === "ready_to_click") return sent;
    return failIfBlocked() || { ok: true, stage: "sent", method: sent.method, clickedButton: sent.clickedButton || null, verified: sent.verified, verifiedBy: sent.verifiedBy };
  }
  if (action.type === "escalate") {
    const gate = failIfBlocked();
    if (gate) return gate;
    if (!escalate()) {
      const d = diagnostics();
      return {
        ok: false, code: "not_found", stage: "escalate_not_found",
        reason: `当前页面没有找到转人工按钮（stage=escalate_not_found；${diagText(d)}）。`,
        diagnostics: d,
      };
    }
    return failIfBlocked() || { ok: true, stage: "escalated" };
  }
  if (action.type !== "auto") return { ok: false, code: "invalid_action", stage: "invalid_action", reason: "未知的客服 DOM 操作。" };
  const followup = String(action.followup || "");
  if (!followup) return { ok: false, code: "invalid_action", stage: "invalid_action", reason: "缺少跟进文案。" };

  const initialGate = failIfBlocked();
  if (initialGate) return initialGate;

  const nav = await ensureConversation();
  if (nav.error) return nav.error;

  const handleDuplicate = async () => {
    if (!clickButton(openExistingPatterns)) {
      const d = diagnostics();
      return {
        ok: false, code: "manual_intervention", stage: "duplicate_unresolved",
        reason: `检测到重复工单提示，但无法安全打开现有工单（stage=duplicate_unresolved；${diagText(d)}）。`,
        diagnostics: d,
      };
    }
    await wait(Math.min(1200, Math.max(0, Number(action.duplicateWaitMs ?? 1200))));
    const waited = await waitForComposerOrDuplicate(action.threadOpenTimeoutMs ?? 8000, { preferComposer: true });
    if (waited.gate) return waited.gate;
    if (!waited.composer) {
      const d = diagnostics();
      return {
        ok: false, code: "not_ready", stage: "composer_not_found",
        reason: `现有工单已打开，但找不到客服输入框（stage=composer_not_found；${diagText(d)}）。`,
        diagnostics: d,
      };
    }
    const sent = await send(followup);
    if (!sent.ok) return { ...sent, enteredVia: "duplicate" };
    await wait(Math.min(800, Math.max(0, Number(action.escalateWaitMs ?? 800))));
    const escalated = escalate();
    return failIfBlocked() || { ok: true, stage: escalated ? "followed_up_and_escalated" : "followed_up", enteredVia: "duplicate", method: sent.method, verified: sent.verified, verifiedBy: sent.verifiedBy };
  };

  if (nav.enteredVia === "duplicate" || hasDuplicatePrompt()) {
    return handleDuplicate();
  }
  if (nav.enteredVia === "existing_thread") {
    const sent = await send(followup);
    if (!sent.ok) return { ...sent, enteredVia: "existing_thread", threadId: nav.threadId || null, skippedBlankThreads: nav.skippedBlankThreads || [] };
    await wait(Math.min(800, Math.max(0, Number(action.escalateWaitMs ?? 800))));
    const escalated = escalate();
    return failIfBlocked() || { ok: true, stage: escalated ? "followed_up_and_escalated" : "followed_up", enteredVia: "existing_thread", threadId: nav.threadId || null, skippedBlankThreads: nav.skippedBlankThreads || [], method: sent.method, verified: sent.verified, verifiedBy: sent.verifiedBy };
  }

  const isGenerating = () => {
    const stopBtn = findButtons().find(item => matchesAnyLabel(item, [/stop\s*(generating|responding)?/i, /停止生成/i, /停止回复/i]));
    if (stopBtn) return true;
    return nodes().some(node => {
      if (insideComposer(node) || isInsideMessageBubble(node)) return false;
      if (node.getAttribute?.("aria-busy") === "true") return true;
      if (node.getAttribute?.("role") === "progressbar") return true;
      const testId = String(node.getAttribute?.("data-testid") || "");
      const cls = String(node.getAttribute?.("class") || "");
      if (/(typing|thinking|generating|streaming|spinner)/i.test(`${testId} ${cls}`)) return true;
      const kids = node.children;
      if (kids && kids.length > 0) return false;
      const txt = String(node.innerText || node.textContent || "").trim();
      return txt.length > 0 && txt.length <= 32 && /^(thinking|typing|generating|正在思考|正在输入|正在生成)[.…\s]*$/i.test(txt);
    });
  };
  const stripDraftEcho = (fullText, draftText, extraEchoes = []) => {
    let out = normalizeText(fullText);
    for (const raw of [draftText, ...extraEchoes]) {
      const target = normalizeText(raw);
      if (!target) continue;
      out = out.split(target).join(" ");
      // Also strip sentence-level fragments when ChatKit wraps paragraphs differently.
      for (const part of target.split(/(?<=[.!?。！？])\s+/)) {
        const piece = part.trim();
        if (piece.length >= 20) out = out.split(piece).join(" ");
      }
    }
    return stripUiChrome(out.replace(/\s+/g, " ").trim());
  };
  const newMeaningfulDiff = (current, base) => {
    const curWords = String(current || "").split(/\s+/).filter(Boolean);
    const baseSet = new Set(String(base || "").split(/\s+/).filter(Boolean));
    return curWords.filter(word => !baseSet.has(word)).join(" ").trim();
  };
  const draftText = String(action.draft || "");
  const beforeAssistant = getAssistantSnapshot();
  const beforeReplyBase = stripDraftEcho(collectNonComposerText(chat), draftText, [getUserSnapshot().text]);

  const firstSend = await send(draftText);
  if (!firstSend.ok) return { ...firstSend, enteredVia: nav.enteredVia, skippedBlankThreads: nav.skippedBlankThreads || [] };
  const replyWaitMs = Math.min(120_000, Math.max(100, Number(action.replyTimeoutMs) || 90_000));
  const pollMs = Math.min(1000, Math.max(50, Number(action.pollIntervalMs) || 1000));
  const minStablePolls = Math.max(1, Math.min(5, Number(action.minReplyStablePolls) || 2));
  const deadline = Date.now() + replyWaitMs;
  let lastCandidate = "";
  let stablePolls = 0;
  let gotReply = false;
  while (Date.now() < deadline) {
    await wait(pollMs);
    const gate = failIfBlocked();
    if (gate) return { ...gate, sentFirst: true };
    if (hasOpenExistingButton()) return handleDuplicate();
    const assistant = getAssistantSnapshot();
    let candidate = "";
    if (assistant.count > beforeAssistant.count || (assistant.text && assistant.text !== beforeAssistant.text)) {
      candidate = assistant.text;
    } else {
      const stripped = stripDraftEcho(collectNonComposerText(chat), draftText, [getUserSnapshot().text]);
      const diff = newMeaningfulDiff(stripped, beforeReplyBase);
      if (diff.length >= 12) candidate = diff;
    }
    if (!candidate || isGenerating()) {
      lastCandidate = candidate;
      stablePolls = 0;
      continue;
    }
    if (candidate === lastCandidate) stablePolls++;
    else { lastCandidate = candidate; stablePolls = 1; }
    if (stablePolls >= minStablePolls) { gotReply = true; break; }
  }
  if (!gotReply) {
    const d = diagnostics();
    return {
      ok: false, code: "timeout", stage: "reply_timeout", sentFirst: true,
      reason: `等待客服回复超时，已安全停止（stage=reply_timeout；${diagText(d)}）。`,
      diagnostics: d,
    };
  }
  const secondSend = await send(followup);
  if (!secondSend.ok) {
    return {
      ...secondSend,
      sentFirst: true,
      enteredVia: nav.enteredVia,
      skippedBlankThreads: nav.skippedBlankThreads || [],
      reason: `客服已回复，但发送跟进失败：${secondSend.reason}`,
    };
  }
  await wait(Math.min(800, Math.max(0, Number(action.escalateWaitMs ?? 800))));
  const escalated = escalate();
  return failIfBlocked() || {
    ok: true,
    stage: escalated ? "sent_and_escalated" : "followed_up",
    enteredVia: nav.enteredVia,
    skippedBlankThreads: nav.skippedBlankThreads || [],
    method: secondSend.method,
    verified: !!(firstSend.verified && secondSend.verified),
    verifiedBy: secondSend.verifiedBy || firstSend.verifiedBy,
  };
}

// Recursively collects frames from CDP Page.getFrameTree.
function flattenFrameTree(node, out = []) {
  if (!node) return out;
  if (node.frame) out.push(node.frame);
  for (const child of node.childFrames || []) flattenFrameTree(child, out);
  return out;
}

// Coordinates main-page inspection, ChatKit widget expansion, cross-origin iframe
// execution (both OOPIF via Target.getTargets and same-process via Page.getFrameTree
// + Page.createIsolatedWorld), closed shadow root piercing via CDP DOM.getDocument,
// optional trusted CDP mouse click for fill_send, and imperative ChatKit API fallback.
export async function runAppealDomAction(action, {
  send,
  evaluate,
  mainSessionId,
  getReplySeq = () => 0,
  getUserMessageSeq = () => 0,
  getMessageSeq = () => 0,
  getSnapshotSeq = () => 0,
  isStopped = () => false,
  useCdpClick = false,
} = {}) {
  const beforeReplySeq = getReplySeq();
  const beforeUserSeq = getUserMessageSeq();
  const beforeMessageSeq = getMessageSeq();
  const beforeSnapshotSeq = getSnapshotSeq();
  const frameErrors = [];
  const enumeratedFrames = [];
  const seenEnumerated = new Set();
  const recordFrameError = (label, err) => {
    const safe = sanitizeDiagError(err);
    if (safe && frameErrors.length < 8) frameErrors.push(`${label}:${safe}`);
  };
  const recordEnumeratedFrame = (source, rawUrl) => {
    const clean = sanitizeDiagUrl(rawUrl);
    if (!clean || clean === "about:blank") return;
    const key = `${source}:${clean}`;
    if (seenEnumerated.has(key) || enumeratedFrames.length >= 16) return;
    seenEnumerated.add(key);
    enumeratedFrames.push({ source, url: clean });
  };

  const waitForSendReceipt = async (timeoutMs = 2_000, refUserSeq = beforeUserSeq, refReplySeq = beforeReplySeq) => {
    const deadline = Date.now() + Math.max(0, Math.min(10_000, Number(timeoutMs)));
    while (Date.now() <= deadline) {
      if (isStopped()) return false;
      if (getUserMessageSeq() > refUserSeq || getReplySeq() > refReplySeq) return true;
      if (Date.now() >= deadline) break;
      await pause(200);
    }
    return getUserMessageSeq() > refUserSeq || getReplySeq() > refReplySeq;
  };
  const waitForSyncCapture = async (timeoutMs = 4_000) => {
    const deadline = Date.now() + Math.max(0, Math.min(15_000, Number(timeoutMs)));
    let stable = 0;
    let prev = -1;
    while (Date.now() <= deadline) {
      if (isStopped()) break;
      const cur = getMessageSeq() + getSnapshotSeq();
      if (cur > beforeMessageSeq + beforeSnapshotSeq) {
        if (cur === prev) { stable++; if (stable >= 3) break; }
        else { prev = cur; stable = 0; }
      }
      if (Date.now() >= deadline) break;
      await pause(300);
    }
  };
  const extraDiagContext = (probeStats = null) => ({
    ...(enumeratedFrames.length ? { enumeratedFrames: enumeratedFrames.slice(0, 10) } : {}),
    ...(frameErrors.length ? { frameErrors: frameErrors.slice(0, 6) } : {}),
    ...(probeStats ? {
      closedShadowRoots: probeStats.closedShadowRoots || 0,
      openShadowRoots: probeStats.openShadowRoots || 0,
      ...(probeStats.iframeUrls?.length ? { piercedIframeUrls: probeStats.iframeUrls.slice(0, 6) } : {}),
      ...(probeStats.error ? { probeError: probeStats.error } : {}),
    } : {}),
  });
  const appendReasonContext = (result) => {
    if (!result || result.ok || typeof result.reason !== "string") return result;
    const d = result.diagnostics || {};
    const extras = [];
    if (d.execTarget && !result.reason.includes("exec=")) extras.push(`exec=${d.execTarget}`);
    if (d.closedShadowRoots > 0 && !result.reason.includes("closedShadow=")) extras.push(`closedShadow=${d.closedShadowRoots}`);
    if (Array.isArray(d.enumeratedFrames) && d.enumeratedFrames.length && !result.reason.includes("frames=")) {
      extras.push(`frames=${d.enumeratedFrames.map(f => { try { return new URL(f.url).hostname; } catch { return f.url; } }).slice(0, 4).join("/")}`);
    }
    if (Array.isArray(d.frameErrors) && d.frameErrors.length && !result.reason.includes("err=")) {
      extras.push(`err=${d.frameErrors[0].slice(0, 80)}`);
    }
    if (!extras.length) return result;
    if (result.reason.includes("）")) {
      return { ...result, reason: result.reason.replace("）", `；${extras.join(", ")}）`) };
    }
    return { ...result, reason: `${result.reason}（${extras.join(", ")}）` };
  };
  const annotateExec = (result, execTarget, extra = {}) => {
    if (!result || typeof result !== "object") return result;
    const diagnostics = result.diagnostics && typeof result.diagnostics === "object"
      ? { ...result.diagnostics, execTarget, ...extra }
      : { execTarget, ...extra };
    return appendReasonContext({ ...result, execTarget, diagnostics });
  };
  const finalizeOutcome = async (result, execTarget = "main_page", extra = {}) => {
    const annotated = annotateExec(result, execTarget, extra);
    if (action.type === "sync" && annotated?.ok) {
      await waitForSyncCapture(action.syncCaptureWaitMs ?? 2_000);
      return annotateExec(annotated, execTarget, {
        ...extra,
        messageSeqDelta: getMessageSeq() - beforeMessageSeq,
        snapshotSeqDelta: getSnapshotSeq() - beforeSnapshotSeq,
      });
    }
    if (annotated?.stage === "send_unverified" && annotated?.sentAttempted) {
      const canRescueAuto = action.type === "auto"
        && (annotated.enteredVia === "existing_thread" || annotated.enteredVia === "duplicate" || annotated.sentFirst === true);
      if (action.type === "fill_send" || canRescueAuto) {
        if (await waitForSendReceipt(action.sendReceiptWaitMs ?? 2_000)) {
          return {
            ...annotated,
            ok: true,
            stage: action.type === "fill_send" ? "sent" : "followed_up",
            verified: true,
            verifiedBy: "capture",
          };
        }
      }
    }
    return annotated;
  };
  const dispatchCdpClickAt = async (targetSessionId, x, y) => {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" }, targetSessionId, 5_000);
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, targetSessionId, 5_000);
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, targetSessionId, 5_000);
  };
  const resolveFrameOffsetViaCdp = async (targetSessionId, frameId, frameUrl, frameParentMap = null) => {
    // Prefer CDP DOM.getFrameOwner + DOM.getBoxModel (pierces both open and closed shadow roots).
    if (frameId) {
      try { await send("DOM.enable", {}, targetSessionId, 5_000); } catch { /* Optional if already enabled. */ }
      let totalX = 0;
      let totalY = 0;
      let curId = frameId;
      let resolvedAny = false;
      const seen = new Set();
      for (let depth = 0; curId && !seen.has(curId) && depth < 8; depth++) {
        seen.add(curId);
        try {
          const owner = await send("DOM.getFrameOwner", { frameId: curId }, targetSessionId, 5_000);
          const backendNodeId = owner?.backendNodeId;
          if (!backendNodeId) return null;
          let quad = null;
          try {
            const box = await send("DOM.getBoxModel", { backendNodeId }, targetSessionId, 5_000);
            quad = box?.model?.content || null;
          } catch {
            const quads = await send("DOM.getContentQuads", { backendNodeId }, targetSessionId, 5_000);
            quad = quads?.quads?.[0] || null;
          }
          if (!Array.isArray(quad) || quad.length < 2 || !Number.isFinite(quad[0]) || !Number.isFinite(quad[1])) {
            return null;
          }
          totalX += quad[0];
          totalY += quad[1];
          resolvedAny = true;
          const parentId = frameParentMap?.get(curId) || null;
          if (!parentId || parentId === "__main__") break;
          curId = parentId;
        } catch (err) {
          recordFrameError("frame_owner_offset", err);
          return null;
        }
      }
      if (resolvedAny) return { x: totalX, y: totalY };
    }
    // Secondary fallback: pierce open shadowRoot + nested same-origin iframes in JS (never return silent {0,0}).
    if (frameUrl) {
      try {
        const jsOffset = await evaluate(`(()=>{const targetUrl=${JSON.stringify(frameUrl)};const walk=(root,ox,oy,seen)=>{if(!root||seen.has(root))return null;seen.add(root);const nodes=[];const collect=r=>{if(!r)return;if(r.shadowRoot)collect(r.shadowRoot);for(const n of r.querySelectorAll?.("*")||[]){nodes.push(n);if(n.shadowRoot)collect(n.shadowRoot);}};collect(root);for(const n of nodes){if(n.tagName!=="IFRAME")continue;const src=n.getAttribute?.("src")||n.src||"";const r=n.getBoundingClientRect();const cs=n.ownerDocument?.defaultView?.getComputedStyle?.(n);const px=ox+r.left+Number(n.clientLeft||0)+(cs?parseFloat(cs.paddingLeft)||0:0);const py=oy+r.top+Number(n.clientTop||0)+(cs?parseFloat(cs.paddingTop)||0:0);if(src===targetUrl||n.src===targetUrl)return {x:px,y:py};try{if(n.contentDocument){const hit=walk(n.contentDocument,px,py,seen);if(hit)return hit;}}catch{}}return null;};return walk(document,0,0,new Set());})()`, targetSessionId, 5_000);
        if (jsOffset && Number.isFinite(jsOffset.x) && Number.isFinite(jsOffset.y)) {
          return { x: jsOffset.x, y: jsOffset.y };
        }
      } catch (err) {
        recordFrameError("frame_js_offset", err);
      }
    }
    return null;
  };
  const evalInClosedShadows = async (probeStats, targetSessionId, actionPayload, execLabel, { contextId = undefined, frameFilterId = null } = {}) => {
    const entries = Array.isArray(probeStats?.closedShadowEntries) && probeStats.closedShadowEntries.length
      ? probeStats.closedShadowEntries
      : (Array.isArray(probeStats?.closedShadowBackendNodeIds) ? probeStats.closedShadowBackendNodeIds.map(id => ({ backendNodeId: id, frameId: null })) : []);
    const ids = entries
      .filter(entry => entry?.backendNodeId && entry.frameId === frameFilterId)
      .map(entry => entry.backendNodeId);
    if (!ids.length) return null;
    const budgetDeadline = Date.now() + Math.max(500, Math.min(8_000, Number(action.closedShadowBudgetMs ?? 6_000)));
    for (const backendNodeId of ids) {
      if (isStopped()) break;
      const remaining = budgetDeadline - Date.now();
      if (remaining <= 0) break;
      let objectId = null;
      try {
        const resolved = await send("DOM.resolveNode", {
          backendNodeId,
          ...(contextId ? { executionContextId: contextId } : {}),
        }, targetSessionId, Math.min(5_000, remaining));
        objectId = resolved?.object?.objectId || null;
        if (!objectId) continue;
        const perNodeTimeout = Math.max(200, Math.min(1_500, budgetDeadline - Date.now()));
        const callRes = await send("Runtime.callFunctionOn", {
          objectId,
          functionDeclaration: performAppealDomAction.toString(),
          arguments: [{ value: {
            ...actionPayload,
            inFrame: true,
            useThisAsRoot: true,
            loadTimeoutMs: Math.min(Number(actionPayload.loadTimeoutMs ?? 1_500), perNodeTimeout),
            historyWaitMs: Math.min(Number(actionPayload.historyWaitMs ?? 1_500), perNodeTimeout),
          } }],
          awaitPromise: true,
          returnByValue: true,
        }, targetSessionId, Math.max(12_000, perNodeTimeout + 10_000));
        if (callRes?.exceptionDetails) {
          recordFrameError("closed_shadow_eval", callRes.exceptionDetails.exception?.description || callRes.exceptionDetails.text || "exception");
          continue;
        }
        const val = callRes?.result?.value;
        if (val?.ok || (val?.stage && !["history_button_not_found", "composer_not_found", "widget_missing", "widget_collapsed"].includes(val.stage))) {
          return { result: val, execLabel: `${execLabel}_closed_shadow` };
        }
      } catch (err) {
        recordFrameError("closed_shadow_resolve", err);
      } finally {
        if (objectId) {
          try { await send("Runtime.releaseObject", { objectId }, targetSessionId, 5_000); } catch { /* Already released. */ }
        }
      }
    }
    return null;
  };
  const fallbackDomClickPrepared = async (prep, evalFn, verifyPayload, execTarget, extraDiag, reasonTag) => {
    const clickRes = await evalFn({
      ...verifyPayload,
      type: "click_prepared_send",
      text: action.text,
      beforeUserCount: prep.beforeUserCount,
      beforeUserText: prep.beforeUserText,
      beforeAssistantCount: prep.beforeAssistantCount,
      beforeNonComposerSnippet: prep.beforeNonComposerSnippet,
    });
    return finalizeOutcome(clickRes, execTarget, { ...extraDiag, cdpClickSkipped: reasonTag });
  };
  const completeCdpClick = async (prep, targetSessionId, evalFn, verifyPayload, execTarget, extraDiag, offset = { x: 0, y: 0 }, maxBounds = VIEWPORT) => {
    if (!prep?.clickPoint || !offset || !Number.isFinite(prep.clickPoint.x) || !Number.isFinite(prep.clickPoint.y) || !Number.isFinite(offset.x) || !Number.isFinite(offset.y)) {
      return fallbackDomClickPrepared(prep, evalFn, verifyPayload, execTarget, extraDiag, "offset_unknown");
    }
    const x = prep.clickPoint.x + offset.x;
    const y = prep.clickPoint.y + offset.y;
    if (maxBounds && (x < 0 || y < 0 || x >= maxBounds.width || y >= maxBounds.height)) {
      return fallbackDomClickPrepared(prep, evalFn, verifyPayload, execTarget, extraDiag, "out_of_viewport");
    }
    try {
      await dispatchCdpClickAt(targetSessionId, x, y);
    } catch (err) {
      recordFrameError("cdp_click", err);
      return finalizeOutcome({
        ok: false, code: "not_verified", stage: "send_unverified", method: "cdp_button",
        clickedButton: prep.clickedButton || null, verified: false, sentAttempted: false,
        reason: `CDP 点击发送按钮失败（stage=send_unverified；err=${sanitizeDiagError(err)}），请人工核查。`,
        diagnostics: { clickedButton: prep.clickedButton || null, ...extraDiag },
      }, execTarget, extraDiag);
    }
    const verifyRes = await evalFn({
      ...verifyPayload,
      type: "verify_send",
      text: action.text,
      clickedButton: prep.clickedButton || null,
      beforeUserCount: prep.beforeUserCount,
      beforeUserText: prep.beforeUserText,
      beforeAssistantCount: prep.beforeAssistantCount,
      beforeNonComposerSnippet: prep.beforeNonComposerSnippet,
    });
    return finalizeOutcome(verifyRes, execTarget, extraDiag);
  };

  const inspect = await evaluate(
    `(${inspectAppealPage.toString()})(${JSON.stringify({ expandTimeoutMs: 12_000, iframeWaitMs: action.iframeWaitMs ?? 8_000 })})`,
    mainSessionId,
    25_000
  );
  if (!inspect?.ok) return inspect;

  // Probe pierced DOM on main session when no iframe was visible in light/open-shadow DOM
  // or during read-only sync so closed shadow roots & nested iframes are discovered.
  let mainProbe = null;
  if (typeof send === "function" && (!inspect.hasIframe || action.type === "sync")) {
    mainProbe = await probeDomTreeViaCdp(send, mainSessionId);
    if (mainProbe.error) recordFrameError("main_dom_probe", mainProbe.error);
    for (const url of mainProbe.iframeUrls) recordEnumeratedFrame("pierced_dom", url);
  }

  const effectiveHasIframe = !!(inspect.hasIframe || mainProbe?.firstIframeSrc);
  const effectiveIframeSrc = inspect.iframeSrc || mainProbe?.firstIframeSrc || "";
  const effectiveIframeOrigin = inspect.iframeOrigin || mainProbe?.firstIframeOrigin || "";
  const effectiveIframeSameOrigin = inspect.hasIframe ? inspect.iframeSameOrigin : (
    effectiveIframeOrigin && inspect.url ? (() => { try { return new URL(inspect.url).origin === effectiveIframeOrigin; } catch { return false; } })() : false
  );

  const sanitizedDiagnostics = info => ({
    ...info,
    iframeSrc: undefined,
    iframeOrigin: info?.iframeOrigin ? sanitizeDiagUrl(info.iframeOrigin) : "",
    url: info?.url ? sanitizeDiagUrl(info.url) : "",
    ...extraDiagContext(mainProbe),
  });

  if (!inspect.chatFound && !mainProbe?.hasChatKit) {
    return appendReasonContext({
      ok: false, code: "not_ready", stage: "widget_missing",
      reason: `帮助中心已加载，但未找到客服挂件 <openai-chatkit>（stage=widget_missing${inspect.triggerClicked ? "；已尝试点击展开入口" : ""}），请人工检查。`,
      diagnostics: sanitizedDiagnostics(inspect),
    });
  }
  if (!inspect.chatVisible && !mainProbe?.closedShadowRoots && !mainProbe?.firstIframeSrc) {
    return appendReasonContext({
      ok: false, code: "not_ready", stage: "widget_collapsed",
      reason: `检测到客服挂件但处于折叠或隐藏状态（stage=widget_collapsed${inspect.triggerClicked ? "；已尝试点击展开入口" : ""}），请人工检查。`,
      diagnostics: sanitizedDiagnostics(inspect),
    });
  }

  const rankFrames = (candidates, iframeSrc, iframeOrigin) => {
    const scoreOf = item => {
      const url = String(item?.url || "");
      if (isChallengeFrameUrl(url)) return -100;
      if (iframeSrc && url === iframeSrc) return 100;
      if (iframeOrigin) {
        try { if (new URL(url).origin === iframeOrigin) return 80; } catch { /* ignore */ }
      }
      if (/chatkit/i.test(url)) return 60;
      if (/openai\.com|oaiusercontent\.com/i.test(url)) return 40;
      return 10;
    };
    return candidates
      .filter(item => !isChallengeFrameUrl(item?.url))
      .map((item, idx) => ({ item, idx, score: scoreOf(item) }))
      .filter(entry => entry.score >= 40 || (!!iframeSrc && entry.item.url === iframeSrc))
      .sort((a, b) => b.score - a.score || a.idx - b.idx)
      .map(entry => entry.item);
  };

  // Try cross-origin / subframe CDP execution:
  // 1) OOPIF via Target.getTargets(type=iframe) (cross-site iframes)
  // 2) Same-process subframe via Page.getFrameTree + Page.createIsolatedWorld (same-site cross-origin like help.openai.com -> cdn.platform.openai.com)
  const isCrossOrigin = effectiveHasIframe && !effectiveIframeSameOrigin;
  if (isCrossOrigin && typeof send === "function") {
    const iframeOrigin = effectiveIframeOrigin || (() => {
      try { return effectiveIframeSrc ? new URL(effectiveIframeSrc, inspect.url || "https://help.openai.com").origin : ""; }
      catch { return ""; }
    })();
    const frameAction = {
      ...action,
      inFrame: true,
      expandTimeoutMs: 0,
      loadTimeoutMs: action.loadTimeoutMs ?? 12_000,
      threadOpenTimeoutMs: action.threadOpenTimeoutMs ?? 10_000,
      allowEnterFallback: true,
      ...(useCdpClick && action.type === "fill_send" ? { cdpPrepareOnly: true } : {}),
    };
    const frameDiscoverDeadline = Date.now() + Math.max(0, Math.min(8_000, Number(action.frameDiscoverMs ?? 4_000)));
    let oopifCandidates = [];
    let sameProcessCandidates = [];
    const frameParentMap = new Map();

    while (!oopifCandidates.length && !sameProcessCandidates.length) {
      if (isStopped()) return { ok: false, code: "stopped", stage: "stopped", reason: "申诉浏览器已关闭，已停止操作。" };
      try {
        const result = await send("Target.getTargets", {}, null, 10_000);
        const allTargets = (Array.isArray(result?.targetInfos) ? result.targetInfos : [])
          .filter(target => target?.type === "iframe" && target.targetId && target.url && target.url !== "about:blank");
        for (const t of allTargets) recordEnumeratedFrame("oopif", t.url);
        oopifCandidates = rankFrames(allTargets, effectiveIframeSrc, iframeOrigin);
      } catch (err) {
        recordFrameError("getTargets", err);
      }

      if (!oopifCandidates.length) {
        try {
          const tree = await send("Page.getFrameTree", {}, mainSessionId, 10_000);
          const mainFrameId = tree?.frameTree?.frame?.id;
          const allFrames = flattenFrameTree(tree?.frameTree)
            .filter(frame => frame?.id && frame.id !== mainFrameId && frame.url && frame.url !== "about:blank");
          for (const f of allFrames) {
            recordEnumeratedFrame("frameTree", f.url);
            frameParentMap.set(f.id, f.parentId === mainFrameId ? "__main__" : (f.parentId || null));
          }
          sameProcessCandidates = rankFrames(allFrames, effectiveIframeSrc, iframeOrigin);
        } catch (err) {
          recordFrameError("getFrameTree", err);
        }
      }
      if (oopifCandidates.length || sameProcessCandidates.length || Date.now() >= frameDiscoverDeadline) break;
      await pause(250);
    }

    let lastEmptyFrameOutcome = null;
    for (const oopifTarget of oopifCandidates) {
      let iframeSessionId = null;
      let frameProbe = null;
      try {
        const attached = await send("Target.attachToTarget", { targetId: oopifTarget.targetId, flatten: true }, null, 10_000);
        iframeSessionId = attached?.sessionId || null;
        if (!iframeSessionId) continue;
        const evalFrame = async payload => evaluate(`(${performAppealDomAction.toString()})(${JSON.stringify(payload)})`, iframeSessionId, 130_000);
        const frameResult = await evalFrame(frameAction);
        if (useCdpClick && action.type === "fill_send" && frameResult?.stage === "ready_to_click") {
          return await completeCdpClick(frameResult, iframeSessionId, evalFrame, { ...frameAction, cdpPrepareOnly: false }, "oopif", extraDiagContext(frameProbe || mainProbe), { x: 0, y: 0 }, null);
        }
        const looksEmpty = !frameResult?.ok && frameResult?.stage === "history_button_not_found" && Array.isArray(frameResult?.diagnostics?.buttons) && frameResult.diagnostics.buttons.length === 0;
        if (looksEmpty) {
          frameProbe = await probeDomTreeViaCdp(send, iframeSessionId);
          if (frameProbe.error) recordFrameError("oopif_dom_probe", frameProbe.error);
          for (const url of frameProbe.iframeUrls) recordEnumeratedFrame("oopif_pierced", url);
          if (frameProbe.closedShadowEntries.some(e => e.frameId === null)) {
            const shadowHit = await evalInClosedShadows(frameProbe, iframeSessionId, { ...frameAction, cdpPrepareOnly: false }, "oopif", { frameFilterId: null });
            if (shadowHit) {
              return await finalizeOutcome(shadowHit.result, shadowHit.execLabel, extraDiagContext(frameProbe));
            }
          }
          const finalEmpty = await finalizeOutcome(frameResult, "oopif", extraDiagContext(frameProbe));
          lastEmptyFrameOutcome = finalEmpty;
          if (oopifCandidates.length > 1) continue;
          return finalEmpty;
        }
        // Once we executed inside the real ChatKit frame, return its exact outcome
        // instead of masking it or risking duplicate sends via sendUserMessage.
        return await finalizeOutcome(frameResult, "oopif", extraDiagContext(mainProbe));
      } catch (error) {
        recordFrameError("oopif_eval", error);
        return appendReasonContext({
          ok: false, code: "not_ready", stage: "frame_eval_failed",
          reason: `接入客服跨域 iframe 执行失败（stage=frame_eval_failed；${sanitizeDiagError(error) || "unknown"}），为防止重复发送已安全停止。`,
          diagnostics: sanitizedDiagnostics(inspect),
        });
      } finally {
        if (iframeSessionId) {
          try { await send("Target.detachFromTarget", { sessionId: iframeSessionId }, null, 5_000); } catch { /* Already detached. */ }
        }
      }
    }
    if (lastEmptyFrameOutcome) return lastEmptyFrameOutcome;

    for (const sameProcessFrame of sameProcessCandidates) {
      let frameProbe = null;
      try {
        const world = await send("Page.createIsolatedWorld", {
          frameId: sameProcessFrame.id,
          worldName: "nineRouterAppeal",
        }, mainSessionId, 10_000);
        const contextId = world?.executionContextId;
        if (!contextId) continue;
        const evalSameFrame = async payload => {
          const response = await send("Runtime.evaluate", {
            expression: `(${performAppealDomAction.toString()})(${JSON.stringify(payload)})`,
            contextId,
            awaitPromise: true,
            returnByValue: true,
          }, mainSessionId, 130_000);
          if (response?.exceptionDetails) {
            const desc = response.exceptionDetails.exception?.description || response.exceptionDetails.text || "exception";
            recordFrameError("same_frame_eval", desc);
            throw new Error(sanitizeDiagError(desc));
          }
          return response?.result?.value;
        };
        const frameResult = await evalSameFrame(frameAction);
        if (useCdpClick && action.type === "fill_send" && frameResult?.stage === "ready_to_click") {
          const offset = await resolveFrameOffsetViaCdp(mainSessionId, sameProcessFrame.id, sameProcessFrame.url, frameParentMap);
          return await completeCdpClick(frameResult, mainSessionId, evalSameFrame, { ...frameAction, cdpPrepareOnly: false }, "same_process_frame", extraDiagContext(mainProbe), offset, VIEWPORT);
        }
        const looksEmpty = !frameResult?.ok && frameResult?.stage === "history_button_not_found" && Array.isArray(frameResult?.diagnostics?.buttons) && frameResult.diagnostics.buttons.length === 0;
        if (looksEmpty) {
          frameProbe = mainProbe || await probeDomTreeViaCdp(send, mainSessionId);
          // Strictly filter closed shadow entries belonging to THIS exact frameId.
          if (frameProbe?.closedShadowEntries?.some(e => e.frameId === sameProcessFrame.id)) {
            const shadowHit = await evalInClosedShadows(frameProbe, mainSessionId, { ...frameAction, cdpPrepareOnly: false }, "same_process_frame", { contextId, frameFilterId: sameProcessFrame.id });
            if (shadowHit) {
              return await finalizeOutcome(shadowHit.result, shadowHit.execLabel, extraDiagContext(frameProbe));
            }
          }
          const finalEmpty = await finalizeOutcome(frameResult, "same_process_frame", extraDiagContext(frameProbe));
          lastEmptyFrameOutcome = finalEmpty;
          if (sameProcessCandidates.length > 1) continue;
          return finalEmpty;
        }
        return await finalizeOutcome(frameResult, "same_process_frame", extraDiagContext(mainProbe));
      } catch (error) {
        recordFrameError("same_frame_setup", error);
        return appendReasonContext({
          ok: false, code: "not_ready", stage: "frame_eval_failed",
          reason: `在客服同站子框架内执行失败（stage=frame_eval_failed；${sanitizeDiagError(error) || "unknown"}），为防止重复发送已安全停止。`,
          diagnostics: sanitizedDiagnostics(inspect),
        });
      }
    }
    if (lastEmptyFrameOutcome) return lastEmptyFrameOutcome;
  }

  // Same-origin DOM (light DOM / shadowRoot / same-origin iframe) or imperative ChatKit API fallback.
  // For cross-origin iframes, disable in-page imperative fallback here so the CDP runner below
  // can track assistant replies via the intercepted support fetch stream instead of dead host bodyText.
  const mainAction = {
    ...action,
    expandTimeoutMs: 0,
    loadTimeoutMs: action.loadTimeoutMs ?? (isCrossOrigin ? 500 : 4_000),
    threadOpenTimeoutMs: action.threadOpenTimeoutMs ?? 8_000,
    allowImperative: !isCrossOrigin && inspect.hasSendUserMessage,
    ...(useCdpClick && action.type === "fill_send" ? { cdpPrepareOnly: true } : {}),
  };
  const evalMainAction = async payload => evaluate(`(${performAppealDomAction.toString()})(${JSON.stringify(payload)})`, mainSessionId, 130_000);
  const mainResult = await evalMainAction(mainAction);
  if (useCdpClick && action.type === "fill_send" && mainResult?.stage === "ready_to_click") {
    const offset = mainResult.offsetUnknown ? null : { x: 0, y: 0 };
    return await completeCdpClick(mainResult, mainSessionId, evalMainAction, { ...mainAction, cdpPrepareOnly: false }, "main_page", extraDiagContext(mainProbe), offset, VIEWPORT);
  }
  if (!mainResult?.ok && ["history_button_not_found", "composer_not_found", "widget_collapsed"].includes(mainResult?.stage) && typeof send === "function") {
    if (!mainProbe) {
      mainProbe = await probeDomTreeViaCdp(send, mainSessionId);
      if (mainProbe.error) recordFrameError("main_dom_probe", mainProbe.error);
      for (const url of mainProbe.iframeUrls) recordEnumeratedFrame("pierced_dom", url);
    }
    if (mainProbe.closedShadowEntries.some(e => e.frameId === null)) {
      const shadowHit = await evalInClosedShadows(mainProbe, mainSessionId, { ...mainAction, cdpPrepareOnly: false }, "main_page", { frameFilterId: null });
      if (shadowHit) {
        return await finalizeOutcome(shadowHit.result, shadowHit.execLabel, extraDiagContext(mainProbe));
      }
    }
  }
  if (mainResult?.ok || mainResult?.sentFirst || mainResult?.sentAttempted || mainResult?.code === "manual_intervention" || mainResult?.code === "timeout") {
    return await finalizeOutcome(mainResult, "main_page", extraDiagContext(mainProbe));
  }
  if (isCrossOrigin && action.type === "sync") {
    return annotateExec(mainResult, "main_page_cross_origin_unresolved", {
      iframeOrigin: effectiveIframeOrigin || null,
      hasIframe: effectiveHasIframe,
      ...extraDiagContext(mainProbe),
    });
  }

  // Last-resort imperative send ONLY when neither OOPIF nor same-process subframe could be accessed
  // AND ChatKit exposes sendUserMessage({ text }).
  if (isCrossOrigin && inspect.hasSendUserMessage && ["fill_send", "auto"].includes(action.type)) {
    const value = action.type === "fill_send" ? String(action.text || "") : String(action.draft || "");
    const beforeSeq = getReplySeq();
    const beforeSendUserSeq = getUserMessageSeq();
    try {
      await evaluate(`(async()=>{const c=document.querySelector('openai-chatkit');if(!c?.sendUserMessage)throw new Error('missing');await c.sendUserMessage({text:${JSON.stringify(value)}});return true;})()`, mainSessionId, 20_000);
      if (action.type === "fill_send") {
        const confirmed = await waitForSendReceipt(action.sendReceiptWaitMs ?? 4_000, beforeSendUserSeq, beforeSeq);
        if (!confirmed) {
          return {
            ok: false, code: "not_verified", stage: "send_unverified", method: "sendUserMessage",
            verified: false, sentAttempted: true,
            reason: "已调用 sendUserMessage 发送消息，但未收到任何 ChatKit 消息回执（stage=send_unverified），已拦截假成功，请人工核查。",
            diagnostics: sanitizedDiagnostics(inspect),
          };
        }
        return { ok: true, stage: "sent", method: "sendUserMessage", verified: true, verifiedBy: "capture" };
      }
      const deadline = Date.now() + Math.min(90_000, Math.max(100, Number(action.replyTimeoutMs) || 90_000));
      while (Date.now() < deadline) {
        if (isStopped()) return { ok: false, code: "stopped", stage: "stopped", sentFirst: true, reason: "申诉浏览器已关闭，已停止等待回复。" };
        if (getReplySeq() > beforeSeq) break;
        await pause(1000);
      }
      if (getReplySeq() <= beforeSeq) {
        return {
          ok: false, code: "timeout", stage: "reply_timeout", sentFirst: true,
          reason: "已通过客服组件发送消息，但等待客服回复超时（stage=reply_timeout），已安全停止。",
          diagnostics: sanitizedDiagnostics(inspect),
        };
      }
      const beforeFollowupUserSeq = getUserMessageSeq();
      const beforeFollowupReplySeq = getReplySeq();
      await evaluate(`(async()=>{const c=document.querySelector('openai-chatkit');if(!c?.sendUserMessage)throw new Error('missing');await c.sendUserMessage({text:${JSON.stringify(String(action.followup || ""))}});return true;})()`, mainSessionId, 20_000);
      const followupConfirmed = await waitForSendReceipt(action.sendReceiptWaitMs ?? 4_000, beforeFollowupUserSeq, beforeFollowupReplySeq);
      if (!followupConfirmed) {
        return {
          ok: false, code: "not_verified", stage: "send_unverified", method: "sendUserMessage",
          sentFirst: true, sentAttempted: true, verified: false,
          reason: "已调用 sendUserMessage 发送跟进，但未收到真实 ChatKit 消息回执（stage=send_unverified），已拦截假成功，请人工核查。",
          diagnostics: sanitizedDiagnostics(inspect),
        };
      }
      return { ok: true, stage: "followed_up", method: "sendUserMessage", verified: true, verifiedBy: "capture" };
    } catch {
      return annotateExec(mainResult, "main_page", extraDiagContext(mainProbe));
    }
  }
  return annotateExec(mainResult, "main_page", extraDiagContext(mainProbe));
}

// This function runs only inside the isolated Help Center page. Keep it self-contained.
export async function applyHelpIdentity(user) {
  if (location.hostname !== "help.openai.com") return { ready: false };
  if (/UH OH[.,]\s*SOMETHING WENT WRONG|糟糕[，,]\s*出现问题/i.test(document.body?.innerText?.slice(0, 300) || "")) return { error: "帮助中心页面加载失败，请重新打开申诉窗口。" };
  const expectedEmail = user.email.toLowerCase();
  if (window.__nineRouterAppealAccount === expectedEmail) {
    const existingChat = document.querySelector("openai-chatkit");
    const chatVisible = !!existingChat && (typeof existingChat.getBoundingClientRect !== "function" || (existingChat.getBoundingClientRect().width > 0 && existingChat.getBoundingClientRect().height > 0));
    if (chatVisible) {
      window.__nineRouterAppealChatOpened = true;
      return { ready: true };
    }
    const now = Date.now();
    const attempts = Number(window.__nineRouterAppealChatOpenAttempts || 0);
    const lastAt = Number(window.__nineRouterAppealChatOpenAt || 0);
    if (attempts < 3 && (attempts === 0 || now - lastAt >= 5000)) {
      const trigger = document.querySelector('button[aria-label="打开对话"], button[aria-label="Open chat"], button[aria-label="Open support chat"], button[aria-label="打开客服对话"]');
      if (trigger) {
        trigger.click();
        window.__nineRouterAppealChatOpened = true;
        window.__nineRouterAppealChatOpenAt = now;
        window.__nineRouterAppealChatOpenAttempts = attempts + 1;
      }
    }
    return { ready: false };
  }
  let context;
  for (const node of [document.body, ...document.querySelectorAll("body > *")].filter(Boolean)) {
    const key = Object.keys(node).find(name => name.startsWith("__reactFiber"));
    for (let fiber = key && node[key]; fiber; fiber = fiber.return) {
      const value = fiber.memoizedProps?.value;
      if (typeof value?.setGlobalContextOverride === "function") { context = value; break; }
    }
    if (context) break;
  }
  if (!context) return { ready: false };
  let response;
  try {
    response = await fetch("https://support.api.openai.com/api/v1/me", {
      headers: { Authorization: `Bearer ${user.accessToken}` }, signal: AbortSignal.timeout(15000),
    });
  } catch { return { error: "客服身份验证连接失败，请检查账号代理后重试。", retryable: true }; }
  if (!response.ok) return { error: response.status === 401 ? "账号授权已失效，请重新授权后再打开申诉。" : `客服身份验证失败（HTTP ${response.status}），请重试。`, retryable: response.status >= 500 };
  const me = await response.json();
  if (!me.user_id || me.email?.toLowerCase() !== expectedEmail) return { error: "客服身份与所选账号不一致，已停止登录。" };
  // Fresh profiles are used for every session; no daily-browser storage is touched.
  localStorage.removeItem("oaisae-active-thread-id");
  sessionStorage.removeItem("oaisae-active-thread-id");
  context.setGlobalContextOverride({ user: { id: me.user_id, email: me.email, name: me.name, accessToken: user.accessToken } });
  window.__nineRouterAppealAccount = expectedEmail;
  // Wait for React to apply this identity before opening the native support widget.
  return { ready: false };
}

export async function launchAppealBrowser({ proxyUrl, onExit = () => {}, onMessage = () => {}, onCaptureError = () => {}, captureHelp = true, followPopups = false, allowLocalCallbacks = false } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "9router-appeal-"));
  const binary = process.env.ACCOUNT_APPEAL_CHROMIUM || "/usr/bin/chromium";
  const displayRunner = process.env.ACCOUNT_APPEAL_XVFB;
  const args = [...(displayRunner ? [] : ["--headless=new"]), "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-sync", "--disable-extensions", "--disable-features=Translate", "--remote-debugging-pipe", `--user-data-dir=${directory}`, `--window-size=${VIEWPORT.width},${VIEWPORT.height}`, "--lang=zh-CN", "about:blank"];
  let proxy;
  if (proxyUrl) {
    proxy = new URL(proxyUrl);
    if (!["http:", "https:", "socks5:"].includes(proxy.protocol)) { await fs.rm(directory, { recursive: true, force: true }); throw new Error("申诉浏览器暂不支持此代理类型。"); }
    if (proxy.protocol === "socks5:" && (proxy.username || proxy.password)) { await fs.rm(directory, { recursive: true, force: true }); throw new Error("申诉浏览器暂不支持带密码的 SOCKS 代理，请使用 HTTP 代理。"); }
    args.push(`--proxy-server=${proxy.protocol}//${proxy.host}`);
    if (!allowLocalCallbacks) args.push("--proxy-bypass-list=<-loopback>");
  }
  let child, stopped = false, nextId = 0, sessionId, pending = Buffer.alloc(0);
  let replySeq = 0, userMessageSeq = 0, messageSeq = 0, snapshotSeq = 0;
  const seenSupportIds = new Set();
  const seenUserIds = new Set();
  const requests = new Map();
  const handleCapturedMessage = message => {
    if (message?.kind === "snapshot") {
      snapshotSeq++;
      messageSeq += Array.isArray(message.messages) ? message.messages.filter(m => m?.text).length : 0;
    } else if (message && message.threadId && message.id) {
      messageSeq++;
      const key = `${message.threadId}:${message.id}`;
      if (message.role === "support" && message.complete === true && !seenSupportIds.has(key)) {
        seenSupportIds.add(key);
        replySeq++;
      } else if (message.role === "user" && !seenUserIds.has(key)) {
        seenUserIds.add(key);
        userMessageSeq++;
      }
    }
    onMessage(message);
  };
  const capture = createAppealCollector(handleCapturedMessage, onCaptureError);
  const failPending = () => { for (const task of requests.values()) { clearTimeout(task.timer); task.reject(new Error("申诉浏览器已关闭。")); } requests.clear(); };
  const send = (method, params = {}, target = sessionId, timeoutMs = 20000) => new Promise((resolve, reject) => {
    if (stopped || !child?.stdio[3]?.writable) return reject(new Error("申诉浏览器已关闭。"));
    const id = ++nextId;
    const timer = setTimeout(() => { requests.delete(id); reject(new Error("申诉浏览器响应超时。")); }, timeoutMs);
    timer.unref();
    requests.set(id, { resolve, reject, timer });
    child.stdio[3].write(JSON.stringify({ id, method, params, ...(target ? { sessionId: target } : {}) }) + "\0");
  });
  const close = async () => {
    if (stopped) return;
    stopped = true;
    failPending();
    if (child?.pid) {
      try { process.kill(-child.pid, "SIGTERM"); } catch { /* Already exited. */ }
      await Promise.race([new Promise(resolve => child.once("close", resolve)), pause(1000)]);
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already exited. */ }
      // Give the container init process time to reap grandchildren after group termination.
      for (let attempt = 0; attempt < 20; attempt++) {
        try { process.kill(-child.pid, 0); } catch { break; }
        await pause(50);
      }
    }
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  };
  try {
    const launchArgs = displayRunner ? ["--auto-servernum", `--auth-file=${directory}/Xauthority`, `--server-args=-screen 0 ${VIEWPORT.width}x${VIEWPORT.height}x24 -nolisten tcp`, binary, ...args] : args;
    child = spawn(displayRunner || binary, launchArgs, { detached: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: directory, LANG: "zh_CN.UTF-8" } });
    child.stdio[3].on("error", failPending);
    child.once("error", failPending);
    child.once("close", () => { failPending(); onExit(); });
    child.stdio[4].on("data", chunk => {
      pending = Buffer.concat([pending, chunk]);
      let end;
      while ((end = pending.indexOf(0)) >= 0) {
        const line = pending.subarray(0, end).toString(); pending = pending.subarray(end + 1);
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event.id) {
          const task = requests.get(event.id);
          if (!task) continue;
          clearTimeout(task.timer); requests.delete(event.id);
          if (event.error) {
            const detail = sanitizeDiagError(event.error.message || event.error.data || "");
            task.reject(new Error(detail ? `申诉浏览器操作失败（${detail}）。` : "申诉浏览器操作失败。"));
          } else task.resolve(event.result);
        } else if (event.method === "Runtime.bindingCalled" && event.params.name === "__nineRouterAppealCapture") {
          try { capture(JSON.parse(event.params.payload)); } catch { onCaptureError("客服对话保存失败，请稍后重新打开对话同步。"); }
        } else if (event.method === "Fetch.requestPaused") {
          send("Fetch.continueRequest", { requestId: event.params.requestId }, event.sessionId).catch(() => {});
        } else if (event.method === "Fetch.authRequired") {
          const authentication = event.params.authChallenge.source === "Proxy" && proxy
            ? { response: "ProvideCredentials", username: decodeURIComponent(proxy.username), password: decodeURIComponent(proxy.password) }
            : { response: "CancelAuth" };
          send("Fetch.continueWithAuth", { requestId: event.params.requestId, authChallengeResponse: authentication }, event.sessionId).catch(() => {});
        }
      }
      if (pending.length > 16 * 1024 * 1024) close().catch(() => {});
    });
    await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    const targets = await send("Target.getTargets", {}, null);
    const targetId = targets.targetInfos.find(target => target.type === "page")?.targetId
      || (await send("Target.createTarget", { url: "about:blank" }, null)).targetId;
    sessionId = (await send("Target.attachToTarget", { targetId, flatten: true }, null)).sessionId;
    await send("Page.enable");
    await send("Runtime.enable");
    if (captureHelp) {
      await send("Runtime.addBinding", { name: "__nineRouterAppealCapture" });
      await send("Page.addScriptToEvaluateOnNewDocument", { source: `(${installAppealCapture.toString()})()` });
    }
    await send("Emulation.setDeviceMetricsOverride", { ...VIEWPORT, deviceScaleFactor: 1, mobile: false });
    if (proxy?.username || proxy?.password) await send("Fetch.enable", { handleAuthRequests: true });
    const mainSessionId = sessionId;
    const pages = new Map([[targetId, sessionId]]);
    const selectPage = async () => {
      if (!followPopups) return;
      const { targetInfos } = await send("Target.getTargets", {}, null);
      const live = new Set(targetInfos.filter(target => target.type === "page").map(target => target.targetId));
      for (const id of pages.keys()) if (!live.has(id)) pages.delete(id);
      for (const id of live) if (!pages.has(id)) {
        const attached = (await send("Target.attachToTarget", { targetId: id, flatten: true }, null)).sessionId;
        await send("Page.enable", {}, attached);
        await send("Runtime.enable", {}, attached);
        await send("Emulation.setDeviceMetricsOverride", { ...VIEWPORT, deviceScaleFactor: 1, mobile: false }, attached);
        if (proxy?.username || proxy?.password) await send("Fetch.enable", { handleAuthRequests: true }, attached);
        pages.set(id, attached);
      }
      sessionId = [...pages.values()].at(-1) || mainSessionId;
    };
    const evaluate = async (expression, target = sessionId, timeoutMs = 20000) => {
      const response = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, target, timeoutMs);
      if (response.exceptionDetails) {
        const detail = sanitizeDiagError(response.exceptionDetails.exception?.description || response.exceptionDetails.text || "");
        throw new Error(detail ? `帮助中心页面脚本异常（${detail}）。` : "帮助中心页面尚未就绪，请稍后重试。");
      }
      return response.result.value;
    };
    return {
      pid: child.pid, close, send, evaluate,
      domAction: action => runAppealDomAction(action, {
        send,
        evaluate,
        mainSessionId,
        getReplySeq: () => replySeq,
        getUserMessageSeq: () => userMessageSeq,
        getMessageSeq: () => messageSeq,
        getSnapshotSeq: () => snapshotSeq,
        isStopped: () => stopped,
        useCdpClick: true,
      }),
      getCaptureStats: () => ({
        replySeq, userMessageSeq, messageSeq, snapshotSeq,
      }),
      evaluateMain: expression => evaluate(expression, mainSessionId),
      navigate: async (url = HELP_URL) => {
        if (followPopups) {
          await selectPage();
          for (const id of pages.keys()) if (id !== targetId) {
            await send("Target.closeTarget", { targetId: id }, null);
            pages.delete(id);
          }
          sessionId = mainSessionId;
        }
        const result = await send("Page.navigate", { url }, mainSessionId);
        if (result.errorText) {
          const code = result.errorText.match(/ERR_[A-Z0-9_]+/)?.[0];
          throw new Error(`帮助中心连接失败${code ? `（${code}）` : ""}，请检查账号代理后重试。`);
        }
        return result;
      },
      screenshot: async () => { await selectPage(); return (await send("Page.captureScreenshot", { format: "jpeg", quality: 65, captureBeyondViewport: false })).data; },
      authenticate: user => evaluate(`(${applyHelpIdentity.toString()})(${JSON.stringify(user)})`),
    };
  } catch (error) {
    await close();
    if (error.code === "ENOENT") throw new Error("容器中尚未安装申诉浏览器，请使用包含申诉功能的镜像。");
    throw error;
  }
}
