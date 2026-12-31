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
        if (part === "[role='button']") return el._attrs.role === "button";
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
    const sendBtn = createFakeElement("button", { text: "Send", onClick: () => {} });
    const chat = createFakeElement("openai-chatkit", { shadowChildren: [composer, sendBtn] });
    installPage({ bodyText: "Help Center 登录", bodyChildren: [chat] });

    const result = await performAppealDomAction({ type: "fill_send", text: "Hello support", expandTimeoutMs: 0, sendWaitMs: 0 });
    expect(result).toMatchObject({ ok: true, stage: "sent", method: "button" });
    expect(composer.value).toBe("Hello support");
    expect(sendBtn.click).toHaveBeenCalledTimes(1);
  });

  it("traverses same-origin iframes nested inside <openai-chatkit> shadowRoot", async () => {
    const composer = createFakeElement("textarea", { attrs: { placeholder: "Write message" } });
    const sendBtn = createFakeElement("button", { text: "发送" });
    const iframeBody = createFakeElement("body", { children: [composer, sendBtn] });
    const iframe = createFakeElement("iframe", {
      attrs: { src: "https://help.openai.com/chatkit" },
      contentDocument: { body: iframeBody, querySelectorAll: s => iframeBody.querySelectorAll(s) },
    });
    const chat = createFakeElement("openai-chatkit", { shadowChildren: [iframe] });
    installPage({ bodyChildren: [chat] });

    const result = await performAppealDomAction({ type: "fill_send", text: "Follow up", expandTimeoutMs: 0, sendWaitMs: 0 });
    expect(result).toMatchObject({ ok: true, stage: "sent", method: "button" });
    expect(composer.value).toBe("Follow up");
    expect(sendBtn.click).toHaveBeenCalledTimes(1);
  });

  it("enters the most recent open thread from the thread list, skips closed threads, follows up and escalates", async () => {
    const shadowChildren = [];
    const composer = createFakeElement("textarea", { attrs: { placeholder: "Reply" } });
    const sendBtn = createFakeElement("button", { text: "Send" });
    const escalateBtn = createFakeElement("button", { text: "Escalate" });
    const closedThread = createFakeElement("button", {
      text: "Old account ticket · Closed",
      attrs: { "data-thread-id": "thr_closed", role: "listitem" },
    });
    const openThread = createFakeElement("button", {
      text: "Recent quality drop · Open",
      attrs: { "data-thread-id": "thr_open", role: "listitem" },
      onClick: () => {
        shadowChildren.length = 0;
        shadowChildren.push(composer, sendBtn, escalateBtn);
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
      escalateWaitMs: 0,
      sendWaitMs: 0,
    });
    expect(result).toMatchObject({ ok: true, stage: "followed_up_and_escalated", enteredVia: "existing_thread" });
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
      replyTimeoutMs: 2000,
      pollIntervalMs: 50,
      escalateWaitMs: 0,
      sendWaitMs: 0,
    });
    expect(result).toMatchObject({ ok: true, stage: "sent_and_escalated", enteredVia: "new_thread" });
    expect(closedThread.click).not.toHaveBeenCalled();
    expect(newBtn.click).toHaveBeenCalledTimes(1);
    expect(sendCount).toBe(2);
    expect(composer.value).toBe("Second follow-up");
    expect(escalateBtn.click).toHaveBeenCalledTimes(1);
  });

  it("handles duplicate Open existing thread prompts inside shadowRoot", async () => {
    const shadowChildren = [];
    const composer = createFakeElement("textarea");
    const sendBtn = createFakeElement("button", { text: "Send" });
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
      escalateWaitMs: 0,
      sendWaitMs: 0,
    });
    expect(result).toMatchObject({ ok: true, stage: "followed_up_and_escalated", enteredVia: "duplicate" });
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
    expect(result).toEqual({ ok: true, stage: "followed_up_and_escalated", enteredVia: "existing_thread" });
    expect(send).toHaveBeenCalledWith("Target.attachToTarget", { targetId: "if-1", flatten: true }, null, 10_000);
    expect(send).toHaveBeenCalledWith("Target.detachFromTarget", { sessionId: "sess-if-1" }, null, 5_000);
    expect(evaluate.mock.calls[1][0]).toContain('"inFrame":true');
  });

  it("falls back to imperative sendUserMessage({ text }) with replySeq tracking when OOPIF target is unavailable", async () => {
    let seq = 0;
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
        if (sentPayloads.length === 1) seq++;
        return true;
      }
      return { ok: false, code: "not_ready", stage: "iframe_inaccessible", reason: "cross-origin" };
    });

    const result = await runAppealDomAction(
      { type: "auto", draft: "First draft", followup: "Second followup", replyTimeoutMs: 500, frameDiscoverMs: 0 },
      { send, evaluate, mainSessionId: "main-1", getReplySeq: () => seq }
    );
    expect(result).toMatchObject({ ok: true, stage: "followed_up", method: "sendUserMessage" });
    expect(sentPayloads[0]).toContain('{text:"First draft"}');
    expect(sentPayloads[1]).toContain('{text:"Second followup"}');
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
    expect(result).toEqual({ ok: true, stage: "sent_and_escalated", enteredVia: "new_thread" });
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
    const sendBtn = createFakeElement("button", { text: "Send", attrs: { "aria-label": "Send message", title: "Submit reply" } });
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
      expandTimeoutMs: 0, duplicateWaitMs: 0, threadOpenTimeoutMs: 300, escalateWaitMs: 0, sendWaitMs: 0,
    });
    expect(dupResult).toMatchObject({ ok: true, stage: "followed_up", enteredVia: "duplicate" });
    expect(composer.value).toBe("Follow-up");

    // Normal conversation mentioning "duplicate" in text with a composer must NOT be treated as duplicate.
    const normalComposer = createFakeElement("textarea");
    const normalMsg = createFakeElement("div", { text: "This is not a duplicate ticket, I just have a question." });
    const normalSend = createFakeElement("button", { text: "Send", attrs: { "aria-label": "Send message" } });
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren: [normalMsg, normalComposer, normalSend] })] });
    const normalResult = await performAppealDomAction({ type: "fill_send", text: "My appeal", expandTimeoutMs: 0, sendWaitMs: 0 });
    expect(normalResult).toMatchObject({ ok: true, stage: "sent", method: "button" });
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
    const sendBtn = createFakeElement("button", { text: "Send", attrs: { "aria-label": "Send message", title: "Click to send" } });
    const shadowChildren = [faqLink, listWrap, newBtn];
    const chat = createFakeElement("openai-chatkit", { shadowChildren });
    installPage({ href: "https://help.openai.com/zh-hans-cn?session=supersecret#frag", bodyChildren: [chat] });

    const inspect = await inspectAppealPage({ expandTimeoutMs: 0 });
    expect(inspect.url).toBe("https://help.openai.com/zh-hans-cn");

    const res = await performAppealDomAction({ type: "fill_send", text: "Hello", expandTimeoutMs: 0, loadTimeoutMs: 200, threadOpenTimeoutMs: 500, sendWaitMs: 0 });
    expect(res).toMatchObject({ ok: true, stage: "sent", method: "button" });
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
        }
      },
    });
    shadowChildren.push(composer, sendBtn, userBubble, assistantBubble);
    installPage({ bodyChildren: [createFakeElement("openai-chatkit", { shadowChildren })] });

    const res = await performAppealDomAction({
      type: "auto", draft: "First appeal draft", followup: "Follow-up after stable reply",
      expandTimeoutMs: 0, replyTimeoutMs: 2000, pollIntervalMs: 50, minReplyStablePolls: 2, escalateWaitMs: 0, sendWaitMs: 0,
    });
    expect(res).toMatchObject({ ok: true, stage: "followed_up" });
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

  it("keeps inspectAppealPage and performAppealDomAction self-contained for browser evaluation", () => {
    expect(() => new Function(`return (${inspectAppealPage.toString()})`)()).not.toThrow();
    expect(() => new Function(`return (${performAppealDomAction.toString()})`)()).not.toThrow();
    expect(() => new Function(`return (${applyHelpIdentity.toString()})`)()).not.toThrow();
  });
});
