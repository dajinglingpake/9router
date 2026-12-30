"use client";

import { useEffect, useMemo, useState } from "react";
import Button from "@/shared/components/Button";

const degraded = account => account.isDegraded === true || ["degraded", "slow"].includes(account.qualityStatus);
const stageLabel = (stage, isEn) => isEn ? ({ "排队中": "Queued", "启动隔离浏览器": "Starting isolated browser", "等待客服身份": "Waiting for support identity", "自动申诉/跟进": "Smart appeal / follow-up", "同步最新客服回复": "Syncing latest support reply", "已完成": "Completed", "已停止": "Stopped", "需人工介入": "Manual intervention required" }[stage] || stage) : stage;

export default function AppealBatchPanel({ locale = "zh-CN" }) {
  const [accounts, setAccounts] = useState([]), [selected, setSelected] = useState([]);
  const [mode, setMode] = useState("smart"), [task, setTask] = useState(null), [error, setError] = useState("");
  const isEn = locale === "en";
  useEffect(() => {
    fetch("/api/providers", { cache: "no-store" }).then(async response => { const data = await response.json(); if (!response.ok) throw new Error(data.error || "Request failed"); return data; }).then(data => setAccounts((data.connections || []).filter(item => item.provider === "codex"))).catch(() => setError(isEn ? "Unable to load Codex accounts." : "读取 Codex 账号失败。"));
  }, [isEn]);
  useEffect(() => {
    if (!task?.id || ["completed", "stopped"].includes(task.status)) return;
    const timer = setInterval(() => fetch(`/api/account-appeals/batch?id=${encodeURIComponent(task.id)}`, { cache: "no-store" }).then(async response => { const data = await response.json(); if (!response.ok) throw new Error(data.error || "Request failed"); return data; }).then(setTask).catch(cause => setError(cause.message)), 1200);
    return () => clearInterval(timer);
  }, [task?.id, task?.status]);
  const marked = useMemo(() => accounts.filter(degraded).map(item => item.id), [accounts]);
  async function start() {
    setError("");
    try {
      const response = await fetch("/api/account-appeals/batch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ connectionIds: selected, mode }) });
      const data = await response.json(); if (!response.ok) throw new Error(data.error || (isEn ? "Unable to start the appeal task." : "申诉任务启动失败。")); setTask(data);
    } catch (cause) { setError(cause.message); }
  }
  async function stop() {
    if (!task?.id) return;
    const response = await fetch(`/api/account-appeals/batch?id=${encodeURIComponent(task.id)}`, { method: "DELETE", headers: { "Content-Type": "application/json" } });
    const data = await response.json();
    if (response.ok) setTask(data); else setError(data.error || (isEn ? "Unable to stop the task." : "停止任务失败。"));
  }
  const toggle = id => setSelected(previous => previous.includes(id) ? previous.filter(item => item !== id) : [...previous, id]);
  return <section aria-label={isEn ? "Batch account appeal" : "批量账号申诉"} className="space-y-3 rounded-xl border border-border bg-surface p-4">
    <div className="flex flex-wrap items-center justify-between gap-2"><div><h2 className="font-semibold">{isEn ? "Batch account appeal" : "批量申诉 / 跟进"}</h2><p className="text-xs text-text-muted">{isEn ? "Runs silently with up to two isolated browsers." : "后台静默执行，最多同时使用两路独立浏览器。"}</p></div><Button size="sm" variant="secondary" onClick={() => setSelected(marked)}>{isEn ? "Select recent anomalies" : "勾选最近异常账号"}</Button></div>
    <div className="max-h-52 space-y-1 overflow-auto rounded-lg border border-border p-2">{accounts.length ? accounts.map(account => <label key={account.id} className="flex items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-surface-2"><input type="checkbox" checked={selected.includes(account.id)} onChange={() => toggle(account.id)} /><span className="min-w-0 flex-1 truncate">{account.email || account.name || account.id}</span>{degraded(account) && <span className="text-xs text-red-600">{isEn ? "degraded" : "降智 / 异常"}</span>}</label>) : <p className="p-2 text-sm text-text-muted">{isEn ? "No Codex accounts." : "暂无 Codex 账号。"}</p>}</div>
    <div className="flex flex-wrap items-end gap-3"><label className="text-xs text-text-muted">{isEn ? "Mode" : "模式"}<select className="mt-1 block rounded-lg border border-border bg-surface-2 px-2 py-1.5 text-sm" value={mode} onChange={event => setMode(event.target.value)}><option value="smart">{isEn ? "Smart appeal / follow-up" : "智能申诉 / 跟进"}</option><option value="sync">{isEn ? "Sync latest support reply" : "仅同步最新客服回复"}</option></select></label><Button onClick={start} disabled={!selected.length || !!task && !["completed", "stopped"].includes(task.status)}>{isEn ? "Start" : "开始任务"} ({selected.length})</Button>{task && !["completed", "stopped"].includes(task.status) && <Button variant="secondary" onClick={stop}>{isEn ? "Stop" : "停止任务"}</Button>}</div>
    {task && <div aria-live="polite" className="space-y-1 text-xs">{task.accounts?.map(item => <div key={item.id} className="flex gap-2"><span className="w-24 truncate">{item.account}</span><span className="text-text-muted">{stageLabel(item.stage, isEn)}</span>{item.summary && <span className="truncate">{item.summary}</span>}</div>)}</div>}
    {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
  </section>;
}
