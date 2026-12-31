import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { installAppealCapture, createAppealCollector } from "./capture.mjs";

export const HELP_URL = "https://help.openai.com/zh-hans-cn";
export const VIEWPORT = { width: 1280, height: 900 };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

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
    if (!chat) return { hasAnyContent: false, iframe: null, iframeSameOrigin: false, iframeSrc: "" };
    const chatNodes = collectAll(chat);
    const foundFrame = chatNodes.find(node => node.tagName === "IFRAME") || null;
    let sameOrigin = false, src = "";
    if (foundFrame) {
      src = String(foundFrame.getAttribute?.("src") || foundFrame.src || "");
      try { sameOrigin = !!foundFrame.contentDocument; } catch { sameOrigin = false; }
    }
    const hasInteractive = chatNodes.some(node => isVisible(node) && (
      node.tagName === "TEXTAREA" || node.tagName === "BUTTON"
      || node.getAttribute?.("contenteditable") === "true"
      || node.getAttribute?.("contenteditable") === ""
      || node.getAttribute?.("role") === "textbox"
      || node.getAttribute?.("data-thread-id") !== null
    ));
    return { hasAnyContent: !!(foundFrame && (sameOrigin || src)) || hasInteractive, iframe: foundFrame, iframeSameOrigin: sameOrigin, iframeSrc: src };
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
    hasIframe: !!iframe,
    iframeSrc,
    iframeOrigin: iframeSrc ? (() => { try { return new URL(iframeSrc, href || "https://help.openai.com").origin; } catch { return ""; } })() : "",
    iframeSameOrigin,
    hasFocusComposer: typeof chat?.focusComposer === "function",
    hasSendUserMessage: typeof chat?.sendUserMessage === "function",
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
  const newThreadPatterns = [
    /new\s+(conversation|chat|thread|message|inquiry)/i,
    /start\s+(a\s+)?(new\s+)?(conversation|chat|thread)/i,
    /send\s+us\s+a\s+message/i,
    /ask\s+(a\s+)?question/i,
    /contact\s+support/i,
    /新建对话/i, /新对话/i, /发起新对话/i, /开始对话/i, /开始新对话/i, /联系支持/i, /发起咨询/i,
  ];
  const openExistingPatterns = [
    /open\s+existing\s+thread/i, /open\s+existing/i, /existing\s+thread/i,
    /打开现有工单/i, /打开已有工单/i, /已有工单/i, /查看现有对话/i, /继续现有对话/i,
  ];
  const sendButtonPatterns = [
    /^send$/i, /^send message$/i, /send\s+message/i, /^submit$/i,
    /^发送$/i, /^发送消息$/i, /^提交$/i,
  ];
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
  let chat = inFrame ? document : (document.querySelector?.("openai-chatkit") || null);
  if (!inFrame && (!chat || !visible(chat))) {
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
  const findComposer = () => nodes().find(node => {
    if (matches(node, "textarea") && !isDisabled(node)) return true;
    if (matches(node, "[contenteditable='true'], [contenteditable='']")) return true;
    const role = node.getAttribute?.("role");
    return role === "textbox" && !/search|搜索/i.test(textOf(node)) && !isDisabled(node);
  });
  const findButtons = () => nodes().filter(item => matches(item, "button,[role='button'],a") && !isDisabled(item));
  const findButton = patterns => findButtons().find(item => matchesAnyLabel(item, patterns));
  const findSendButton = () => {
    const buttons = findButtons();
    const byPattern = buttons.find(item => {
      const parts = labelPartsOf(item);
      if (parts.some(p => /send\s+us\s+a\s+message/i.test(p))) return false;
      return matchesAnyLabel(item, sendButtonPatterns);
    });
    if (byPattern) return byPattern;
    const composer = findComposer();
    return buttons.find(item => {
      const type = String(item.getAttribute?.("type") || "").toLowerCase();
      const testId = String(item.getAttribute?.("data-testid") || "");
      const label = String(item.getAttribute?.("aria-label") || "");
      if (/send\s+us\s+a\s+message/i.test(label)) return false;
      if (/close|minimize|attach|upload|emoji|voice|mic|search|关闭|附件|上传|搜索/i.test(`${label} ${testId}`)) return false;
      return /send/i.test(testId) || (type === "submit" && composer && item.closest?.("form")?.contains?.(composer));
    }) || null;
  };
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
  const findThreadCandidates = () => {
    const faqHrefPattern = /\/(articles|collections|sections|docs|hc)\//i;
    const faqLabelPattern = /^(how\s+to|faq|help\s+article|learn\s+more|read\s+more|guide|pricing|billing\s+faq|documentation|privacy|terms|status|changelog|如何|常见问题|帮助文章|了解更多|查看详情|使用指南|定价|条款|隐私)/i;
    const dateBadgePattern = /\b(\d+[mhdw]\s*ago|yesterday|today|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b|\d+\s*(分钟|小时|天)前|昨天|今天|\d{1,2}[:/]\d{2}/i;
    const allVisible = nodes();
    const candidates = allVisible.filter(item => {
      if (!matches(item, "button,[role='button'],a,[role='listitem'],li,[data-thread-id]")) return false;
      if (isDisabled(item)) return false;
      const href = String(item.getAttribute?.("href") || "");
      if (href && faqHrefPattern.test(href)) return false;
      const parts = labelPartsOf(item);
      const label = shortTextOf(item).trim();
      if (!label || label.length < 3) return false;
      if (parts.some(p => faqLabelPattern.test(p))) return false;
      if (matchesAnyLabel(item, newThreadPatterns)) return false;
      if (matchesAnyLabel(item, openExistingPatterns)) return false;
      if (matchesAnyLabel(item, sendButtonPatterns)) return false;
      if (matchesAnyLabel(item, escalatePatterns)) return false;
      if (matchesAnyLabel(item, [/^(close|minimize|back|menu|settings|search|home|help|faq|history|messages|conversations|关闭|最小化|返回|菜单|设置|搜索|首页|帮助|历史|消息|对话)$/i])) return false;
      const testId = String(item.getAttribute?.("data-testid") || "");
      const hasExplicitId = item.getAttribute?.("data-thread-id") !== null || /thread|conversation|ticket|case/i.test(testId);
      const inThreadContainer = !!item.closest?.("[data-testid*='thread' i],[data-testid*='conversation' i],[aria-label*='conversation' i],[aria-label*='thread' i],[aria-label*='recent' i],[aria-label*='对话'],[aria-label*='工单']");
      const container = item.closest?.("[role='listitem'],li,[data-thread-id]") || item.parentElement || item;
      const contextText = shortTextOf(container).trim() || label;
      const hasStatus = openStatusPattern.test(contextText) || closedPattern.test(contextText);
      const inListWithDate = !!(item.closest?.("[role='list'],ul,ol") && dateBadgePattern.test(contextText));
      return hasExplicitId || inThreadContainer || hasStatus || inListWithDate;
    });
    const unique = candidates.filter(item => !candidates.some(other => other !== item && item.contains?.(other)));
    const rowText = item => {
      const container = item.closest?.("[role='listitem'],li,[data-thread-id]") || item.parentElement || item;
      return shortTextOf(container).trim() || shortTextOf(item).trim();
    };
    const open = [];
    const closed = [];
    for (const item of unique) {
      const text = rowText(item);
      if (closedPattern.test(text)) closed.push(item);
      else open.push(item);
    }
    return { open, closed };
  };
  const diagnostics = (extra = {}) => {
    const { open, closed } = findThreadCandidates();
    const crossOrigin = inFrame ? null : getCrossOriginIframe();
    return {
      inFrame,
      hasShadowRoot: !inFrame && !!chat?.shadowRoot,
      hasCrossOriginIframe: !!crossOrigin,
      iframeOrigin: crossOrigin ? originOf(crossOrigin.getAttribute?.("src") || crossOrigin.src) : null,
      hasComposer: !!findComposer(),
      hasSendButton: !!findSendButton(),
      openThreadCount: open.length,
      closedThreadCount: closed.length,
      hasNewThreadButton: !!findButton(newThreadPatterns),
      view: findComposer() ? "conversation" : (open.length || closed.length) ? "thread_list" : findButton(newThreadPatterns) ? "home" : "unknown",
      ...extra,
    };
  };
  const diagText = d => `view=${d.view}, shadow=${d.hasShadowRoot ? "yes" : "no"}, iframe=${d.hasCrossOriginIframe ? d.iframeOrigin : "no"}, open=${d.openThreadCount}, closed=${d.closedThreadCount}`;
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
  const setComposer = value => {
    const composer = findComposer();
    if (!composer) return false;
    composer.focus?.();
    const doc = composer.ownerDocument || document;
    const win = doc?.defaultView || (typeof window !== "undefined" ? window : null);
    if (matches(composer, "[contenteditable='true'], [contenteditable='']")) {
      let inserted = false;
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
      const proto = composer.tagName === "INPUT"
        ? (win?.HTMLInputElement?.prototype || (typeof HTMLInputElement !== "undefined" ? HTMLInputElement.prototype : null))
        : (win?.HTMLTextAreaElement?.prototype || (typeof HTMLTextAreaElement !== "undefined" ? HTMLTextAreaElement.prototype : null));
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : null;
      if (setter) {
        try { setter.call(composer, value); } catch { composer.value = value; }
      } else {
        composer.value = value;
      }
    }
    const InputEventCtor = win?.InputEvent || (typeof InputEvent === "function" ? InputEvent : null);
    const EventCtor = win?.Event || (typeof Event === "function" ? Event : null);
    if (InputEventCtor) {
      composer.dispatchEvent?.(new InputEventCtor("input", { bubbles: true, inputType: "insertText", data: value }));
    } else if (EventCtor) {
      composer.dispatchEvent?.(new EventCtor("input", { bubbles: true }));
    }
    if (EventCtor) composer.dispatchEvent?.(new EventCtor("change", { bubbles: true }));
    return true;
  };
  const submitViaEnter = composer => {
    if (!composer || typeof KeyboardEvent !== "function") return false;
    const init = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
    composer.dispatchEvent?.(new KeyboardEvent("keydown", init));
    composer.dispatchEvent?.(new KeyboardEvent("keypress", init));
    composer.dispatchEvent?.(new KeyboardEvent("keyup", init));
    return true;
  };
  const send = async value => {
    if (!inFrame && typeof chat.focusComposer === "function") {
      try { await chat.focusComposer(); } catch { /* focusComposer is optional across ChatKit versions. */ }
    }
    if (!setComposer(value)) {
      const crossOrigin = !inFrame && getCrossOriginIframe();
      if (action.allowImperative !== false && !inFrame && typeof chat.sendUserMessage === "function") {
        await chat.sendUserMessage({ text: value });
        return { ok: true, method: "sendUserMessage" };
      }
      if (crossOrigin) {
        const d = diagnostics();
        return {
          ok: false, code: "not_ready", stage: "iframe_inaccessible",
          reason: `客服挂件内部为跨域 iframe 且未能直接定位输入框（stage=iframe_inaccessible；${diagText(d)}），请人工检查。`,
          diagnostics: d,
        };
      }
      const d = diagnostics();
      return {
        ok: false, code: "not_ready", stage: "composer_not_found",
        reason: `找不到客服输入框（stage=composer_not_found；${diagText(d)}），请人工检查。`,
        diagnostics: d,
      };
    }
    const sendDeadline = Date.now() + Math.max(0, Math.min(2000, Number(action.sendWaitMs ?? 600)));
    let sendButton = findSendButton();
    while (!sendButton && Date.now() < sendDeadline) {
      await wait(100);
      sendButton = findSendButton();
    }
    if (sendButton) {
      sendButton.click?.();
      return { ok: true, method: "button" };
    }
    if (action.allowImperative !== false && !inFrame && typeof chat.sendUserMessage === "function") {
      await chat.sendUserMessage({ text: value });
      return { ok: true, method: "sendUserMessage" };
    }
    const composer = findComposer();
    if (composer && action.allowEnterFallback === true && submitViaEnter(composer)) {
      return { ok: true, method: "enter" };
    }
    const d = diagnostics();
    return {
      ok: false, code: "not_ready", stage: "send_button_not_found",
      reason: `已填入客服输入框，但找不到可用发送按钮（stage=send_button_not_found；${diagText(d)}），请人工检查。`,
      diagnostics: d,
    };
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
  const ensureConversation = async () => {
    const loadDeadline = Date.now() + Math.max(0, Math.min(15_000, Number(action.loadTimeoutMs ?? 4000)));
    while (Date.now() <= loadDeadline) {
      const gate = failIfBlocked();
      if (gate) return { error: gate };
      if (hasDuplicatePrompt()) return { enteredVia: "duplicate" };
      if (findComposer()) return { enteredVia: "composer" };
      const { open, closed } = findThreadCandidates();
      if (open.length || closed.length || findButton(newThreadPatterns)) break;
      if (!inFrame && getCrossOriginIframe()) {
        // Let the caller handle cross-origin iframe via CDP or imperative API.
        return { enteredVia: "cross_origin_iframe" };
      }
      if (Date.now() >= loadDeadline) break;
      await wait(250);
    }
    if (hasDuplicatePrompt()) return { enteredVia: "duplicate" };
    if (findComposer()) return { enteredVia: "composer" };
    const { open, closed } = findThreadCandidates();
    if (open.length > 0) {
      open[0].click?.();
      const waited = await waitForComposerOrDuplicate(action.threadOpenTimeoutMs ?? 8000);
      if (waited.gate) return { error: waited.gate };
      if (waited.duplicate) return { enteredVia: "duplicate" };
      if (waited.composer) return { enteredVia: "existing_thread" };
      // Thread may be read-only/closed; try going back or starting a new conversation.
      if (findButton(newThreadPatterns)) {
        clickButton(newThreadPatterns);
        const newWaited = await waitForComposerOrDuplicate(action.threadOpenTimeoutMs ?? 8000);
        if (newWaited.gate) return { error: newWaited.gate };
        if (newWaited.duplicate) return { enteredVia: "duplicate" };
        if (newWaited.composer) return { enteredVia: "new_thread" };
      }
      if (clickButton([/^back$/i, /^返回$/i])) {
        await wait(400);
        if (clickButton(newThreadPatterns)) {
          const backWaited = await waitForComposerOrDuplicate(action.threadOpenTimeoutMs ?? 8000);
          if (backWaited.gate) return { error: backWaited.gate };
          if (backWaited.duplicate) return { enteredVia: "duplicate" };
          if (backWaited.composer) return { enteredVia: "new_thread" };
        }
      }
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
      if (waited.duplicate) return { enteredVia: "duplicate" };
      if (waited.composer) return { enteredVia: "new_thread" };
      const d = diagnostics();
      return {
        error: {
          ok: false, code: "not_ready", stage: "composer_not_found",
          reason: `已点击新建对话，但未出现客服输入框（stage=composer_not_found；${diagText(d)}），请人工检查。`,
          diagnostics: d,
        },
      };
    }
    // Some ChatKit Home layouts place the thread list behind a "Messages" / "消息" tab.
    if (clickButton([/^messages$/i, /^conversations$/i, /^消息$/i, /^对话$/i, /^历史对话$/i])) {
      await wait(500);
      const retryCandidates = findThreadCandidates();
      if (retryCandidates.open.length > 0) {
        retryCandidates.open[0].click?.();
        const waited = await waitForComposerOrDuplicate(action.threadOpenTimeoutMs ?? 8000);
        if (waited.gate) return { error: waited.gate };
        if (waited.duplicate) return { enteredVia: "duplicate" };
        if (waited.composer) return { enteredVia: "existing_thread" };
      }
      if (clickButton(newThreadPatterns)) {
        const waited = await waitForComposerOrDuplicate(action.threadOpenTimeoutMs ?? 8000);
        if (waited.gate) return { error: waited.gate };
        if (waited.duplicate) return { enteredVia: "duplicate" };
        if (waited.composer) return { enteredVia: "new_thread" };
      }
    }
    const d = diagnostics();
    if (open.length || closed.length || d.hasNewThreadButton) {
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
  if (action.type === "fill_send") {
    const gate = failIfBlocked();
    if (gate) return gate;
    if (!findComposer()) {
      const nav = await ensureConversation();
      if (nav.error) return nav.error;
    }
    const sent = await send(String(action.text || ""));
    if (!sent.ok) return sent;
    return failIfBlocked() || { ok: true, stage: "sent", method: sent.method };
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
    if (!sent.ok) return sent;
    await wait(Math.min(800, Math.max(0, Number(action.escalateWaitMs ?? 800))));
    const escalated = escalate();
    return failIfBlocked() || { ok: true, stage: escalated ? "followed_up_and_escalated" : "followed_up", enteredVia: "duplicate" };
  };

  if (nav.enteredVia === "duplicate" || hasDuplicatePrompt()) {
    return handleDuplicate();
  }
  if (nav.enteredVia === "existing_thread") {
    const sent = await send(followup);
    if (!sent.ok) return sent;
    await wait(Math.min(800, Math.max(0, Number(action.escalateWaitMs ?? 800))));
    const escalated = escalate();
    return failIfBlocked() || { ok: true, stage: escalated ? "followed_up_and_escalated" : "followed_up", enteredVia: "existing_thread" };
  }

  const getAssistantSnapshot = () => {
    const assistantNodes = nodes().filter(node => {
      const role = String(node.getAttribute?.("data-message-role") || node.getAttribute?.("data-role") || node.getAttribute?.("data-author") || "").toLowerCase();
      const testId = String(node.getAttribute?.("data-testid") || "");
      const cls = String(node.getAttribute?.("class") || "");
      return role === "assistant" || /assistant/i.test(testId) || /\bassistant[-_]message\b/i.test(cls);
    });
    return { count: assistantNodes.length, text: assistantNodes.map(n => (n.innerText || n.textContent || "").trim()).join("\n").trim() };
  };
  const isGenerating = () => {
    const stopBtn = findButtons().find(item => matchesAnyLabel(item, [/stop\s*(generating|responding)?/i, /停止生成/i, /停止回复/i]));
    if (stopBtn) return true;
    const tail = bodyText().slice(-300);
    return /thinking|正在思考|typing|正在输入|generating|正在生成/i.test(tail);
  };
  const stripDraftEcho = (fullText, draftText) => {
    let out = String(fullText || "").replace(/\s+/g, " ").trim();
    const target = String(draftText || "").replace(/\s+/g, " ").trim();
    if (target) out = out.split(target).join(" ").replace(/\s+/g, " ").trim();
    return out;
  };
  const draftText = String(action.draft || "");
  const beforeAssistant = getAssistantSnapshot();
  const beforeReplyBase = stripDraftEcho(bodyText(), draftText);

  const firstSend = await send(draftText);
  if (!firstSend.ok) return firstSend;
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
      const stripped = stripDraftEcho(bodyText(), draftText);
      if (stripped && stripped !== beforeReplyBase) candidate = stripped;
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
      reason: `客服已回复，但发送跟进失败：${secondSend.reason}`,
    };
  }
  await wait(Math.min(800, Math.max(0, Number(action.escalateWaitMs ?? 800))));
  const escalated = escalate();
  return failIfBlocked() || { ok: true, stage: escalated ? "sent_and_escalated" : "followed_up", enteredVia: nav.enteredVia };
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
// + Page.createIsolatedWorld), and imperative ChatKit API fallback.
export async function runAppealDomAction(action, { send, evaluate, mainSessionId, getReplySeq = () => 0, isStopped = () => false } = {}) {
  const inspect = await evaluate(
    `(${inspectAppealPage.toString()})(${JSON.stringify({ expandTimeoutMs: 12_000, iframeWaitMs: action.iframeWaitMs ?? 8_000 })})`,
    mainSessionId,
    25_000
  );
  if (!inspect?.ok) return inspect;
  if (!inspect.chatFound) {
    return {
      ok: false, code: "not_ready", stage: "widget_missing",
      reason: `帮助中心已加载，但未找到客服挂件 <openai-chatkit>（stage=widget_missing${inspect.triggerClicked ? "；已尝试点击展开入口" : ""}），请人工检查。`,
      diagnostics: inspect,
    };
  }
  if (!inspect.chatVisible) {
    return {
      ok: false, code: "not_ready", stage: "widget_collapsed",
      reason: `检测到客服挂件但处于折叠或隐藏状态（stage=widget_collapsed${inspect.triggerClicked ? "；已尝试点击展开入口" : ""}），请人工检查。`,
      diagnostics: inspect,
    };
  }

  const pickBestFrame = (candidates, iframeSrc, iframeOrigin) => (
    candidates.find(item => iframeSrc && item.url === iframeSrc)
    || (iframeOrigin ? candidates.find(item => { try { return new URL(item.url).origin === iframeOrigin; } catch { return false; } }) : null)
    || candidates.find(item => /openai\.com|oaiusercontent\.com|chatkit/i.test(item.url))
    || null
  );
  const sanitizedDiagnostics = info => ({
    ...info,
    iframeSrc: undefined,
    url: info?.url ? String(info.url).split(/[?#]/)[0] : "",
  });

  // Try cross-origin / subframe CDP execution:
  // 1) OOPIF via Target.getTargets(type=iframe) (cross-site iframes)
  // 2) Same-process subframe via Page.getFrameTree + Page.createIsolatedWorld (same-site cross-origin like help.openai.com -> cdn.platform.openai.com)
  const isCrossOrigin = inspect.hasIframe && !inspect.iframeSameOrigin;
  if (isCrossOrigin && typeof send === "function") {
    const iframeOrigin = inspect.iframeOrigin || (() => {
      try { return inspect.iframeSrc ? new URL(inspect.iframeSrc, inspect.url || "https://help.openai.com").origin : ""; }
      catch { return ""; }
    })();
    const frameAction = { ...action, inFrame: true, expandTimeoutMs: 0, loadTimeoutMs: action.loadTimeoutMs ?? 12_000, threadOpenTimeoutMs: action.threadOpenTimeoutMs ?? 10_000, allowEnterFallback: true };
    const frameDiscoverDeadline = Date.now() + Math.max(0, Math.min(8_000, Number(action.frameDiscoverMs ?? 4_000)));
    let oopifTarget = null;
    let sameProcessFrame = null;

    while (!oopifTarget && !sameProcessFrame) {
      if (isStopped()) return { ok: false, code: "stopped", stage: "stopped", reason: "申诉浏览器已关闭，已停止操作。" };
      try {
        const result = await send("Target.getTargets", {}, null, 10_000);
        const candidates = (Array.isArray(result?.targetInfos) ? result.targetInfos : [])
          .filter(target => target?.type === "iframe" && target.targetId && target.url && target.url !== "about:blank");
        oopifTarget = pickBestFrame(candidates, inspect.iframeSrc, iframeOrigin);
      } catch { /* Continue to Page.getFrameTree. */ }

      if (!oopifTarget) {
        try {
          const tree = await send("Page.getFrameTree", {}, mainSessionId, 10_000);
          const mainFrameId = tree?.frameTree?.frame?.id;
          const frames = flattenFrameTree(tree?.frameTree)
            .filter(frame => frame?.id && frame.id !== mainFrameId && frame.url && frame.url !== "about:blank");
          sameProcessFrame = pickBestFrame(frames, inspect.iframeSrc, iframeOrigin);
        } catch { /* No frame tree available. */ }
      }
      if (oopifTarget || sameProcessFrame || Date.now() >= frameDiscoverDeadline) break;
      await pause(250);
    }

    if (oopifTarget) {
      let iframeSessionId = null;
      try {
        const attached = await send("Target.attachToTarget", { targetId: oopifTarget.targetId, flatten: true }, null, 10_000);
        iframeSessionId = attached?.sessionId || null;
        if (iframeSessionId) {
          const frameResult = await evaluate(`(${performAppealDomAction.toString()})(${JSON.stringify(frameAction)})`, iframeSessionId, 130_000);
          // Once we executed inside the real ChatKit frame, return its exact outcome
          // instead of masking it or risking duplicate sends via sendUserMessage.
          return frameResult;
        }
      } catch (error) {
        return {
          ok: false, code: "not_ready", stage: "frame_eval_failed",
          reason: `接入客服跨域 iframe 执行失败（stage=frame_eval_failed；${error?.message || "unknown"}），为防止重复发送已安全停止。`,
          diagnostics: sanitizedDiagnostics(inspect),
        };
      } finally {
        if (iframeSessionId) {
          try { await send("Target.detachFromTarget", { sessionId: iframeSessionId }, null, 5_000); } catch { /* Already detached. */ }
        }
      }
    }

    if (sameProcessFrame) {
      try {
        const world = await send("Page.createIsolatedWorld", {
          frameId: sameProcessFrame.id,
          worldName: "nineRouterAppeal",
        }, mainSessionId, 10_000);
        const contextId = world?.executionContextId;
        if (contextId) {
          const response = await send("Runtime.evaluate", {
            expression: `(${performAppealDomAction.toString()})(${JSON.stringify(frameAction)})`,
            contextId,
            awaitPromise: true,
            returnByValue: true,
          }, mainSessionId, 130_000);
          if (response?.exceptionDetails) {
            return {
              ok: false, code: "not_ready", stage: "frame_eval_failed",
              reason: "在客服子框架内执行脚本异常（stage=frame_eval_failed），为防止重复发送已安全停止。",
              diagnostics: sanitizedDiagnostics(inspect),
            };
          }
          return response?.result?.value;
        }
      } catch (error) {
        return {
          ok: false, code: "not_ready", stage: "frame_eval_failed",
          reason: `在客服同站子框架内执行失败（stage=frame_eval_failed；${error?.message || "unknown"}），为防止重复发送已安全停止。`,
          diagnostics: sanitizedDiagnostics(inspect),
        };
      }
    }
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
  };
  const mainResult = await evaluate(`(${performAppealDomAction.toString()})(${JSON.stringify(mainAction)})`, mainSessionId, 130_000);
  if (mainResult?.ok || mainResult?.sentFirst || mainResult?.code === "manual_intervention" || mainResult?.code === "timeout") return mainResult;

  // Last-resort imperative send ONLY when neither OOPIF nor same-process subframe could be accessed
  // AND ChatKit exposes sendUserMessage({ text }).
  if (isCrossOrigin && inspect.hasSendUserMessage && ["fill_send", "auto"].includes(action.type)) {
    const value = action.type === "fill_send" ? String(action.text || "") : String(action.draft || "");
    const beforeSeq = getReplySeq();
    try {
      await evaluate(`(async()=>{const c=document.querySelector('openai-chatkit');if(!c?.sendUserMessage)throw new Error('missing');await c.sendUserMessage({text:${JSON.stringify(value)}});return true;})()`, mainSessionId, 20_000);
      if (action.type === "fill_send") return { ok: true, stage: "sent", method: "sendUserMessage" };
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
      await evaluate(`(async()=>{const c=document.querySelector('openai-chatkit');if(!c?.sendUserMessage)throw new Error('missing');await c.sendUserMessage({text:${JSON.stringify(String(action.followup || ""))}});return true;})()`, mainSessionId, 20_000);
      return { ok: true, stage: "followed_up", method: "sendUserMessage" };
    } catch {
      return mainResult;
    }
  }
  return mainResult;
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
  let child, stopped = false, nextId = 0, sessionId, pending = Buffer.alloc(0), replySeq = 0;
  const seenSupportIds = new Set();
  const requests = new Map();
  const handleCapturedMessage = message => {
    // Only live completed support messages advance replySeq; history snapshot refreshes never trigger it.
    if (message && !message.kind && message.role === "support" && message.complete === true && message.threadId && message.id) {
      const key = `${message.threadId}:${message.id}`;
      if (!seenSupportIds.has(key)) {
        seenSupportIds.add(key);
        replySeq++;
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
          if (event.error) task.reject(new Error("申诉浏览器操作失败。")); else task.resolve(event.result);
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
      if (response.exceptionDetails) throw new Error("帮助中心页面尚未就绪，请稍后重试。");
      return response.result.value;
    };
    return {
      pid: child.pid, close, send, evaluate,
      domAction: action => runAppealDomAction(action, { send, evaluate, mainSessionId, getReplySeq: () => replySeq, isStopped: () => stopped }),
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
