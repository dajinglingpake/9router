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
export async function performAppealDomAction(action = {}) {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const textOf = node => `${node?.innerText || ""} ${node?.getAttribute?.("aria-label") || ""} ${node?.getAttribute?.("title") || ""}`.trim();
  const visible = node => {
    if (!node || !(node instanceof Element)) return false;
    const style = getComputedStyle(node), box = node.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && box.width > 0 && box.height > 0;
  };
  const all = (scope = document) => {
    const result = [], seen = new Set(), visit = root => {
      if (!root || seen.has(root)) return;
      seen.add(root);
      for (const node of root.querySelectorAll?.("*") || []) {
        result.push(node);
        if (node.shadowRoot) visit(node.shadowRoot);
        if (node.tagName === "IFRAME") {
          try { if (node.contentDocument) visit(node.contentDocument); } catch { /* Cross-origin frames remain inaccessible by design. */ }
        }
      }
    };
    visit(scope);
    return result;
  };
  const bodyText = () => {
    const chunks = new Set([document.body?.innerText || ""]);
    for (const node of all()) {
      if (node.shadowRoot) chunks.add(node.shadowRoot.textContent || "");
      if (node.tagName === "IFRAME") { try { chunks.add(node.contentDocument?.body?.innerText || ""); } catch { /* Cross-origin frames remain inaccessible. */ } }
    }
    return [...chunks].join(" ").slice(0, 500_000);
  };
  const blocked = bodyText().match(/captcha|verify\s+you\s+are\s+human|验证你是人类|确认你是人类/i);
  if (blocked) return { ok: false, code: "manual_intervention", reason: "检测到人机校验或账号登录失效，请人工处理。" };
  const chat = document.querySelector("openai-chatkit");
  if (!chat) return { ok: false, code: /sign\s*in|log\s*in|登录|重新登录/i.test(bodyText()) ? "manual_intervention" : "not_ready", reason: /sign\s*in|log\s*in|登录|重新登录/i.test(bodyText()) ? "检测到人机校验或账号登录失效，请人工处理。" : "客服对话尚未加载完成。" };
  const nodes = () => all(chat).filter(visible);
  const findComposer = () => nodes().find(node => {
    if (node.matches("textarea")) return true;
    if (node.matches("[contenteditable='true']")) return true;
    const role = node.getAttribute("role");
    return role === "textbox" && !/search|搜索/i.test(textOf(node));
  });
  const setComposer = value => {
    const composer = findComposer();
    if (!composer) return false;
    composer.focus();
    if (composer.matches("[contenteditable='true']")) composer.textContent = value;
    else {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set
        || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      if (setter) setter.call(composer, value); else composer.value = value;
    }
    composer.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    composer.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  };
  const clickButton = patterns => {
    const node = nodes().find(item => item.matches("button,[role='button'],a") && patterns.some(pattern => pattern.test(textOf(item))));
    if (!node) return false;
    node.click();
    return true;
  };
  const escalate = () => clickButton([/\bescalate\b/i, /转人工/i, /human\s+specialist/i, /人工专员/i]);
  const send = async value => {
    if (!(await chat.focusComposer?.())) { /* focusComposer is optional across ChatKit versions. */ }
    if (!setComposer(value)) return false;
    if (clickButton([/^send$/i, /send message/i, /^发送$/i, /发送消息/i, /^submit$/i])) return true;
    if (typeof chat.sendUserMessage === "function") { await chat.sendUserMessage(value); return true; }
    return false;
  };
  const failIfBlocked = () => {
    const match = bodyText().match(/captcha|verify\s+you\s+are\s+human|验证你是人类|确认你是人类/i)
      || (!findComposer() && bodyText().match(/sign\s*in|log\s*in|登录|重新登录/i));
    return match ? { ok: false, code: "manual_intervention", reason: "检测到人机校验或账号登录失效，请人工处理。" } : null;
  };
  if (action.type === "fill_send") {
    if (!await send(String(action.text || ""))) return { ok: false, code: "not_ready", reason: "找不到客服输入框或发送按钮。" };
    return failIfBlocked() || { ok: true, stage: "sent" };
  }
  if (action.type === "escalate") {
    if (!escalate()) return { ok: false, code: "not_found", reason: "当前页面没有找到转人工按钮。" };
    return failIfBlocked() || { ok: true, stage: "escalated" };
  }
  if (action.type !== "auto") return { ok: false, code: "invalid_action", reason: "未知的客服 DOM 操作。" };
  const followup = String(action.followup || "");
  if (!followup) return { ok: false, code: "invalid_action", reason: "缺少跟进文案。" };
  const before = bodyText();
  const duplicate = /open\s+existing\s+thread|duplicate|已有工单|重复工单|现有对话/i.test(before);
  if (duplicate) {
    if (!clickButton([/open\s+existing\s+thread/i, /existing\s+thread/i, /打开现有工单/i, /已有工单/i])) {
      return { ok: false, code: "manual_intervention", reason: "检测到重复工单提示，但无法安全打开现有工单。" };
    }
    await wait(1200);
    if (failIfBlocked()) return failIfBlocked();
    if (!await send(followup)) return { ok: false, code: "not_ready", reason: "现有工单已打开，但找不到客服输入框或发送按钮。" };
    await wait(800);
    const escalated = escalate();
    return failIfBlocked() || { ok: true, stage: escalated ? "followed_up_and_escalated" : "followed_up" };
  }
  if (!await send(String(action.draft || ""))) return { ok: false, code: "not_ready", reason: "找不到客服输入框或发送按钮。" };
  const afterSend = bodyText();
  const deadline = Date.now() + Math.min(120_000, Math.max(5_000, Number(action.replyTimeoutMs) || 90_000));
  while (Date.now() < deadline) {
    await wait(1000);
    const gate = failIfBlocked();
    if (gate) return gate;
    const current = bodyText();
    if (current !== afterSend && !/thinking|正在思考|typing|正在输入/i.test(current.slice(-300))) break;
  }
  if (Date.now() >= deadline) return { ok: false, code: "timeout", reason: "等待客服回复超时，已安全停止。" };
  if (!await send(followup)) return { ok: false, code: "not_ready", reason: "客服已回复，但找不到追问输入框或发送按钮。" };
  await wait(800);
  const escalated = escalate();
  return failIfBlocked() || { ok: true, stage: escalated ? "sent_and_escalated" : "followed_up" };
}

// This function runs only inside the isolated Help Center page. Keep it self-contained.
export async function applyHelpIdentity(user) {
  if (location.hostname !== "help.openai.com") return { ready: false };
  if (/UH OH[.,]\s*SOMETHING WENT WRONG|糟糕[，,]\s*出现问题/i.test(document.body?.innerText?.slice(0, 300) || "")) return { error: "帮助中心页面加载失败，请重新打开申诉窗口。" };
  const expectedEmail = user.email.toLowerCase();
  if (window.__nineRouterAppealAccount === expectedEmail) {
    if (!window.__nineRouterAppealChatOpened) {
      const trigger = document.querySelector('button[aria-label="打开对话"], button[aria-label="Open chat"]');
      if (trigger) { trigger.click(); window.__nineRouterAppealChatOpened = true; }
    }
    return { ready: !!document.querySelector("openai-chatkit") };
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
  const requests = new Map();
  const capture = createAppealCollector(onMessage, onCaptureError);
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
      domAction: action => evaluate(`(${performAppealDomAction.toString()})(${JSON.stringify(action)})`, sessionId, 130000),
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
