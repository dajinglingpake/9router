"use client";

import { useRef, useState } from "react";
import Button from "./Button";
import { useSessionClipboard } from "@/shared/hooks/useSessionClipboard";

export default function CodexSessionCapture({ connectionId, onSaved, recorded = false }) {
  const [raw, setRaw] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  const save = async text => {
    if (!text.trim() || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setRaw(text);
    setError("");
    setSaved(false);
    let data;
    try {
      const response = await fetch(`/api/providers/${encodeURIComponent(connectionId)}/session-export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: text,
        signal: AbortSignal.timeout(30000),
      });
      data = await response.json();
      if (!response.ok) throw new Error(data.error || "Session 保存失败，请稍后重试。");
      setRaw("");
      setSaved(true);
    } catch (error) {
      setError(error.name === "TimeoutError" ? "保存超时，请稍后重试。" : error.message || "Session 保存失败，请稍后重试。");
      return;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
    onSaved?.(data);
  };
  const { inputRef, hint, readingClipboard, readClipboard, clearHint } = useSessionClipboard(save);
  const onPaste = event => {
    const text = event.clipboardData.getData("text/plain");
    if (!text.trim()) return;
    event.preventDefault();
    clearHint();
    void save(text);
  };

  return (
    <section className="space-y-2 rounded-lg border border-border p-3 text-sm">
      <h3 className="font-medium">{recorded || saved ? "更新网页 Session" : "补录网页 Session（可选）"}</h3>
      <p className="text-xs text-text-muted">在 ChatGPT 中登录同一账号并切换到对应工作空间，打开 Session 页面后复制完整 JSON。</p>
      <div className="flex flex-wrap items-center gap-2">
        <a href="https://chatgpt.com/api/auth/session" target="_blank" rel="noopener noreferrer"
          className="inline-flex h-7 items-center gap-1 rounded-lg border border-border px-3 text-xs font-medium hover:bg-surface-2">
          打开网页 Session<span className="material-symbols-outlined text-sm" aria-hidden="true">open_in_new</span>
        </a>
        <Button type="button" variant="secondary" size="sm" onClick={readClipboard} disabled={saving} loading={readingClipboard}>
          从剪贴板读取并保存
        </Button>
      </div>
      <textarea ref={inputRef} aria-label="粘贴完整网页 Session JSON" placeholder="在此粘贴完整网页 Session JSON"
        rows={3} spellCheck={false} value={raw} onChange={event => setRaw(event.target.value)}
        onPaste={onPaste} disabled={saving}
        className="block w-full resize-y rounded-lg border border-border bg-surface-2 p-2 font-mono text-xs text-text-main focus-visible:outline-primary" />
      {hint && <p role="status" className="text-xs text-text-muted">{hint}</p>}
      {error && <p role="alert" className="text-xs text-red-600 dark:text-red-400">{error}</p>}
      {saved && <p role="status" className="text-xs text-green-700 dark:text-green-300">网页 Session 已保存。</p>}
      {raw && <Button type="button" size="sm" onClick={() => save(raw)} loading={saving} disabled={readingClipboard || !raw.trim()}>
        保存 Session
      </Button>}
    </section>
  );
}
