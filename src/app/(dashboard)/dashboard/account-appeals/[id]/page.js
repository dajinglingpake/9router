"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import Button from "@/shared/components/Button";
import AccountActions from "./AccountActions";
import AccountAppealHistory from "@/shared/components/AccountAppealHistory";
import { getPreferredLocale } from "@/i18n/preference";
import { onLocaleChange } from "@/i18n/runtime";

const DEFAULT_APPEAL_DRAFT = `I've been using GPT for a long time, and only recently started noticing what feels like a real drop in quality or intelligence.I've always trusted you guys to provide the level of service and quality users should be able to expect. I also genuinely believe that better collaboration between people and AI can help us do better work and, in some small way, make the world a better place.So, if there's any chance you can press the "back to normal effort/model" button on your side, I'd be incredibly grateful.`;

async function request(url, options = {}) {
  const response = await fetch(url, { cache: "no-store", ...options });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error || "申诉窗口连接失败。"), { status: response.status });
  return data;
}
const post = body => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export default function AccountAppealPage() {
  const { id: connectionId } = useParams();
  return <AppealWorkspace key={connectionId} connectionId={connectionId} />;
}

function AppealWorkspace({ connectionId }) {
  const [session, setSession] = useState(null);
  const [frame, setFrame] = useState(null);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState(DEFAULT_APPEAL_DRAFT);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [locale, setLocale] = useState("zh-CN");
  const [attempt, setAttempt] = useState(0);
  const sessionRef = useRef(null), startupRef = useRef(null), mounted = useRef(false), viewer = useRef(null);
  const ended = ["closed", "error"].includes(frame?.status);
  const hasFrame = !!frame?.image && !ended;
  const isEn = locale === "en";

  useEffect(() => {
    setLocale(getPreferredLocale());
    return onLocaleChange(() => setLocale(getPreferredLocale()));
  }, []);

  useEffect(() => {
    mounted.current = true;
    let timer, stopped = false;
    const controller = new AbortController();
    const release = () => {
      if (sessionRef.current) navigator.sendBeacon(`/api/account-appeals/${sessionRef.current.id}`, new Blob([JSON.stringify({ type: "close" })], { type: "application/json" }));
    };
    window.addEventListener("pagehide", release);
    async function poll(current) {
      if (stopped || !mounted.current || sessionRef.current?.id !== current.id) return;
      try {
        const data = await request(`/api/account-appeals/${current.id}?frame=${document.hidden ? "0" : "1"}`, { signal: controller.signal });
        if (stopped || !mounted.current || sessionRef.current?.id !== current.id) return;
        setFrame(previous => ({ ...data, image: data.image || previous?.image }));
        setError("");
        if (["closed", "error"].includes(data.status)) return;
      } catch (cause) {
        if (stopped || cause.name === "AbortError" || sessionRef.current?.id !== current.id) return;
        setError(cause.message);
        if (cause.status === 404 || cause.status === 401) { setFrame(null); return; }
      }
      timer = setTimeout(() => poll(current), document.hidden ? 10000 : 1200);
    }
    startupRef.current ||= request("/api/account-appeals", post({ connectionId, requestId: Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("") }));
    startupRef.current.then(current => {
      sessionRef.current = current;
      if (!mounted.current) { release(); return; }
      if (stopped) return;
      setSession(current); poll(current);
    }).catch(cause => { if (!stopped && mounted.current) setError(cause.message); });
    return () => {
      mounted.current = false; stopped = true; clearTimeout(timer); controller.abort();
      window.removeEventListener("pagehide", release);
      // React's development effect replay must not close its own newly opened session.
      setTimeout(() => { if (!mounted.current) release(); }, 0);
    };
  }, [connectionId, attempt]);

  const act = useCallback(async action => {
    if (!sessionRef.current) return;
    try { const result = await request(`/api/account-appeals/${sessionRef.current.id}`, post(action)); setError(""); return result; }
    catch (cause) { setError(cause.message); throw cause; }
  }, []);
  const point = event => {
    const box = viewer.current.getBoundingClientRect();
    return { x: Math.min(1279, Math.max(0, (event.clientX - box.left) * 1280 / box.width)), y: Math.min(899, Math.max(0, (event.clientY - box.top) * 900 / box.height)) };
  };
  useEffect(() => {
    const node = viewer.current;
    if (!node) return;
    let lastWheel = 0;
    const wheel = event => {
      event.preventDefault();
      if (Date.now() - lastWheel < 100) return;
      lastWheel = Date.now();
      act({ type: "wheel", ...point(event), deltaY: Math.max(-1200, Math.min(1200, event.deltaY * (event.deltaMode === 1 ? 20 : 1))) }).catch(() => {});
    };
    node.addEventListener("wheel", wheel, { passive: false });
    return () => node.removeEventListener("wheel", wheel);
  }, [act, hasFrame]);

  async function fill() {
    setBusy(true); setNotice("");
    try { await act({ type: "text", text: draft }); setNotice(isEn ? "Filled the support composer. Review it and click send in the browser." : "已填入客服输入框，请在窗口内核对并点击发送。"); }
    catch { /* The action displays its own error. */ }
    finally { setBusy(false); }
  }
  async function fillAndSend() {
    setBusy(true); setNotice("");
    try { await act({ type: "fill_send", text: draft }); setNotice(isEn ? "Message sent. Waiting for the support reply and syncing the conversation." : "申诉文案已发送，正在等待客服回复并同步对话。"); }
    catch { /* The action displays its own error. */ }
    finally { setBusy(false); }
  }
  async function escalate() {
    setBusy(true); setNotice("");
    try { await act({ type: "escalate" }); setNotice(isEn ? "Escalation clicked. Syncing the support conversation." : "已点击转人工，正在同步客服对话。"); }
    catch { /* The action displays its own error. */ }
    finally { setBusy(false); }
  }
  async function automaticAppeal() {
    setBusy(true); setNotice("");
    try { await act({ type: "auto_appeal" }); setNotice(isEn ? "Smart appeal / follow-up completed. Syncing the support conversation." : "自动申诉/跟进已完成，正在同步客服对话。"); }
    catch { /* The action displays its own error. */ }
    finally { setBusy(false); }
  }
  async function stop() {
    setBusy(true);
    try { const receipt = await act({ type: "close" }); sessionRef.current = null; setFrame({ status: "closed", message: "申诉窗口已关闭，浏览器资源已释放。", historySavedAt: receipt?.historySavedAt, historyError: receipt?.historyError }); }
    catch { /* The action displays its own error. */ }
    finally { setBusy(false); }
  }
  function retry() {
    sessionRef.current = null; startupRef.current = null; setSession(null); setFrame(null); setError(""); setNotice(""); setAttempt(n => n + 1);
  }
  return <main className="mx-auto max-w-[1440px] space-y-4 p-4 md:p-6">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div><h1 className="text-xl font-semibold">{isEn ? "Account appeal" : "账号申诉"}</h1><p className="mt-1 break-all text-sm text-text-muted">{session?.account || (isEn ? "Loading account…" : "正在读取账号…")}</p></div>
      {ended || error && !frame ? <Button variant="secondary" onClick={retry} icon="refresh">{isEn ? "Reopen" : "重新打开"}</Button>
        : <Button variant="secondary" onClick={stop} disabled={!session} loading={busy} icon="close">{isEn ? "End appeal" : "结束申诉"}</Button>}
    </div>
    <AccountActions connectionId={connectionId} />
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <AccountAppealHistory connectionId={connectionId} accountName={session?.account} />
      <p role="status" className={`text-xs ${frame?.historyError ? "text-red-600" : "text-text-muted"}`}>{frame?.historyError || (frame?.historySavedAt ? `${isEn ? "Support conversation saved" : "客服对话已自动保存"} · ${new Date(frame.historySavedAt).toLocaleTimeString("zh-CN", { hour12: false })}` : (isEn ? "Support conversation is saved automatically. Unsent drafts are not recorded." : "自动保存客服对话，未发送的草稿不会记录。"))}</p>
    </div>
    <p className="text-sm text-text-muted">{isEn ? "This isolated browser session does not affect your daily browser. Closing this page releases resources. It also closes after 15 minutes without activity." : "独立浏览器会话，与日常浏览器登录互不影响。关闭此页面后释放资源，15 分钟无操作也会自动关闭。"}</p>
    <p role="status" className={`text-sm ${frame?.status === "error" ? "text-red-600" : "text-text-muted"}`}>{frame?.message || (isEn ? "Opening isolated appeal browser…" : "正在打开独立申诉窗口…")}</p>
    {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
    <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_300px]">
      <div className="overflow-hidden rounded-xl border border-border bg-surface-2">
        {frame?.image && !ended ? <div ref={viewer} tabIndex={0} role="application" aria-label="独立的 OpenAI 帮助中心窗口"
          className="relative cursor-default outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
          onClick={event => { viewer.current.focus(); act({ type: "click", ...point(event) }).catch(() => {}); }}
          onKeyDown={event => { if (["Enter", "Backspace", "Delete", "Tab", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) { event.preventDefault(); act({ type: "key", key: event.key }).catch(() => {}); } }}>
          {/* Browser frames are transient; retaining only the latest image bounds client memory. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={`data:image/jpeg;base64,${frame.image}`} alt="OpenAI 帮助中心实时画面" width={1280} height={900} className="block h-auto w-full select-none" draggable={false} />
        </div> : <div className="flex aspect-[1280/900] items-center justify-center p-8 text-center text-sm text-text-muted">{ended ? frame.message : "正在准备帮助中心…"}</div>}
      </div>
      <div className="space-y-3 rounded-xl border border-border bg-surface p-4">
        <label htmlFor="appeal-draft" className="block text-sm font-semibold">{isEn ? "Appeal message" : "申诉文案"}</label>
        <textarea id="appeal-draft" rows={12} maxLength={20000} value={draft} onChange={event => setDraft(event.target.value)}
          placeholder={isEn ? "Write a message, then fill the support composer." : "在这里填写内容，再填入左侧客服对话框。"} className="w-full resize-y rounded-lg border border-border bg-surface-2 p-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary" />
        <Button fullWidth onClick={fill} loading={busy} disabled={frame?.status !== "ready" || !draft.trim()} icon="edit_note">{isEn ? "Fill composer" : "填入客服输入框"}</Button>
        <div className="grid gap-2 sm:grid-cols-2">
          <Button fullWidth variant="secondary" onClick={fillAndSend} loading={busy} disabled={frame?.status !== "ready" || !draft.trim()} icon="send">{isEn ? "Fill and send" : "填入并发送"}</Button>
          <Button fullWidth variant="secondary" onClick={escalate} loading={busy} disabled={frame?.status !== "ready"} icon="support_agent">{isEn ? "Escalate" : "转人工"}</Button>
        </div>
        <Button fullWidth onClick={automaticAppeal} loading={busy} disabled={frame?.status !== "ready"} icon="bolt">{isEn ? "Smart appeal / follow-up" : "自动申诉 / 跟进"}</Button>
        <p className="text-xs leading-5 text-text-muted">{isEn ? "Automation uses visible controls in the support page. CAPTCHA, expired login, or an unexpected page stops safely and asks for manual help." : "自动操作仅使用客服页面可见控件。遇到人机校验、登录失效或页面异常时会停止并提示人工介入。"}</p>
        {notice && <p role="status" className="text-xs text-emerald-700">{notice}</p>}
      </div>
    </div>
  </main>;
}
