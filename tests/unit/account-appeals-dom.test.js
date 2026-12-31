import { afterEach, describe, expect, it, vi } from "vitest";
import { applyHelpIdentity, inspectAppealPage, performAppealDomAction, runAppealDomAction } from "@/lib/accountAppeals/browser.mjs";

function createFakeElement(tag, {
  text = "",
  attrs = {},
  children = [],
  shadowChildren = null,
  rect = { width: 320, height: 40 },
  style = { display: "block", visibility: "visible", opacity: "1" },
  disabled = false,
  onClick = null,
  contentDocument = null,
  contentDocumentThrows = false,
  parent = null,
} = {}) {
  const events = [];
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    innerText: text,
    textContent: text,
    value: "",
    disabled,
    children,
    parentElement: parent,
    ownerDocument: null,
    _attrs: { ...attrs },
    _style: style,
    _rect: rect,
    _events: events,
    _clicks: 0,
    getAttribute: name => el._attrs[name] ?? null,
    getBoundingClientRect: () => el._rect,
    focus: vi.fn(),
    click: vi.fn(() => {
      el._clicks++;
      onClick?.(el);
    }),
    dispatchEvent: vi.fn(event => {
      events.push(event);
      return true;
    }),
    contains: target => {
      if (target === el) return true;
      for (const child of el.children || []) {
        if (child.contains?.(target)) return true;
      }
      return false;
    },
    closest: selector => {
      let cur = el;
      while (cur) {
        if (cur.matches?.(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    matches: selector => {
      return selector.split(",").map(s => s.trim()).some(part => {
        if (!part) return false;
        if (part === "*") return true;
        if (part === "textarea") return el.tagName === "TEXTAREA";
        if (part === "button") return el.tagName === "BUTTON";
        if (part === "a") return el.tagName === "A";
        if (part === "li") return el.tagName === "LI";
        if (part === "form") return el.tagName === "FORM";
        if (part === "svg") return el.tagName === "SVG";
        if (part === "circle") return el.tagName === "CIRCLE";
        if (part === "polyline") return el.tagName === "POLYLINE";
        if (part === "[tabindex='0']") return el._attrs.tabindex === "0";
        if (part === "[role='button']") return el._attrs.role === "button";
        if (part === "[role='tab']") return el._attrs.role === "tab";
        if (part === "[role='listitem']") return el._attrs.role === "listitem";
        if (part === "[role='list']") return el._attrs.role === "list";
        if (part === "[role='textbox']") return el._attrs.role === "textbox";
        if (part === "[contenteditable='true']") return el._attrs.contenteditable === "true";
        if (part === "[contenteditable='']") return el._attrs.contenteditable === "";
        if (part === "[data-thread-id]") return el._attrs["data-thread-id"] !== undefined;
        if (part === "[data-testid*='thread' i]") return /thread/i.test(el._attrs["data-testid"] || "");
        if (part === "[data-testid*='conversation' i]") return /conversation/i.test(el._attrs["data-testid"] || "");
        if (part === "ul" || part === "ol") return el.tagName === part.toUpperCase();
        return false;
      });
    },
    querySelectorAll: selector => {
      const result = [];
      const walk = nodes => {
        for (const node of nodes || []) {
          if (selector === "*" || node.matches?.(selector)) result.push(node);
          if (node.children?.length) walk(node.children);
        }
      };
      walk(el.children);
      return result;
    },
    querySelector: selector => el.querySelectorAll(selector)[0] || null,
  };
  for (const child of children) child.parentElement = el;
  if (shadowChildren) {
    const shadow = {
      get textContent() {
        return shadowChildren.map(n => n.innerText || n.textContent || "").join(" ");
      },
      querySelectorAll: selector => {
        const result = [];
        const walk = nodes => {
          for (const node of nodes || []) {
            if (selector === "*" || node.matches?.(selector)) result.push(node);
            if (node.children?.length) walk(node.children);
          }
        };
        walk(shadowChildren);
        return result;
      },
    };
    el.shadowRoot = shadow;
  }
  if (contentDocumentThrows) {
    Object.defineProperty(el, "contentDocument", {
      get() { throw new Error("SecurityError: Blocked cross-origin frame"); },
    });
  } else if (contentDocument) {
    el.contentDocument = contentDocument;
  }
  return el;
}

function installPage({ hostname = "help.openai.com", href = "https://help.openai.com/zh-hans-cn", bodyText = "", bodyChildren = [] } = {}) {
  const body = createFakeElement("body", { text: bodyText, children: bodyChildren });
  const doc = {
    body,
    title: "OpenAI Help Center",
    querySelectorAll: selector => body.querySelectorAll(selector),
    querySelector: selector => {
      if (selector === "openai-chatkit") return body.querySelectorAll("*").find(n => n.tagName === "OPENAI-CHATKIT") || null;
      if (selector.includes('aria-label="打开对话"')) {
        return body.querySelectorAll("button").find(n => ["打开对话", "Open chat", "Open support chat", "打开客服对话"].includes(n._attrs["aria-label"])) || null;
      }
      return body.querySelector(selector);
    },
  };
  vi.stubGlobal("window", {});
  vi.stubGlobal("location", { hostname, href });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("getComputedStyle", node => node._style || { display: "block", visibility: "visible", opacity: "1" });
  vi.stubGlobal("InputEvent", class { constructor(type, init) { this.type = type; Object.assign(this, init); } });
  vi.stubGlobal("Event", class { constructor(type, init) { this.type = type; Object.assign(this, init); } });
  vi.stubGlobal("KeyboardEvent", class { constructor(type, init) { this.type = type; Object.assign(this, init); } });
  return { body, doc };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Help Center DOM inspection & automation", () => {
  it("expands a collapsed launcher bubble and does not false-positive on passive navbar login text", async () => {
    const bodyChildren = [];
    const composer = createFakeElement("textarea", { attrs: { placeholder: "Describe your issue" } });
    const sendBtn = createFakeElement("button", { text: "Send", attrs: { "aria-label": "Send message" } });
    const chat = createFakeElement("openai-chatkit", { shadowChildren: [composer, sendBtn] });
    const launcher = createFakeElement("button", {
      text: "Open chat",
      attrs: { "aria-label": "Open chat" },
      onClick: () => bodyChildren.push(chat),
    });
    bodyChildren.push(launcher);
    installPage({ bodyText: "OpenAI Help Center 登录 Log in", bodyChildren });

    const inspect = await inspectAppealPage({ expandTimeoutMs: 1000 });
    expect(inspect).toMatchObject({ ok: true, chatFound: true, chatVisible: true, hasShadowRoot: true, triggerClicked: true });
    expect(launcher.click).toHaveBeenCalledTimes(1);
  });

  it("locates composer and send button inside <openai-chatkit> shadowRoot itself", async () => {
    const composer = createFakeElement("textarea", { attrs: { placeholder: "Message" } });
    const shadowChildren = [];
    const sendBtn = createFakeElement("button", {
      text: "Send",
      onClick: () => shadowChildren.push(createFakeElement("div", { text: composer.value, attrs: { "data-message-role": "user" } })),
    });
    shadowChildren.push(composer, sendBtn);
    const chat = createFakeElement("openai-chatkit", { shadowChildren });
    installPage({ bodyText: "Help Center 登录", bodyChildren: [chat] });

    const result = await performAppealDomAction({ type: "fill_send", text: "Hello support", expandTimeoutMs: 0, sendWaitMs: 0, verifySendTimeoutMs: 300 });
    expect(result).toMatchObject({ ok: true, stage: "sent", method: "button", verified: true });
    expect(composer.value).toBe("Hello support");
    expect(sendBtn.click).toHaveBeenCalledTimes(1);
  });

  it("traverses same-origin iframes nested inside <openai-chatkit> shadowRoot", async () => {
    const composer = createFakeElement("textarea", { attrs: { placeholder: "Write message" } });
    const iframeKids = [];
    const sendBtn = createFakeElement("button", {
      text: "发送",
      onClick: () => iframeKids.push(createFakeElement("div", { text: composer.value, attrs: { "data-message-role": "user" } })),
    });
    iframeKids.push(composer, sendBtn);
    const iframeBody = createFakeElement("body", { children: iframeKids });
    const iframe = createFakeElement("iframe", {
      attrs: { src: "https://help.openai.com/chatkit" },
      contentDocument: { body: iframeBody, querySelectorAll: s => iframeBody.querySelectorAll(s) },
    });
    const chat = createFakeElement("openai-chatkit", { shadowChildren: [iframe] });
    installPage({ bodyChildren: [chat] });

    const result = await performAppealDomAction({ type: "fill_send", text: "Follow up", expandTimeoutMs: 0, sendWaitMs: 0, verifySendTimeoutMs: 300 });
    expect(result).toMatchObject({ ok: true, stage: "sent", method: "button", verified: true });
    expect(composer.value).toBe("Follow up");
    expect(sendBtn.click).toHaveBeenCalledTimes(1);
  });

  it("enters the most recent open thread from the thread list, skips closed threads, follows up and escalates", async () => {
    const shadowChildren = [];
    const composer = createFakeElement("textarea", { attrs: { placeholder: "Reply" } });
    const sendBtn = createFakeElement("button", {
      text: "Send",
      onClick: () => shadowChildren.push(createFakeElement("div", { text: composer.value, attrs: { "data-message-role": "user" } })),
    });
    const escalateBtn = createFakeElement("button", { text: "Escalate" });
    const existingMsg = createFakeElement("div", { text: "Earlier support message in this open ticket", attrs: { "data-message-role": "assistant" } });
    const closedThread = createFakeElement("button", {
      text: "Old account ticket · Closed",
      attrs: { "data-thread-id": "thr_closed", role: "listitem" },
    });
    const openThread = createFakeElement("button", {
      text: "Recent quality drop · Open",
      attrs: { "data-thread-id": "thr_open", role: "listitem" },
      onClick: () => {
        shadowChildren.length = 0;
        shadowChildren.push(existingMsg, composer, sendBtn, escalateBtn);
      },
    });
    shadowChildren.push(closedThread, openThread);
    const chat = createFakeElement("openai-chatkit", { shadowChildren });
    installPage({ bodyChildren: [chat] });

    const result = await performAppealDomAction({
      type: "auto",
      draft: "Initial appeal",
      followup: "Clean follow-up",
      expandTimeoutMs: 0,
      loadTimeoutMs: 500,
      threadOpenTimeoutMs: 1000,
      threadContentWaitMs: 300,
      verifySendTimeoutMs: 300,
      escalateWaitMs: 0,
      sendWaitMs: 0,
    });
    expect(result).toMatchObject({ ok: true, stage: "followed_up_and_escalated", enteredVia: "existing_thread", threadId: "thr_open", verified: true });
    expect(closedThread.click).not.toHaveBeenCalled();
    expect(openThread.click).toHaveBeenCalledTimes(1);
    expect(composer.value).toBe("Clean follow-up");
    expect(escalateBtn.click).toHaveBeenCalledTimes(1);
  });

  it("starts a new conversation when all existing threads are closed, waits for reply, follows up and escalates", async () => {
    const shadowChildren = [];
    const replyNode = createFakeElement("div", { text: "" });
    const composer = createFakeElement("textarea", { attrs: { placeholder: "Ask" } });
    const escalateBtn = createFakeElement("button", { text: "转人工" });
    let sendCount = 0;
    const sendBtn = createFakeElement("button", {
      text: "Send",
      onClick: () => {
        sendCount++;
        shadowChildren.push(createFakeElement("div", { text: composer.value, attrs: { "data-message-role": "user" } }));
        if (sendCount === 1) setTimeout(() => { replyNode.innerText = "Assistant replied with details"; }, 60);
      },
    });
    const closedThread = createFakeElement("button", {
      text: "Previous issue · 已关闭",
      attrs: { "data-thread-id": "thr_1", role: "listitem" },
    });
    const newBtn = createFakeElement("button", {
      text: "New conversation",
      onClick: () => {
        shadowChildren.length = 0;
        shadowChildren.push(composer, sendBtn, escalateBtn, replyNode);
      },
    });
    shadowChildren.push(closedThread, newBtn);
    const chat = createFakeElement("openai-chatkit", { shadowChildren });
    installPage({ bodyChildren: [chat] });

    const result = await performAppealDomAction({
      type: "auto",
      draft: "First message",
      followup: "Second follow-up",
      expandTimeoutMs: 0,
      loadTimeoutMs: 500,
      threadOpenTimeoutMs: 1000,
      verifySendTimeoutMs: 300,
      replyTimeoutMs: 2000,
      pollIntervalMs: 50,
      escalateWaitMs: 0,
      sendWaitMs: 0,
    });
    expect(result).toMatchObject({ ok: true, stage: "sent_and_escalated", enteredVia: "new_thread", verified: true });
    expect(closedThread.click).not.toHaveBeenCalled();
    expect(newBtn.click).toHaveBeenCalledTimes(1);
    expect(sendCount).toBe(2);
    expect(composer.value).toBe("Second follow-up");
    expect(escalateBtn.click).toHaveBeenCalledTimes(1);
  });

  it("handles duplicate Open existing thread prompts inside shadowRoot", async () => {
    const shadowChildren = [];
    const composer = createFakeElement("textarea");
    const sendBtn = createFakeElement("button", {
      text: "Send",
      onClick: () => shadowChildren.push(createFakeElement("div", { text: composer.value, attrs: { "data-message-role": "user" } })),
    });
    const escalateBtn = createFakeElement("button", { text: "Human specialist" });
    const banner = createFakeElement("div", { text: "You already have an existing thread. Open existing thread." });
    const openExisting = createFakeElement("button", {
      text: "Open existing thread",
      onClick: () => {
        shadowChildren.length = 0;
        shadowChildren.push(composer, sendBtn, escalateBtn);
      },
    });
    shadowChildren.push(banner, openExisting);
    const chat = createFakeElement("openai-chatkit", { shadowChildren });
    installPage({ bodyChildren: [chat] });

    const result = await performAppealDomAction({
      type: "auto",
      draft: "Draft",
      followup: "Follow-up",
      expandTimeoutMs: 0,
      duplicateWaitMs: 0,
      threadOpenTimeoutMs: 1000,
      verifySendTimeoutMs: 300,
      escalateWaitMs: 0,
      sendWaitMs: 0,
    });
    expect(result).toMatchObject({ ok: true, stage: "followed_up_and_escalated", enteredVia: "duplicate", verified: true });
    expect(openExisting.click).toHaveBeenCalledTimes(1);
    expect(composer.value).toBe("Follow-up");
  });

  it("returns explicit diagnostic stage when stuck on thread list or missing widget", async () => {
    const closedOnly = createFakeElement("button", {
      text: "Old case · Resolved",
      attrs: { "data-thread-id": "thr_old", role: "listitem" },
    });
    const chat = createFakeElement("openai-chatkit", { shadowChildren: [closedOnly] });
    installPage({ bodyChildren: [chat] });
    const stuck = await performAppealDomAction({ type: "auto", followup: "Follow", expandTimeoutMs: 0, loadTimeoutMs: 100 });
    expect(stuck).toMatchObject({ ok: false, code: "not_ready", stage: "thread_list_stuck" });
    expect(stuck.reason).toContain("stage=thread_list_stuck");
    expect(stuck.diagnostics.closedThreadCount).toBe(1);

    installPage({ bodyText: "Help Center 登录", bodyChildren: [] });
    const missing = await performAppealDomAction({ type: "fill_send", text: "Hi", expandTimeoutMs: 0 });
    expect(missing).toMatchObject({ ok: false, code: "not_ready", stage: "widget_missing" });
    expect(missing.reason).toContain("stage=widget_missing");

    const hiddenChat = createFakeElement("openai-chatkit", { rect: { width: 0, height: 0 }, style: { display: "none", visibility: "hidden", opacity: "0" } });
    installPage({ bodyChildren: [hiddenChat] });
    const collapsed = await performAppealDomAction({ type: "fill_send", text: "Hi", expandTimeoutMs: 0 });
    expect(collapsed).toMatchObject({ ok: false, code: "not_ready", stage: "widget_collapsed" });
    expect(collapsed.reason).toContain("stage=widget_collapsed");

    const bannerOnly = createFakeElement("div", { text: "Duplicate ticket: already have an existing thread" });
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren: [bannerOnly] })] });
    const dupUnresolved = await performAppealDomAction({ type: "auto", followup: "Follow", expandTimeoutMs: 0 });
    expect(dupUnresolved).toMatchObject({ ok: false, code: "manual_intervention", stage: "duplicate_unresolved" });

    const composerOnly = createFakeElement("textarea");
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren: [composerOnly] })] });
    const noSend = await performAppealDomAction({ type: "fill_send", text: "Hello", expandTimeoutMs: 0, sendWaitMs: 0 });
    expect(noSend).toMatchObject({ ok: false, code: "not_ready", stage: "send_button_not_found" });

    const noEscalate = await performAppealDomAction({ type: "escalate", expandTimeoutMs: 0 });
    expect(noEscalate).toMatchObject({ ok: false, code: "not_found", stage: "escalate_not_found" });
  });

  it("stops safely on CAPTCHA or explicit login-expired redirects", async () => {
    installPage({ hostname: "auth.openai.com", href: "https://auth.openai.com/login", bodyText: "Sign in" });
    expect(await inspectAppealPage()).toMatchObject({ ok: false, code: "manual_intervention", stage: "login_expired" });

    installPage({ bodyText: "Verify you are human", bodyChildren: [] });
    expect(await performAppealDomAction({ type: "auto", followup: "Hi", expandTimeoutMs: 0 }))
      .toMatchObject({ ok: false, code: "manual_intervention", stage: "security_gate" });

    installPage({ bodyText: "Please log in again to continue", bodyChildren: [] });
    expect(await performAppealDomAction({ type: "auto", followup: "Hi", expandTimeoutMs: 0 }))
      .toMatchObject({ ok: false, code: "manual_intervention", stage: "login_expired" });
  });

  it("returns iframe_inaccessible diagnostic when cross-origin iframe cannot be read and has no imperative API", async () => {
    const iframe = createFakeElement("iframe", {
      attrs: { src: "https://cdn.platform.openai.com/chatkit/frame" },
      contentDocumentThrows: true,
    });
    const chat = createFakeElement("openai-chatkit", { shadowChildren: [iframe] });
    installPage({ bodyChildren: [chat] });

    const result = await performAppealDomAction({ type: "fill_send", text: "Hello", expandTimeoutMs: 0, loadTimeoutMs: 0 });
    expect(result).toMatchObject({ ok: false, code: "not_ready", stage: "iframe_inaccessible" });
    expect(result.reason).toContain("https://cdn.platform.openai.com");
  });

  it("orchestrates cross-origin OOPIF iframe via CDP targets and detaches cleanly", async () => {
    const send = vi.fn(async (method) => {
      if (method === "Target.getTargets") {
        return { targetInfos: [{ targetId: "if-1", type: "iframe", url: "https://cdn.platform.openai.com/chatkit/frame" }] };
      }
      if (method === "Target.attachToTarget") return { sessionId: "sess-if-1" };
      if (method === "Target.detachFromTarget") return {};
      return {};
    });
    const evaluate = vi.fn(async (_expr, target) => {
      if (target === "main-1") {
        return {
          ok: true, chatFound: true, chatVisible: true, hasShadowRoot: true,
          hasIframe: true, iframeSrc: "https://cdn.platform.openai.com/chatkit/frame", iframeSameOrigin: false,
          hasFocusComposer: true, hasSendUserMessage: true, url: "https://help.openai.com/zh-hans-cn",
        };
      }
      if (target === "sess-if-1") {
        return { ok: true, stage: "followed_up_and_escalated", enteredVia: "existing_thread" };
      }
      throw new Error(`unexpected target ${target}`);
    });

    const result = await runAppealDomAction(
      { type: "auto", draft: "Draft", followup: "Follow" },
      { send, evaluate, mainSessionId: "main-1" }
    );
    expect(result).toMatchObject({ ok: true, stage: "followed_up_and_escalated", enteredVia: "existing_thread", execTarget: "oopif" });
    expect(send).toHaveBeenCalledWith("Target.attachToTarget", { targetId: "if-1", flatten: true }, null, 10_000);
    expect(send).toHaveBeenCalledWith("Target.detachFromTarget", { sessionId: "sess-if-1" }, null, 5_000);
    expect(evaluate.mock.calls[1][0]).toContain('"inFrame":true');
  });

  it("falls back to imperative sendUserMessage({ text }) with replySeq and userMessageSeq tracking when OOPIF target is unavailable", async () => {
    let seq = 0;
    let userSeq = 0;
    const send = vi.fn(async method => method === "Target.getTargets" ? { targetInfos: [] } : {});
    const sentPayloads = [];
    const evaluate = vi.fn(async expr => {
      if (expr.includes("inspectAppealPage")) {
        return {
          ok: true, chatFound: true, chatVisible: true, hasShadowRoot: true,
          hasIframe: true, iframeSrc: "https://cdn.platform.openai.com/chatkit/frame", iframeSameOrigin: false,
          hasFocusComposer: true, hasSendUserMessage: true, url: "https://help.openai.com/zh-hans-cn",
        };
      }
      if (expr.includes("sendUserMessage({text:")) {
        sentPayloads.push(expr);
        userSeq++;
        if (sentPayloads.length === 1) seq++;
        return true;
      }
      return { ok: false, code: "not_ready", stage: "iframe_inaccessible", reason: "cross-origin" };
    });

    const result = await runAppealDomAction(
      { type: "auto", draft: "First draft", followup: "Second followup", replyTimeoutMs: 500, sendReceiptWaitMs: 300, frameDiscoverMs: 0 },
      { send, evaluate, mainSessionId: "main-1", getReplySeq: () => seq, getUserMessageSeq: () => userSeq }
    );
    expect(result).toMatchObject({ ok: true, stage: "followed_up", method: "sendUserMessage", verified: true, verifiedBy: "capture" });
    expect(sentPayloads[0]).toContain('{text:"First draft"}');
    expect(sentPayloads[1]).toContain('{text:"Second followup"}');
  });

  it("blocks sendUserMessage fallback fake success when no ChatKit capture receipt arrives", async () => {
    const send = vi.fn(async method => method === "Target.getTargets" ? { targetInfos: [] } : {});
    const evaluate = vi.fn(async expr => {
      if (expr.includes("inspectAppealPage")) {
        return {
          ok: true, chatFound: true, chatVisible: true, hasShadowRoot: true,
          hasIframe: true, iframeSrc: "https://cdn.platform.openai.com/chatkit/frame", iframeSameOrigin: false,
          hasFocusComposer: true, hasSendUserMessage: true, url: "https://help.openai.com/zh-hans-cn",
        };
      }
      if (expr.includes("sendUserMessage({text:")) return true;
      return { ok: false, code: "not_ready", stage: "iframe_inaccessible", reason: "cross-origin" };
    });

    const result = await runAppealDomAction(
      { type: "fill_send", text: "Ghost message", sendReceiptWaitMs: 250, frameDiscoverMs: 0 },
      { send, evaluate, mainSessionId: "main-1", getReplySeq: () => 0, getUserMessageSeq: () => 0 }
    );
    expect(result).toMatchObject({ ok: false, code: "not_verified", stage: "send_unverified", method: "sendUserMessage", verified: false });
  });

  it("allows applyHelpIdentity to retry clicking the launcher if openai-chatkit has not mounted yet", async () => {
    const trigger = { click: vi.fn() };
    let fakeNow = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    vi.stubGlobal("location", { hostname: "help.openai.com" });
    vi.stubGlobal("window", { __nineRouterAppealAccount: "one@example.com", __nineRouterAppealChatOpened: false });
    vi.stubGlobal("document", {
      body: { innerText: "OpenAI Help Center" },
      querySelector: selector => selector === "openai-chatkit" ? null : selector.includes("打开对话") ? trigger : null,
    });
    expect(await applyHelpIdentity({ email: "one@example.com" })).toEqual({ ready: false });
    expect(trigger.click).toHaveBeenCalledTimes(1);
    // Repeated 500ms polls must NOT flicker/re-click the launcher.
    fakeNow += 500;
    expect(await applyHelpIdentity({ email: "one@example.com" })).toEqual({ ready: false });
    expect(trigger.click).toHaveBeenCalledTimes(1);
    fakeNow += 1000;
    expect(await applyHelpIdentity({ email: "one@example.com" })).toEqual({ ready: false });
    expect(trigger.click).toHaveBeenCalledTimes(1);
    // After 5s cooldown, retries once (capped at 3 attempts total).
    fakeNow += 5000;
    expect(await applyHelpIdentity({ email: "one@example.com" })).toEqual({ ready: false });
    expect(trigger.click).toHaveBeenCalledTimes(2);
    fakeNow += 6000;
    expect(await applyHelpIdentity({ email: "one@example.com" })).toEqual({ ready: false });
    expect(trigger.click).toHaveBeenCalledTimes(3);
    fakeNow += 6000;
    expect(await applyHelpIdentity({ email: "one@example.com" })).toEqual({ ready: false });
    expect(trigger.click).toHaveBeenCalledTimes(3);
    vi.restoreAllMocks();
  });

  it("handles same-process cross-origin subframe via Page.getFrameTree + Page.createIsolatedWorld (P0-1)", async () => {
    const send = vi.fn(async (method) => {
      if (method === "Target.getTargets") return { targetInfos: [] };
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "main-frame", url: "https://help.openai.com/zh-hans-cn" },
            childFrames: [{ frame: { id: "sub-frame-1", url: "https://cdn.platform.openai.com/chatkit/index.html" } }],
          },
        };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 42 };
      if (method === "Runtime.evaluate") {
        return { result: { value: { ok: true, stage: "sent_and_escalated", enteredVia: "new_thread" } } };
      }
      return {};
    });
    const evaluate = vi.fn(async () => ({
      ok: true, chatFound: true, chatVisible: true, hasShadowRoot: true,
      hasIframe: true, iframeSrc: "https://cdn.platform.openai.com/chatkit/index.html", iframeOrigin: "https://cdn.platform.openai.com", iframeSameOrigin: false,
      hasFocusComposer: true, hasSendUserMessage: true, url: "https://help.openai.com/zh-hans-cn",
    }));

    const result = await runAppealDomAction(
      { type: "auto", draft: "Draft", followup: "Follow", frameDiscoverMs: 0 },
      { send, evaluate, mainSessionId: "main-1" }
    );
    expect(result).toMatchObject({ ok: true, stage: "sent_and_escalated", enteredVia: "new_thread", execTarget: "same_process_frame" });
    expect(send).toHaveBeenCalledWith("Page.createIsolatedWorld", { frameId: "sub-frame-1", worldName: "nineRouterAppeal" }, "main-1", 10_000);
    expect(send).toHaveBeenCalledWith("Runtime.evaluate", expect.objectContaining({ contextId: 42, awaitPromise: true, returnByValue: true }), "main-1", 130_000);
  });

  it("does NOT fall back to duplicate sendUserMessage when frame evaluation throws (P1-3)", async () => {
    const send = vi.fn(async method => {
      if (method === "Target.getTargets") return { targetInfos: [{ targetId: "if-1", type: "iframe", url: "https://cdn.platform.openai.com/chatkit" }] };
      if (method === "Target.attachToTarget") return { sessionId: "sess-if-1" };
      if (method === "Target.detachFromTarget") return {};
      return {};
    });
    const evaluate = vi.fn(async (_expr, target) => {
      if (target === "main-1") {
        return {
          ok: true, chatFound: true, chatVisible: true, hasShadowRoot: true,
          hasIframe: true, iframeSrc: "https://cdn.platform.openai.com/chatkit", iframeOrigin: "https://cdn.platform.openai.com", iframeSameOrigin: false,
          hasFocusComposer: true, hasSendUserMessage: true, url: "https://help.openai.com/zh-hans-cn?token=secret",
        };
      }
      throw new Error("timeout after first send");
    });

    const result = await runAppealDomAction(
      { type: "auto", draft: "Draft", followup: "Follow", frameDiscoverMs: 0 },
      { send, evaluate, mainSessionId: "main-1" }
    );
    expect(result).toMatchObject({ ok: false, code: "not_ready", stage: "frame_eval_failed" });
    expect(result.diagnostics.url).toBe("https://help.openai.com/zh-hans-cn");
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith("Target.detachFromTarget", { sessionId: "sess-if-1" }, null, 5_000);
  });

  it("accepts lingering duplicate banner when composer becomes visible (P0-4) and ignores duplicate words in normal messages", async () => {
    const shadowChildren = [];
    const composer = createFakeElement("textarea");
    const sendBtn = createFakeElement("button", {
      text: "Send",
      attrs: { "aria-label": "Send message", title: "Submit reply" },
      onClick: () => shadowChildren.push(createFakeElement("div", { text: composer.value, attrs: { "data-message-role": "user" } })),
    });
    const banner = createFakeElement("div", { text: "You already have an existing thread." });
    const openExisting = createFakeElement("button", {
      text: "Open existing thread",
      onClick: () => {
        // Simulate banner lingering even after composer appears.
        shadowChildren.push(composer, sendBtn);
      },
    });
    shadowChildren.push(banner, openExisting);
    const chat = createFakeElement("openai-chatkit", { shadowChildren });
    installPage({ bodyChildren: [chat] });

    const dupResult = await performAppealDomAction({
      type: "auto", draft: "Draft", followup: "Follow-up",
      expandTimeoutMs: 0, duplicateWaitMs: 0, threadOpenTimeoutMs: 300, verifySendTimeoutMs: 300, escalateWaitMs: 0, sendWaitMs: 0,
    });
    expect(dupResult).toMatchObject({ ok: true, stage: "followed_up", enteredVia: "duplicate", verified: true });
    expect(composer.value).toBe("Follow-up");

    // Normal conversation mentioning "duplicate" in text with a composer must NOT be treated as duplicate.
    const normalComposer = createFakeElement("textarea");
    const normalMsg = createFakeElement("div", { text: "This is not a duplicate ticket, I just have a question." });
    const normalKids = [normalMsg, normalComposer];
    const normalSend = createFakeElement("button", {
      text: "Send",
      attrs: { "aria-label": "Send message" },
      onClick: () => normalKids.push(createFakeElement("div", { text: normalComposer.value, attrs: { "data-message-role": "user" } })),
    });
    normalKids.push(normalSend);
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren: normalKids })] });
    const normalResult = await performAppealDomAction({ type: "fill_send", text: "My appeal", expandTimeoutMs: 0, sendWaitMs: 0, verifySendTimeoutMs: 300 });
    expect(normalResult).toMatchObject({ ok: true, stage: "sent", method: "button", verified: true });
    expect(normalComposer.value).toBe("My appeal");
  });

  it("matches anchored labels separately (P1-1), filters out FAQ links (P1-5), checks nodeType across realms (P0-2), and strips URL query (P2)", async () => {
    // P0-2: Stub global Element to a different class so `instanceof Element` would fail!
    vi.stubGlobal("Element", class OtherRealmElement {});
    const faqLink = createFakeElement("a", { text: "How to manage billing and quality", attrs: { href: "https://help.openai.com/en/articles/12345" } });
    const plainLi = createFakeElement("li", { text: "Account guide for developers" });
    const listWrap = createFakeElement("ul", { children: [plainLi] });
    const newBtn = createFakeElement("button", {
      text: "New conversation",
      onClick: () => {
        shadowChildren.length = 0;
        shadowChildren.push(composer, sendBtn);
      },
    });
    const composer = createFakeElement("textarea");
    // P1-1: innerText="Send" + aria-label="Send message" + title="Click to send" must match /^send$/i.
    const sendBtn = createFakeElement("button", {
      text: "Send",
      attrs: { "aria-label": "Send message", title: "Click to send" },
      onClick: () => shadowChildren.push(createFakeElement("div", { text: composer.value, attrs: { "data-message-role": "user" } })),
    });
    const shadowChildren = [faqLink, listWrap, newBtn];
    const chat = createFakeElement("openai-chatkit", { shadowChildren });
    installPage({ href: "https://help.openai.com/zh-hans-cn?session=supersecret#frag", bodyChildren: [chat] });

    const inspect = await inspectAppealPage({ expandTimeoutMs: 0 });
    expect(inspect.url).toBe("https://help.openai.com/zh-hans-cn");

    const res = await performAppealDomAction({ type: "fill_send", text: "Hello", expandTimeoutMs: 0, loadTimeoutMs: 200, threadOpenTimeoutMs: 500, sendWaitMs: 0, verifySendTimeoutMs: 300 });
    expect(res).toMatchObject({ ok: true, stage: "sent", method: "button", verified: true });
    expect(faqLink.click).not.toHaveBeenCalled();
    expect(plainLi.click).not.toHaveBeenCalled();
    expect(newBtn.click).toHaveBeenCalledTimes(1);
    expect(sendBtn.click).toHaveBeenCalledTimes(1);
  });

  it("ignores user bubble echo and waits for stabilized assistant reply (P1-2) and stops when closed (P2)", async () => {
    const shadowChildren = [];
    const composer = createFakeElement("textarea");
    const userBubble = createFakeElement("div", { text: "", attrs: { "data-message-role": "user" } });
    const assistantBubble = createFakeElement("div", { text: "", attrs: { "data-message-role": "assistant" } });
    let sends = 0;
    const sendBtn = createFakeElement("button", {
      text: "Send",
      onClick: () => {
        sends++;
        if (sends === 1) {
          // User echo renders first; assistant streams token-by-token then stabilizes.
          userBubble.innerText = "First appeal draft";
          setTimeout(() => { assistantBubble.innerText = "Hello"; }, 30);
          setTimeout(() => { assistantBubble.innerText = "Hello, I can help you review that."; }, 75);
        } else {
          userBubble.innerText = `${userBubble.innerText}\n${composer.value}`;
        }
      },
    });
    shadowChildren.push(composer, sendBtn, userBubble, assistantBubble);
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren })] });

    const res = await performAppealDomAction({
      type: "auto", draft: "First appeal draft", followup: "Follow-up after stable reply",
      expandTimeoutMs: 0, replyTimeoutMs: 2000, pollIntervalMs: 50, minReplyStablePolls: 2, verifySendTimeoutMs: 300, escalateWaitMs: 0, sendWaitMs: 0,
    });
    expect(res).toMatchObject({ ok: true, stage: "followed_up", verified: true });
    expect(sends).toBe(2);
    expect(assistantBubble.innerText).toBe("Hello, I can help you review that.");

    // P2: isStopped exits the imperative reply wait loop immediately.
    const stopRes = await runAppealDomAction(
      { type: "auto", draft: "Draft", followup: "Follow", replyTimeoutMs: 5000, frameDiscoverMs: 0 },
      {
        send: vi.fn(async method => method === "Target.getTargets" ? { targetInfos: [] } : {}),
        evaluate: vi.fn(async expr => expr.includes("inspectAppealPage")
          ? { ok: true, chatFound: true, chatVisible: true, hasShadowRoot: true, hasIframe: true, iframeSrc: "https://cdn.platform.openai.com/chatkit", iframeOrigin: "https://cdn.platform.openai.com", iframeSameOrigin: false, hasSendUserMessage: true, url: "https://help.openai.com/zh-hans-cn" }
          : expr.includes("sendUserMessage") ? true : { ok: false, code: "not_ready", stage: "iframe_inaccessible" }),
        mainSessionId: "main-1",
        isStopped: () => true,
      }
    );
    expect(stopRes).toMatchObject({ ok: false, code: "stopped", stage: "stopped" });
  });

  it("opens Chat history even when a blank composer is visible, skips blank ticket 500VU00001LslVDYAZ, and follows up on 500VU00001Le6baYAB", async () => {
    const shadowChildren = [];
    const historyBtn = createFakeElement("button", {
      text: "Chat history",
      attrs: { "aria-label": "Chat history" },
      onClick: () => {
        shadowChildren.length = 0;
        const todayHeader = createFakeElement("h4", { text: "Today" });
        const blankItem = createFakeElement("button", {
          text: "500VU00001LslVDYAZ",
          onClick: () => {
            // Completely blank ticket view: only case ID title + composer
            shadowChildren.length = 0;
            shadowChildren.push(
              createFakeElement("div", { text: "500VU00001LslVDYAZ" }),
              historyBtn,
              composer,
              sendBtn
            );
          },
        });
        const blankGroup = createFakeElement("div", { children: [todayHeader, blankItem] });
        const weekHeader = createFakeElement("h4", { text: "Last 7 days" });
        const realItem = createFakeElement("button", {
          text: "I use Codex on desktop for daily coding, an... 500VU00001Le6baYAB",
          onClick: () => {
            shadowChildren.length = 0;
            shadowChildren.push(
              createFakeElement("div", { text: "500VU00001Le6baYAB" }),
              createFakeElement("div", { text: "I’ve sent your message for a closer look.", attrs: { "data-message-role": "assistant" } }),
              historyBtn,
              composer,
              sendBtn
            );
          },
        });
        const weekGroup = createFakeElement("div", { children: [weekHeader, realItem] });
        shadowChildren.push(blankGroup, weekGroup);
      },
    });
    const composer = createFakeElement("textarea", { attrs: { placeholder: "+ Ask a support question..." } });
    const sentTexts = [];
    const sendBtn = createFakeElement("button", {
      text: "Send",
      onClick: () => {
        sentTexts.push(composer.value);
        shadowChildren.push(createFakeElement("div", { text: composer.value, attrs: { "data-message-role": "user" } }));
      },
    });
    // Initial view mimics real ChatKit: blank composer + Chat history toggle in header
    shadowChildren.push(historyBtn, composer, sendBtn);
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren })] });

    const res = await performAppealDomAction({
      type: "auto",
      draft: "Should never be sent as new ticket",
      followup: "Following up on existing open case",
      expandTimeoutMs: 0,
      loadTimeoutMs: 200,
      historyWaitMs: 300,
      threadOpenTimeoutMs: 300,
      threadContentWaitMs: 500,
      minBlankSettleMs: 0,
      verifySendTimeoutMs: 300,
      escalateWaitMs: 0,
      sendWaitMs: 0,
    });
    expect(res).toMatchObject({
      ok: true,
      stage: "followed_up",
      enteredVia: "existing_thread",
      threadId: "500VU00001Le6baYAB",
      verified: true,
    });
    expect(historyBtn.click).toHaveBeenCalled();
    expect(sentTexts).toEqual(["Following up on existing open case"]);
  });

  it("rejects fake send when neither DOM bubble nor network receipt appears", async () => {
    const composer = createFakeElement("textarea", { attrs: { placeholder: "+ Ask a support question..." } });
    const sendBtn = createFakeElement("button", {
      text: "Send",
      onClick: () => {
        // Simulate ChatKit silently clearing composer without creating any bubble
        composer.value = "";
      },
    });
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren: [composer, sendBtn] })] });

    const res = await performAppealDomAction({
      type: "auto",
      draft: "Appeal message",
      followup: "Follow-up message",
      expandTimeoutMs: 0,
      loadTimeoutMs: 100,
      verifySendTimeoutMs: 250,
      sendWaitMs: 0,
    });
    expect(res).toMatchObject({ ok: false, code: "not_verified", stage: "send_unverified", verified: false, sentAttempted: true });
  });

  it("does not treat case ID title or Loading noise as an assistant reply", async () => {
    const shadowChildren = [];
    const header = createFakeElement("div", { text: "New chat" });
    const composer = createFakeElement("textarea");
    const sendBtn = createFakeElement("button", {
      text: "Send",
      onClick: () => {
        shadowChildren.push(createFakeElement("div", { text: composer.value, attrs: { "data-message-role": "user" } }));
        // Only unrelated UI chrome changes (title -> bare case ID)
        header.innerText = "500VU00001LslVDYAZ Today Loading...";
      },
    });
    shadowChildren.push(header, composer, sendBtn);
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren })] });

    const res = await performAppealDomAction({
      type: "auto",
      draft: "Initial appeal draft",
      followup: "Second followup",
      expandTimeoutMs: 0,
      loadTimeoutMs: 100,
      verifySendTimeoutMs: 250,
      replyTimeoutMs: 350,
      pollIntervalMs: 50,
      minReplyStablePolls: 2,
      sendWaitMs: 0,
    });
    expect(res).toMatchObject({ ok: false, code: "timeout", stage: "reply_timeout", sentFirst: true });
  });

  it("supports read-only sync mode: opens Chat history, skips blank ticket, reads preferred existing thread without sending", async () => {
    const shadowChildren = [];
    const historyBtn = createFakeElement("button", {
      text: "Chat history",
      onClick: () => {
        shadowChildren.length = 0;
        const todayHeader = createFakeElement("h4", { text: "Today" });
        const blankItem = createFakeElement("button", {
          text: "500VU00001LslVDYAZ",
          onClick: () => {
            shadowChildren.length = 0;
            shadowChildren.push(createFakeElement("div", { text: "500VU00001LslVDYAZ" }), historyBtn, composer, sendBtn);
          },
        });
        const weekHeader = createFakeElement("h4", { text: "Last 7 days" });
        const realItem = createFakeElement("button", {
          text: "I use Codex on desktop 500VU00001Le6baYAB",
          onClick: () => {
            shadowChildren.length = 0;
            shadowChildren.push(
              createFakeElement("div", { text: "500VU00001Le6baYAB" }),
              createFakeElement("div", { text: "We received your appeal and escalated it.", attrs: { "data-message-role": "assistant" } }),
              historyBtn,
              composer,
              sendBtn
            );
          },
        });
        shadowChildren.push(createFakeElement("div", { children: [todayHeader, blankItem] }), createFakeElement("div", { children: [weekHeader, realItem] }));
      },
    });
    const composer = createFakeElement("textarea");
    const sendBtn = createFakeElement("button", { text: "Send" });
    shadowChildren.push(historyBtn, composer, sendBtn);
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren })] });

    const res = await performAppealDomAction({
      type: "sync",
      preferredThreadIds: ["500VU00001Le6baYAB"],
      expandTimeoutMs: 0,
      historyWaitMs: 300,
      threadOpenTimeoutMs: 300,
      syncThreadWaitMs: 250,
      minBlankSettleMs: 0,
    });
    expect(res.ok).toBe(true);
    expect(res.stage).toBe("synced_dom");
    expect(res.openedThreads[0]).toMatchObject({ threadId: "500VU00001Le6baYAB", isBlank: false });
    expect(sendBtn.click).not.toHaveBeenCalled();
    expect(composer.value).toBe("");
  });

  it("recognizes Older / 更早 history group headers and skips them cleanly when empty or enters them when open", async () => {
    const shadowChildren = [];
    const composer = createFakeElement("textarea", { attrs: { placeholder: "+ Ask a support question..." } });
    const sendBtn = createFakeElement("button", {
      text: "Send",
      onClick: () => shadowChildren.push(createFakeElement("div", { text: composer.value, attrs: { "data-message-role": "user" } })),
    });
    const historyBtn = createFakeElement("button", {
      text: "Chat history",
      onClick: () => {
        shadowChildren.length = 0;
        const olderHeader = createFakeElement("h4", { text: "Older" });
        const olderItem = createFakeElement("button", {
          text: "I noticed a drop in coding reasoning quality...",
          onClick: () => {
            shadowChildren.length = 0;
            shadowChildren.push(
              createFakeElement("div", { text: "Please review this older ticket.", attrs: { "data-message-role": "assistant" } }),
              historyBtn,
              composer,
              sendBtn
            );
          },
        });
        shadowChildren.push(createFakeElement("div", { children: [olderHeader, olderItem] }));
      },
    });
    shadowChildren.push(historyBtn, composer, sendBtn);
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren })] });

    const res = await performAppealDomAction({
      type: "auto",
      draft: "Should not open new",
      followup: "Following up on Older thread",
      expandTimeoutMs: 0,
      loadTimeoutMs: 200,
      historyWaitMs: 300,
      threadOpenTimeoutMs: 300,
      threadContentWaitMs: 400,
      minBlankSettleMs: 0,
      verifySendTimeoutMs: 300,
      escalateWaitMs: 0,
      sendWaitMs: 0,
    });
    expect(res).toMatchObject({ ok: true, stage: "followed_up", enteredVia: "existing_thread", verified: true });
  });

  it("stops with thread_loading_timeout instead of creating a duplicate new thread when an open thread is still loading", async () => {
    const shadowChildren = [];
    const composer = createFakeElement("textarea");
    const sendBtn = createFakeElement("button", { text: "Send" });
    const newBtn = createFakeElement("button", { text: "New conversation" });
    const historyBtn = createFakeElement("button", {
      text: "Chat history",
      onClick: () => {
        shadowChildren.length = 0;
        const header = createFakeElement("h4", { text: "Last 7 days" });
        const item = createFakeElement("button", {
          text: "Existing appeal 500VU00001Le6baYAB",
          onClick: () => {
            shadowChildren.length = 0;
            shadowChildren.push(
              createFakeElement("div", { text: "Loading...", attrs: { role: "progressbar" } }),
              composer,
              sendBtn
            );
          },
        });
        shadowChildren.push(newBtn, createFakeElement("div", { children: [header, item] }));
      },
    });
    shadowChildren.push(historyBtn, composer, sendBtn);
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren })] });

    const res = await performAppealDomAction({
      type: "auto",
      draft: "Must never create duplicate",
      followup: "Follow-up",
      expandTimeoutMs: 0,
      loadTimeoutMs: 200,
      historyWaitMs: 300,
      threadOpenTimeoutMs: 300,
      threadContentWaitMs: 350,
      minBlankSettleMs: 0,
      sendWaitMs: 0,
    });
    expect(res).toMatchObject({ ok: false, code: "not_ready", stage: "thread_loading_timeout" });
    expect(newBtn.click).not.toHaveBeenCalled();
    expect(sendBtn.click).not.toHaveBeenCalled();
  });

  it("returns to composer when a brand-new account opens an empty Chat history panel with no New conversation button", async () => {
    const shadowChildren = [];
    const composer = createFakeElement("textarea", { attrs: { placeholder: "+ Ask a support question..." } });
    const sendBtn = createFakeElement("button", {
      text: "Send",
      onClick: () => {
        shadowChildren.push(createFakeElement("div", { text: composer.value, attrs: { "data-message-role": "user" } }));
        setTimeout(() => {
          shadowChildren.push(createFakeElement("div", { text: "Thanks for reaching out, we can help.", attrs: { "data-message-role": "assistant" } }));
        }, 40);
      },
    });
    const backBtn = createFakeElement("button", {
      text: "Back",
      onClick: () => {
        shadowChildren.length = 0;
        shadowChildren.push(composer, sendBtn);
      },
    });
    const historyBtn = createFakeElement("button", {
      text: "Chat history",
      onClick: () => {
        shadowChildren.length = 0;
        shadowChildren.push(backBtn, createFakeElement("div", { text: "No conversations yet" }));
      },
    });
    shadowChildren.push(historyBtn, composer, sendBtn);
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren })] });

    const res = await performAppealDomAction({
      type: "auto",
      draft: "First appeal message",
      followup: "Follow-up message",
      expandTimeoutMs: 0,
      loadTimeoutMs: 200,
      historyWaitMs: 250,
      threadOpenTimeoutMs: 300,
      verifySendTimeoutMs: 300,
      replyTimeoutMs: 1000,
      pollIntervalMs: 50,
      minReplyStablePolls: 2,
      escalateWaitMs: 0,
      sendWaitMs: 0,
    });
    expect(backBtn.click).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ ok: true, stage: "followed_up", enteredVia: "new_thread", verified: true });
  });

  it("strips curly-quote and whitespace-folded draft echo so user bubble is not misclassified as AI reply", async () => {
    const shadowChildren = [];
    const composer = createFakeElement("textarea");
    const straightDraft = `I've been using GPT for a long time, and noticed a "back to normal effort/model" drop.`;
    const curlyEcho = `I’ve been using GPT   for a long time,\nand noticed a “back to normal effort/model” drop.`;
    const sendBtn = createFakeElement("button", {
      text: "Send",
      onClick: () => {
        // Render echo WITHOUT data-message-role to exercise the text-diff fallback path.
        shadowChildren.push(createFakeElement("div", { text: curlyEcho }));
      },
    });
    shadowChildren.push(composer, sendBtn);
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren })] });

    const res = await performAppealDomAction({
      type: "auto",
      draft: straightDraft,
      followup: "Follow-up",
      expandTimeoutMs: 0,
      loadTimeoutMs: 100,
      verifySendTimeoutMs: 300,
      replyTimeoutMs: 350,
      pollIntervalMs: 50,
      minReplyStablePolls: 2,
      sendWaitMs: 0,
    });
    expect(res).toMatchObject({ ok: false, code: "timeout", stage: "reply_timeout", sentFirst: true });
  });

  it("rescues auto send_unverified on existing_thread when real capture receipt arrives and ignores avatar/loading roles", async () => {
    let userSeq = 0;
    const send = vi.fn(async method => {
      if (method === "Target.getTargets") return { targetInfos: [{ targetId: "if-1", type: "iframe", url: "https://cdn.platform.openai.com/chatkit" }] };
      if (method === "Target.attachToTarget") return { sessionId: "sess-1" };
      if (method === "Target.detachFromTarget") return {};
      return {};
    });
    const evaluate = vi.fn(async (_expr, target) => {
      if (target === "main-1") {
        return {
          ok: true, chatFound: true, chatVisible: true, hasShadowRoot: true,
          hasIframe: true, iframeSrc: "https://cdn.platform.openai.com/chatkit", iframeSameOrigin: false,
          hasSendUserMessage: false, url: "https://help.openai.com/zh-hans-cn",
        };
      }
      setTimeout(() => { userSeq++; }, 30);
      return { ok: false, code: "not_verified", stage: "send_unverified", enteredVia: "existing_thread", sentAttempted: true, threadId: "500VU00001Le6baYAB" };
    });
    const rescued = await runAppealDomAction(
      { type: "auto", draft: "Draft", followup: "Follow", frameDiscoverMs: 0, sendReceiptWaitMs: 400 },
      { send, evaluate, mainSessionId: "main-1", getUserMessageSeq: () => userSeq }
    );
    expect(rescued).toMatchObject({ ok: true, stage: "followed_up", verified: true, verifiedBy: "capture" });

    // Avatar / loading testIds must NOT count as user/assistant message bubbles.
    const avatarOnly = createFakeElement("div", { text: "Me", attrs: { "data-testid": "user-avatar" } });
    const loadingOnly = createFakeElement("div", { text: "Thinking...", attrs: { "data-testid": "assistant-loading" } });
    const composer = createFakeElement("textarea");
    const sendBtn = createFakeElement("button", { text: "Send", onClick: () => { composer.value = ""; } });
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren: [avatarOnly, loadingOnly, composer, sendBtn] })] });
    const fakeSend = await performAppealDomAction({
      type: "fill_send", text: "Hello", expandTimeoutMs: 0, loadTimeoutMs: 100, verifySendTimeoutMs: 250, sendWaitMs: 0,
    });
    expect(fakeSend).toMatchObject({ ok: false, stage: "send_unverified" });
  });

  it("sync visits all discovered preferredThreadIds instead of stopping at the first, and handles duplicate truncated titles", async () => {
    const visited = [];
    const shadowChildren = [];
    const composer = createFakeElement("textarea");
    const sendBtn = createFakeElement("button", { text: "Send" });
    const historyBtn = createFakeElement("button", {
      text: "Chat history",
      onClick: () => {
        shadowChildren.length = 0;
        const header = createFakeElement("h4", { text: "Older" });
        const t1 = createFakeElement("button", {
          text: "First ticket 500VU00001Le6baYAB",
          onClick: () => {
            visited.push("t1");
            shadowChildren.length = 0;
            shadowChildren.push(createFakeElement("div", { text: "Msg 1", attrs: { "data-message-role": "assistant" } }), historyBtn, composer, sendBtn);
          },
        });
        const t2 = createFakeElement("button", {
          text: "Second ticket 500VU00001LdjaEYAR",
          onClick: () => {
            visited.push("t2");
            shadowChildren.length = 0;
            shadowChildren.push(createFakeElement("div", { text: "Msg 2", attrs: { "data-message-role": "assistant" } }), historyBtn, composer, sendBtn);
          },
        });
        shadowChildren.push(createFakeElement("div", { children: [header, t1, t2] }));
      },
    });
    shadowChildren.push(historyBtn, composer, sendBtn);
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren })] });

    const syncRes = await performAppealDomAction({
      type: "sync",
      preferredThreadIds: ["500VU00001Le6baYAB", "500VU00001LdjaEYAR"],
      expandTimeoutMs: 0,
      historyWaitMs: 300,
      threadOpenTimeoutMs: 300,
      syncThreadWaitMs: 300,
      minBlankSettleMs: 0,
    });
    expect(syncRes.ok).toBe(true);
    expect(visited).toEqual(["t1", "t2"]);

    // Duplicate truncated titles without threadId must BOTH be visited by sync.
    const dupVisited = [];
    const dupKids = [];
    const dupHist = createFakeElement("button", {
      text: "Chat history",
      onClick: () => {
        dupKids.length = 0;
        const header = createFakeElement("h4", { text: "Older" });
        const a = createFakeElement("button", {
          text: "I use Codex on desktop...",
          onClick: () => {
            dupVisited.push("a");
            dupKids.length = 0;
            dupKids.push(createFakeElement("div", { text: "Reply A", attrs: { "data-message-role": "assistant" } }), dupHist, composer, sendBtn);
          },
        });
        const b = createFakeElement("button", {
          text: "I use Codex on desktop...",
          onClick: () => {
            dupVisited.push("b");
            dupKids.length = 0;
            dupKids.push(createFakeElement("div", { text: "Reply B", attrs: { "data-message-role": "assistant" } }), dupHist, composer, sendBtn);
          },
        });
        dupKids.push(createFakeElement("div", { children: [header, a, b] }));
      },
    });
    dupKids.push(dupHist, composer, sendBtn);
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren: dupKids })] });
    const dupSync = await performAppealDomAction({
      type: "sync",
      expandTimeoutMs: 0,
      historyWaitMs: 300,
      threadOpenTimeoutMs: 300,
      syncThreadWaitMs: 300,
      minBlankSettleMs: 0,
    });
    expect(dupSync.ok).toBe(true);
    expect(dupVisited).toEqual(["a", "b"]);
  });

  it("ignores words like thinking/typing inside real assistant reply text", async () => {
    const shadowChildren = [];
    const composer = createFakeElement("textarea");
    const assistant = createFakeElement("div", { text: "", attrs: { "data-message-role": "assistant" } });
    let sends = 0;
    const sendBtn = createFakeElement("button", {
      text: "Send",
      onClick: () => {
        sends++;
        shadowChildren.push(createFakeElement("div", { text: composer.value, attrs: { "data-message-role": "user" } }));
        if (sends === 1) {
          setTimeout(() => {
            assistant.innerText = "I am thinking about your coding workflow and typing up a detailed response now.";
          }, 40);
        }
      },
    });
    shadowChildren.push(composer, sendBtn, assistant);
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren })] });

    const res = await performAppealDomAction({
      type: "auto",
      draft: "Draft message",
      followup: "Follow-up after reply containing thinking",
      expandTimeoutMs: 0,
      loadTimeoutMs: 100,
      verifySendTimeoutMs: 300,
      replyTimeoutMs: 800,
      pollIntervalMs: 50,
      minReplyStablePolls: 2,
      escalateWaitMs: 0,
      sendWaitMs: 0,
    });
    expect(res).toMatchObject({ ok: true, stage: "followed_up", verified: true });
    expect(sends).toBe(2);
  });

  it("clicks unlabeled top-right clock SVG icon next to close [x] on Chinese Help Center home and syncs Last 7 days ticket", async () => {
    const shadowChildren = [];
    const composer = createFakeElement("textarea", { attrs: { placeholder: "+ 询问支持问题..." } });
    const sendBtn = createFakeElement("button", { text: "发送" });
    const clockSvg = createFakeElement("svg", {
      children: [createFakeElement("circle"), createFakeElement("polyline")],
    });
    const closeBtn = createFakeElement("button", {
      text: "×",
      attrs: { "aria-label": "关闭" },
      rect: { left: 360, top: 12, right: 392, bottom: 44, width: 32, height: 32 },
    });
    const clockBtn = createFakeElement("button", {
      text: "",
      children: [clockSvg],
      rect: { left: 320, top: 12, right: 352, bottom: 44, width: 32, height: 32 },
      onClick: () => {
        shadowChildren.length = 0;
        const backBtn = createFakeElement("button", { text: "←" });
        const histHdr = createFakeElement("div", { text: "Chat history" });
        const weekHeader = createFakeElement("h4", { text: "Last 7 days" });
        const realItem = createFakeElement("div", {
          text: "I use Codex on desktop for daily coding, an... 500VU00001Le6baYAB",
          attrs: { tabindex: "0" },
          onClick: () => {
            shadowChildren.length = 0;
            shadowChildren.push(
              createFakeElement("div", { text: "We received your appeal and escalated it.", attrs: { "data-message-role": "assistant" } }),
              composer,
              sendBtn
            );
          },
        });
        shadowChildren.push(backBtn, histHdr, clockBtn, closeBtn, createFakeElement("div", { children: [weekHeader, realItem] }));
      },
    });
    const headerTitle = createFakeElement("div", { text: "获取 OpenAI 支持帮助" });
    shadowChildren.push(headerTitle, clockBtn, closeBtn, composer, sendBtn);
    installPage({ bodyText: "简体中文", bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren })] });

    const res = await performAppealDomAction({
      type: "sync",
      preferredThreadIds: ["500VU00001Le6baYAB"],
      expandTimeoutMs: 0,
      historyWaitMs: 300,
      threadOpenTimeoutMs: 300,
      syncThreadWaitMs: 300,
      minBlankSettleMs: 0,
    });
    expect(clockBtn.click).toHaveBeenCalledTimes(1);
    expect(closeBtn.click).not.toHaveBeenCalled();
    expect(res).toMatchObject({ ok: true, stage: "synced_dom" });
    expect(res.openedThreads[0]).toMatchObject({ threadId: "500VU00001Le6baYAB", isBlank: false });
    expect(sendBtn.click).not.toHaveBeenCalled();
  });

  it("reports explicit history_button_not_found and history_list_no_candidates diagnostics on sync", async () => {
    const composer = createFakeElement("textarea", { attrs: { placeholder: "+ 询问支持问题..." } });
    const title = createFakeElement("div", { text: "获取 OpenAI 支持帮助" });
    const closeBtn = createFakeElement("button", { text: "×", attrs: { "aria-label": "关闭" } });
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren: [title, closeBtn, composer] })] });
    const noBtn = await performAppealDomAction({ type: "sync", expandTimeoutMs: 0, historyWaitMs: 100 });
    expect(noBtn).toMatchObject({ ok: false, code: "not_ready", stage: "history_button_not_found" });
    expect(noBtn.diagnostics.buttons.length).toBeGreaterThan(0);

    const shadowChildren = [];
    const clockBtn = createFakeElement("button", {
      text: "",
      attrs: { "aria-label": "对话历史" },
      onClick: () => {
        shadowChildren.length = 0;
        shadowChildren.push(
          createFakeElement("div", { text: "Chat history" }),
          createFakeElement("h4", { text: "Today" }),
          createFakeElement("h4", { text: "Last 7 days" }),
          createFakeElement("span", { text: "Unrecognized non-clickable row" })
        );
      },
    });
    shadowChildren.push(title, clockBtn, closeBtn, composer);
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren })] });
    const noCand = await performAppealDomAction({ type: "sync", expandTimeoutMs: 0, historyWaitMs: 150 });
    expect(noCand).toMatchObject({ ok: false, code: "not_ready", stage: "history_list_no_candidates" });
    expect(noCand.diagnostics.groupHeaders).toEqual(["Today", "Last 7 days"]);
  });

  it("keeps inspectAppealPage and performAppealDomAction self-contained for browser evaluation", () => {
    expect(() => new Function(`return (${inspectAppealPage.toString()})`)()).not.toThrow();
    expect(() => new Function(`return (${performAppealDomAction.toString()})`)()).not.toThrow();
    expect(() => new Function(`return (${applyHelpIdentity.toString()})`)()).not.toThrow();
  });

  it("sync waits for delayed OOPIF hydration instead of failing immediately with history_button_not_found", async () => {
    const kids = [];
    const clockSvg = createFakeElement("svg", {
      children: [createFakeElement("circle"), createFakeElement("polyline")],
    });
    const closeBtn = createFakeElement("button", {
      text: "×",
      attrs: { "aria-label": "关闭" },
      rect: { left: 360, top: 12, right: 392, bottom: 44, width: 32, height: 32 },
    });
    const clockBtn = createFakeElement("button", {
      text: "",
      children: [clockSvg],
      rect: { left: 320, top: 12, right: 352, bottom: 44, width: 32, height: 32 },
      onClick: () => {
        kids.length = 0;
        const weekHeader = createFakeElement("h4", { text: "Last 7 days" });
        const row = createFakeElement("div", {
          text: "Delayed ticket 500VU00001Le6baYAB",
          attrs: { tabindex: "0" },
          onClick: () => {
            kids.length = 0;
            kids.push(createFakeElement("div", { text: "Support reply ready", attrs: { "data-message-role": "assistant" } }));
          },
        });
        kids.push(createFakeElement("div", { text: "Chat history" }), createFakeElement("div", { children: [weekHeader, row] }));
      },
    });
    installPage({ bodyText: "", bodyChildren: kids });
    setTimeout(() => {
      kids.push(clockBtn, closeBtn);
    }, 300);

    const res = await performAppealDomAction({
      type: "sync",
      inFrame: true,
      loadTimeoutMs: 1500,
      historyWaitMs: 300,
      threadOpenTimeoutMs: 300,
      syncThreadWaitMs: 250,
      minBlankSettleMs: 0,
    });
    expect(res.ok).toBe(true);
    expect(res.stage).toBe("synced_dom");
    expect(clockBtn.click).toHaveBeenCalledTimes(1);
    expect(res.openedThreads[0]).toMatchObject({ threadId: "500VU00001Le6baYAB", isBlank: false });
  });

  it("discovers closed shadow roots and hidden iframes via CDP DOM.getDocument(pierce: true) without leaking query secrets", async () => {
    const send = vi.fn(async (method, params) => {
      if (method === "DOM.enable") return {};
      if (method === "DOM.getDocument") {
        expect(params).toEqual({ depth: -1, pierce: true });
        return {
          root: {
            nodeName: "#document",
            children: [{
              nodeName: "OPENAI-CHATKIT",
              backendNodeId: 10,
              shadowRoots: [{
                shadowRootType: "closed",
                backendNodeId: 20,
                children: [{
                  nodeName: "IFRAME",
                  attributes: ["src", "https://cdn.platform.openai.com/chatkit/frame?token=supersecret"],
                }],
              }],
            }],
          },
        };
      }
      if (method === "Target.getTargets") {
        return {
          targetInfos: [
            { targetId: "cf-1", type: "iframe", url: "https://challenges.cloudflare.com/turnstile" },
            { targetId: "ck-1", type: "iframe", url: "https://cdn.platform.openai.com/chatkit/frame?token=supersecret" },
          ],
        };
      }
      if (method === "Target.attachToTarget") return { sessionId: "sess-ck-1" };
      if (method === "Target.detachFromTarget") return {};
      return {};
    });
    const evaluate = vi.fn(async (_expr, target) => {
      if (target === "main-1") {
        return {
          ok: true, chatFound: true, chatVisible: true, hasShadowRoot: false,
          hasIframe: false, iframeSrc: "", iframeSameOrigin: false,
          url: "https://help.openai.com/zh-hans-cn",
        };
      }
      if (target === "sess-ck-1") {
        return { ok: true, stage: "synced_dom", openedThreads: [{ threadId: "500VU00001Le6baYAB", isBlank: false }] };
      }
      throw new Error(`unexpected target ${target}`);
    });

    const res = await runAppealDomAction(
      { type: "sync", syncCaptureWaitMs: 0, frameDiscoverMs: 0 },
      { send, evaluate, mainSessionId: "main-1" }
    );
    expect(res).toMatchObject({ ok: true, execTarget: "oopif" });
    expect(res.diagnostics.closedShadowRoots).toBe(1);
    expect(res.diagnostics.enumeratedFrames.some(f => f.url === "https://cdn.platform.openai.com/chatkit/frame")).toBe(true);
    expect(JSON.stringify(res)).not.toContain("supersecret");
    expect(send).toHaveBeenCalledWith("Target.attachToTarget", { targetId: "ck-1", flatten: true }, null, 10_000);
  });

  it("pierces a closed shadow root directly via DOM.resolveNode + Runtime.callFunctionOn and surfaces frameErrors safely", async () => {
    const send = vi.fn(async (method) => {
      if (method === "DOM.enable") return {};
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeName: "#document",
            children: [{
              nodeName: "OPENAI-CHATKIT",
              backendNodeId: 10,
              shadowRoots: [{ shadowRootType: "closed", backendNodeId: 42, children: [] }],
            }],
          },
        };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-closed-42" } };
      if (method === "Runtime.callFunctionOn") {
        return { result: { value: { ok: true, stage: "synced_dom", openedThreads: [{ threadId: "500VU00001Le6baYAB", isBlank: false }] } } };
      }
      return {};
    });
    const evaluate = vi.fn(async (expr) => {
      if (expr.includes("inspectAppealPage")) {
        return {
          ok: true, chatFound: true, chatVisible: true, hasShadowRoot: false,
          hasIframe: false, iframeSrc: "", iframeSameOrigin: false, url: "https://help.openai.com/zh-hans-cn",
        };
      }
      return { ok: false, code: "not_ready", stage: "history_button_not_found", diagnostics: { view: "unknown", buttons: [] } };
    });

    const res = await runAppealDomAction(
      { type: "sync", syncCaptureWaitMs: 0 },
      { send, evaluate, mainSessionId: "main-1" }
    );
    expect(res).toMatchObject({ ok: true, execTarget: "main_page_closed_shadow" });
    expect(send).toHaveBeenCalledWith("DOM.resolveNode", { backendNodeId: 42 }, "main-1", expect.any(Number));
    expect(send).toHaveBeenCalledWith("Runtime.callFunctionOn", expect.objectContaining({ objectId: "obj-closed-42" }), "main-1", expect.any(Number));
    expect(send).toHaveBeenCalledWith("Runtime.releaseObject", { objectId: "obj-closed-42" }, "main-1", 5_000);
  });

  it("fill_send ignores feedback/+ buttons, waits for enabled form submit ↑ button, updates React _valueTracker, and logs clickedButton on send_unverified", async () => {
    const trackerSet = vi.fn();
    const composer = createFakeElement("textarea", {
      attrs: { placeholder: "+ 询问支持问题..." },
      rect: { left: 10, top: 400, right: 330, bottom: 440, width: 320, height: 40 },
    });
    composer._valueTracker = { setValue: trackerSet };
    const feedbackBtn = createFakeElement("button", {
      text: "Submit feedback",
      attrs: { "aria-label": "Submit feedback" },
      rect: { left: 50, top: 100, right: 150, bottom: 130, width: 100, height: 30 },
    });
    const plusBtn = createFakeElement("button", {
      text: "+",
      attrs: { type: "button" },
      rect: { left: 10, top: 445, right: 42, bottom: 477, width: 32, height: 32 },
    });
    const arrowBtn = createFakeElement("button", {
      text: "",
      disabled: true,
      attrs: { type: "submit" },
      rect: { left: 340, top: 445, right: 372, bottom: 477, width: 32, height: 32 },
      children: [createFakeElement("svg", { children: [createFakeElement("path")] })],
    });
    const form = createFakeElement("form", { children: [plusBtn, composer, arrowBtn] });
    const shadowChildren = [feedbackBtn, form];
    composer.dispatchEvent = vi.fn(event => {
      composer._events.push(event);
      if (event.type === "input" && event.composed === true) {
        setTimeout(() => { arrowBtn.disabled = false; }, 40);
      }
      return true;
    });
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren })] });

    const res = await performAppealDomAction({
      type: "fill_send",
      text: "Please check my account",
      expandTimeoutMs: 0,
      sendWaitMs: 400,
      verifySendTimeoutMs: 150,
    });
    expect(feedbackBtn.click).not.toHaveBeenCalled();
    expect(plusBtn.click).not.toHaveBeenCalled();
    expect(arrowBtn.click).toHaveBeenCalledTimes(1);
    expect(trackerSet).toHaveBeenCalledWith("");
    expect(composer._events.some(e => e.type === "input" && e.composed === true)).toBe(true);
    expect(res).toMatchObject({ ok: false, stage: "send_unverified", method: "button", composerStillHasText: true });
    expect(res.clickedButton).toMatchObject({ method: "form_submit", type: "submit", inForm: true });
    expect(res.reason).toContain("clicked=form_submit:submit");
  });

  it("runAppealDomAction uses trusted CDP Input.dispatchMouseEvent when useCdpClick is enabled for fill_send", async () => {
    const send = vi.fn(async (method) => {
      if (method === "Target.getTargets") return { targetInfos: [{ targetId: "if-1", type: "iframe", url: "https://cdn.platform.openai.com/chatkit/frame" }] };
      if (method === "Target.attachToTarget") return { sessionId: "sess-if-1" };
      if (method === "Target.detachFromTarget") return {};
      return {};
    });
    const evaluate = vi.fn(async (expr, target) => {
      if (target === "main-1") {
        return {
          ok: true, chatFound: true, chatVisible: true, hasShadowRoot: false,
          hasIframe: true, iframeSrc: "https://cdn.platform.openai.com/chatkit/frame", iframeOrigin: "https://cdn.platform.openai.com", iframeSameOrigin: false,
          url: "https://help.openai.com/zh-hans-cn",
        };
      }
      if (target === "sess-if-1" && expr.includes('"cdpPrepareOnly":true')) {
        return {
          ok: true, stage: "ready_to_click", method: "button",
          clickedButton: { method: "form_submit", type: "submit" },
          clickPoint: { x: 356, y: 461 },
          beforeUserCount: 0, beforeUserText: "", beforeAssistantCount: 0, beforeNonComposerSnippet: false,
        };
      }
      if (target === "sess-if-1" && expr.includes('"type":"verify_send"')) {
        return { ok: true, stage: "sent", method: "cdp_button", verified: true, verifiedBy: "user_bubble_count" };
      }
      throw new Error(`unexpected eval: ${target}`);
    });

    const res = await runAppealDomAction(
      { type: "fill_send", text: "Hello CDP", frameDiscoverMs: 0 },
      { send, evaluate, mainSessionId: "main-1", useCdpClick: true }
    );
    expect(res).toMatchObject({ ok: true, stage: "sent", method: "cdp_button", verified: true, execTarget: "oopif" });
    expect(send).toHaveBeenCalledWith("Input.dispatchMouseEvent", { type: "mousePressed", x: 356, y: 461, button: "left", clickCount: 1 }, "sess-if-1", 5_000);
    expect(send).toHaveBeenCalledWith("Input.dispatchMouseEvent", { type: "mouseReleased", x: 356, y: 461, button: "left", clickCount: 1 }, "sess-if-1", 5_000);
  });

  it("P0-1: same_process_frame resolves shadow-wrapped iframe offset via CDP DOM.getFrameOwner and falls back safely instead of clicking (0,0)", async () => {
    const sendOk = vi.fn(async (method) => {
      if (method === "Target.getTargets") return { targetInfos: [] };
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "main-f", url: "https://help.openai.com/zh-hans-cn" },
            childFrames: [{ frame: { id: "sub-f", parentId: "main-f", url: "https://cdn.platform.openai.com/chatkit" } }],
          },
        };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "DOM.enable") return {};
      if (method === "DOM.getFrameOwner") return { backendNodeId: 88 };
      if (method === "DOM.getBoxModel") return { model: { content: [800, 300, 1200, 300, 1200, 800, 800, 800] } };
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: {
              ok: true, stage: "ready_to_click", method: "button",
              clickPoint: { x: 100, y: 200 },
              beforeUserCount: 0, beforeUserText: "", beforeAssistantCount: 0, beforeNonComposerSnippet: false,
            },
          },
        };
      }
      return {};
    });
    const evaluateOk = vi.fn(async (expr) => expr.includes("inspectAppealPage")
      ? { ok: true, chatFound: true, chatVisible: true, hasIframe: true, iframeSrc: "https://cdn.platform.openai.com/chatkit", iframeOrigin: "https://cdn.platform.openai.com", iframeSameOrigin: false, url: "https://help.openai.com/zh-hans-cn" }
      : null);

    // Override second Runtime.evaluate to return sent on verify_send.
    let evalCall = 0;
    sendOk.mockImplementation(async (method) => {
      if (method === "Target.getTargets") return { targetInfos: [] };
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "main-f", url: "https://help.openai.com/zh-hans-cn" },
            childFrames: [{ frame: { id: "sub-f", parentId: "main-f", url: "https://cdn.platform.openai.com/chatkit" } }],
          },
        };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "DOM.enable") return {};
      if (method === "DOM.getFrameOwner") return { backendNodeId: 88 };
      if (method === "DOM.getBoxModel") return { model: { content: [800, 300, 1200, 300, 1200, 800, 800, 800] } };
      if (method === "Runtime.evaluate") {
        evalCall++;
        if (evalCall === 1) {
          return {
            result: {
              value: {
                ok: true, stage: "ready_to_click", method: "button",
                clickPoint: { x: 100, y: 200 },
                beforeUserCount: 0, beforeUserText: "", beforeAssistantCount: 0, beforeNonComposerSnippet: false,
              },
            },
          };
        }
        return { result: { value: { ok: true, stage: "sent", method: "cdp_button", verified: true, verifiedBy: "user_bubble_count" } } };
      }
      return {};
    });

    const resOk = await runAppealDomAction(
      { type: "fill_send", text: "Hello subframe", frameDiscoverMs: 0 },
      { send: sendOk, evaluate: evaluateOk, mainSessionId: "main-1", useCdpClick: true }
    );
    expect(resOk).toMatchObject({ ok: true, stage: "sent", method: "cdp_button", execTarget: "same_process_frame" });
    expect(sendOk).toHaveBeenCalledWith("Input.dispatchMouseEvent", { type: "mousePressed", x: 900, y: 500, button: "left", clickCount: 1 }, "main-1", 5_000);

    // When frame offset cannot be resolved, must NOT click (0,0) — must fall back to click_prepared_send!
    let evalFail = 0;
    const sendFallback = vi.fn(async (method) => {
      if (method === "Target.getTargets") return { targetInfos: [] };
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "main-f", url: "https://help.openai.com/zh-hans-cn" },
            childFrames: [{ frame: { id: "sub-f", parentId: "main-f", url: "https://cdn.platform.openai.com/chatkit" } }],
          },
        };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 9 };
      if (method === "DOM.enable") return {};
      if (method === "DOM.getFrameOwner") throw new Error("Authorization: Bearer topsecret123");
      if (method === "Runtime.evaluate") {
        evalFail++;
        if (evalFail === 1) {
          return {
            result: {
              value: {
                ok: true, stage: "ready_to_click", method: "button",
                clickPoint: { x: 20, y: 30 },
                beforeUserCount: 0, beforeUserText: "", beforeAssistantCount: 0, beforeNonComposerSnippet: false,
              },
            },
          };
        }
        return { result: { value: { ok: true, stage: "sent", method: "button", verified: true, verifiedBy: "user_bubble_count" } } };
      }
      return {};
    });
    const evalFallback = vi.fn(async (expr) => expr.includes("inspectAppealPage")
      ? { ok: true, chatFound: true, chatVisible: true, hasIframe: true, iframeSrc: "https://cdn.platform.openai.com/chatkit", iframeOrigin: "https://cdn.platform.openai.com", iframeSameOrigin: false, url: "https://help.openai.com/zh-hans-cn" }
      : null);

    const resFb = await runAppealDomAction(
      { type: "fill_send", text: "Safe fallback", frameDiscoverMs: 0 },
      { send: sendFallback, evaluate: evalFallback, mainSessionId: "main-1", useCdpClick: true }
    );
    expect(resFb).toMatchObject({ ok: true, stage: "sent", method: "button", execTarget: "same_process_frame" });
    expect(resFb.diagnostics.cdpClickSkipped).toBe("offset_unknown");
    expect(sendFallback.mock.calls.some(([m]) => m === "Input.dispatchMouseEvent")).toBe(false);
    expect(JSON.stringify(resFb)).not.toContain("topsecret123");
  });

  it("P0-2: main_page accumulates same-origin iframe frameElement offsets for cdpPrepareOnly clickPoint", async () => {
    const composer = createFakeElement("textarea", {
      rect: { left: 10, top: 100, right: 210, bottom: 140, width: 200, height: 40 },
    });
    const sendBtn = createFakeElement("button", {
      text: "Send",
      attrs: { type: "submit" },
      rect: { left: 220, top: 100, right: 252, bottom: 132, width: 32, height: 32 },
    });
    const form = createFakeElement("form", { children: [composer, sendBtn] });
    const iframeBody = createFakeElement("body", { children: [form] });
    const iframeEl = createFakeElement("iframe", {
      attrs: { src: "https://help.openai.com/chatkit" },
      rect: { left: 700, top: 250, right: 1120, bottom: 750, width: 420, height: 500 },
    });
    iframeEl.clientLeft = 2;
    iframeEl.clientTop = 3;
    const iframeWin = { frameElement: iframeEl, getComputedStyle: node => node._style || { display: "block", visibility: "visible", opacity: "1", paddingLeft: "4px", paddingTop: "5px" } };
    const iframeDoc = { body: iframeBody, defaultView: iframeWin, querySelectorAll: s => iframeBody.querySelectorAll(s) };
    iframeEl.contentDocument = iframeDoc;
    composer.ownerDocument = iframeDoc;
    sendBtn.ownerDocument = iframeDoc;

    const chat = createFakeElement("openai-chatkit", { shadowChildren: [iframeEl] });
    installPage({ bodyChildren: [chat] });
    iframeEl.ownerDocument = globalThis.document;
    globalThis.document.defaultView = globalThis.window;

    const prep = await performAppealDomAction({
      type: "fill_send",
      text: "Offset test",
      expandTimeoutMs: 0,
      sendWaitMs: 0,
      cdpPrepareOnly: true,
    });
    expect(prep).toMatchObject({ ok: true, stage: "ready_to_click", inSameOriginIframe: true });
    // x = 700 + 2(clientLeft) + 220(btn.left) + 16(half w) = 938 (parent style has no paddingLeft here)
    // y = 250 + 3(clientTop) + 100(btn.top) + 16(half h) = 369
    expect(prep.clickPoint).toEqual({ x: 938, y: 369 });
  });

  it("P1-1, P1-2, P1-3: releases closed shadow objectId, skips challenge iframe contentDocument, filters by frameId, and sanitizes widget_missing/widget_collapsed", async () => {
    // P1-1 & P1-2: closed shadow inside challenge iframe must NOT be walked or invoked,
    // and main-page closed shadow objectId MUST be released via Runtime.releaseObject.
    const send = vi.fn(async (method) => {
      if (method === "DOM.enable") return {};
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeName: "#document",
            children: [
              {
                nodeName: "IFRAME",
                frameId: "cf-frame",
                attributes: ["src", "https://challenges.cloudflare.com/turnstile?k=cfsecret"],
                contentDocument: {
                  nodeName: "#document",
                  children: [{
                    nodeName: "DIV",
                    shadowRoots: [{ shadowRootType: "closed", backendNodeId: 999, children: [] }],
                  }],
                },
              },
              {
                nodeName: "OPENAI-CHATKIT",
                backendNodeId: 10,
                shadowRoots: [{ shadowRootType: "closed", backendNodeId: 55, children: [] }],
              },
            ],
          },
        };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-55" } };
      if (method === "Runtime.callFunctionOn") {
        return { result: { value: { ok: false, stage: "history_button_not_found" } } };
      }
      if (method === "Runtime.releaseObject") return {};
      return {};
    });
    const evaluate = vi.fn(async (expr) => expr.includes("inspectAppealPage")
      ? { ok: true, chatFound: true, chatVisible: true, hasIframe: false, iframeSrc: "", iframeSameOrigin: false, url: "https://help.openai.com/zh-hans-cn" }
      : { ok: false, code: "not_ready", stage: "history_button_not_found", diagnostics: { view: "unknown", buttons: [] } });

    await runAppealDomAction(
      { type: "sync", syncCaptureWaitMs: 0 },
      { send, evaluate, mainSessionId: "main-1" }
    );
    expect(send).toHaveBeenCalledWith("DOM.resolveNode", { backendNodeId: 55 }, "main-1", expect.any(Number));
    expect(send).not.toHaveBeenCalledWith("DOM.resolveNode", { backendNodeId: 999 }, "main-1", expect.any(Number));
    expect(send).toHaveBeenCalledWith("Runtime.releaseObject", { objectId: "obj-55" }, "main-1", 5_000);

    // P1-3: widget_missing / widget_collapsed must strip iframeSrc & query secrets.
    const evalCollapsed = vi.fn(async () => ({
      ok: true, chatFound: true, chatVisible: false,
      iframeSrc: "https://user:pass@cdn.platform.openai.com/chatkit?token=leak123",
      iframeOrigin: "https://user:pass@cdn.platform.openai.com/path?x=leak456",
      url: "https://help.openai.com/zh-hans-cn?session=leak789",
    }));
    const collapsedRes = await runAppealDomAction(
      { type: "sync" },
      { send: vi.fn(async () => ({})), evaluate: evalCollapsed, mainSessionId: "main-1" }
    );
    expect(collapsedRes.stage).toBe("widget_collapsed");
    const serialized = JSON.stringify(collapsedRes);
    expect(serialized).not.toContain("leak123");
    expect(serialized).not.toContain("leak456");
    expect(serialized).not.toContain("leak789");
    expect(serialized).not.toContain("user:pass");
    expect(collapsedRes.diagnostics.iframeSrc).toBeUndefined();
  });

  it("P2: rejects unknown SVG icon in composer_row_icon and resets React _valueTracker on same-text retry", async () => {
    const trackerSet = vi.fn();
    const composer = createFakeElement("textarea", {
      rect: { left: 10, top: 400, right: 330, bottom: 440, width: 320, height: 40 },
    });
    composer.value = "Same message";
    composer._valueTracker = { setValue: trackerSet };
    // Unlabeled icon with an unrecognized generic <circle> SVG (NOT an arrow-up/send icon!).
    const randomIconBtn = createFakeElement("button", {
      text: "",
      rect: { left: 340, top: 405, right: 372, bottom: 437, width: 32, height: 32 },
      children: [createFakeElement("svg", { children: [createFakeElement("circle")] })],
    });
    const row = createFakeElement("div", { children: [composer, randomIconBtn] });
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren: [row] })] });

    const res = await performAppealDomAction({
      type: "fill_send",
      text: "Same message",
      expandTimeoutMs: 0,
      sendWaitMs: 0,
    });
    expect(randomIconBtn.click).not.toHaveBeenCalled();
    expect(trackerSet).toHaveBeenCalledWith("");
    expect(res).toMatchObject({ ok: false, stage: "send_button_not_found" });
  });
});
