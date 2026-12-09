"use client";

import { useEffect, useState } from "react";
import Button from "./Button";
import Modal from "./Modal";
import CodexSessionCapture from "./CodexSessionCapture";

const time = value => {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) : "未记录";
};
const warning = "rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-amber-800 dark:text-amber-200";

async function copySession(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* Try the selection-based clipboard API. */ }
  }
  const textarea = document.createElement("textarea");
  const focused = document.activeElement;
  textarea.value = text;
  textarea.readOnly = true;
  textarea.style.cssText = "position:fixed;left:-9999px;top:0";
  textarea.addEventListener("copy", event => {
    if (!event.clipboardData) return;
    event.clipboardData.setData("text/plain", text);
    event.preventDefault();
  });
  document.body.appendChild(textarea);
  try {
    textarea.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
    focused?.focus();
  }
}

function SessionModal({ connection, onClose, onSaved }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [copyError, setCopyError] = useState("");
  const [copiedAt, setCopiedAt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(`/api/providers/${encodeURIComponent(connection.id)}/session-export?format=json`, {
          cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "Session 读取失败，请稍后重试。");
        if (!controller.signal.aborted) setData(previous => previous || result);
      } catch (error) {
        if (!controller.signal.aborted) setError(error.name === "TimeoutError" ? "读取超时，请稍后重试。" : error.message || "Session 读取失败，请稍后重试。");
      }
    }
    void load();
    return () => controller.abort();
  }, [connection.id]);
  useEffect(() => {
    if (!copiedAt) return;
    const timer = setTimeout(() => setCopiedAt(0), 2000);
    return () => clearTimeout(timer);
  }, [copiedAt]);

  const copy = async () => {
    setCopyError("");
    if (await copySession(data.raw)) setCopiedAt(Date.now());
    else {
      setCopiedAt(0);
      setCopyError("复制失败，请选中原文后手动复制。");
    }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([data.raw], { type: "text/plain; charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = data.filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return <Modal isOpen onClose={onClose} title="查看账号 Session" size="lg" footer={<>
    <Button size="sm" variant="ghost" onClick={onClose}>关闭</Button>
    <Button size="sm" variant="secondary" onClick={download} disabled={!data?.raw}>下载 TXT</Button>
    <Button size="sm" onClick={copy} disabled={!data?.raw} aria-live="polite">{copiedAt ? "已复制" : "一键复制"}</Button>
  </>}>
    <div className="space-y-3 text-sm">
      <p className="break-all font-medium">{data?.email || connection.email || "未记录邮箱"}</p>
      {!data && !error && <p role="status" className="text-text-muted">正在读取 Session…</p>}
      {!data && error && <p role="alert" className="text-red-600 dark:text-red-400">{error}</p>}
      {data?.source === "recorded" && <>
        <div className="space-y-1 rounded-lg border border-green-500/30 bg-green-500/10 p-3 text-green-800 dark:text-green-200">
          <p className="font-medium">已保留完整网页 Session</p>
          <p>采集时间：{time(data.capturedAt)}（北京时间）</p>
          <p>Session 过期时间：{time(data.expiresAt)}（北京时间）</p>
        </div>
        {data.isExpired && <p className={warning}>该网页 Session 已过期，充值前建议重新登录刷新</p>}
      </>}
      {data?.source === "fallback" && <p className={warning}>当前账号未保留完整网页 Session，以下为 OAuth 凭证生成的精简信息（充值可能不可用），可在下方补录完整 Session。</p>}
      {data?.source === "none" && <p className={warning}>{data.message}</p>}
      <CodexSessionCapture connectionId={connection.id} recorded={data?.source === "recorded"} onSaved={result => {
        setData(result);
        setCopiedAt(0);
        setCopyError("");
        onSaved?.();
      }} />
      {data?.raw && <textarea readOnly rows={12} value={data.raw} onClick={event => event.currentTarget.select()} aria-label="Session 原文"
        className="block w-full resize-y rounded-lg border border-border bg-surface-2 p-3 font-mono text-xs text-text-main" />}
      {copyError && <p role="alert" className="text-red-600 dark:text-red-400">{copyError}</p>}
    </div>
  </Modal>;
}

export default function CodexSessionDownloadButton({ connection, iconOnly = false, disabled = false, onSaved }) {
  const [open, setOpen] = useState(false);
  if (connection.provider !== "codex" || !["oauth", "access_token"].includes(connection.authType)) return null;

  return <>
    <button type="button" onClick={() => setOpen(true)} disabled={disabled}
      aria-label="查看 Session" title={connection.hasChatgptSession ? "查看、复制或下载完整网页 Session" : "查看、复制或下载账号 Session"}
      className={`${iconOnly ? "flex h-8 w-8 items-center justify-center" : "flex w-full flex-col items-center px-2 py-1"} rounded-lg text-text-muted transition-colors hover:bg-black/5 hover:text-primary disabled:opacity-50 dark:hover:bg-white/5`}>
      <span className="material-symbols-outlined text-[18px]">key</span>
      {!iconOnly && <span className="text-[10px] leading-tight">查看 Session</span>}
    </button>
    {open && <SessionModal key={connection.id} connection={connection} onClose={() => setOpen(false)} onSaved={onSaved} />}
  </>;
}
