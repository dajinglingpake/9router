"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Button from "@/shared/components/Button";
import { CODEX_QUOTA_ESTIMATE_INTERVALS, QUOTA_REQUEST_TIMEOUT_MS } from "@/shared/utils/quotaRequests.js";

const dateTime = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Shanghai",
});

export default function CodexQuotaEstimateControls({ setEstimateSnapshot }) {
  const [status, setStatus] = useState(null);
  const [action, setAction] = useState(null);
  const [error, setError] = useState("");
  const activeRequest = useRef(null);

  const request = useCallback(async (method = "GET", body = {}) => {
    if (activeRequest.current && method === "GET") return;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    if (method !== "GET") {
      setAction(method);
      setError("");
    }
    try {
      const response = await fetch("/api/usage/codex-estimates", {
        method, cache: "no-store",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(QUOTA_REQUEST_TIMEOUT_MS)]),
        ...(method !== "GET" && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "额度估算操作失败，请重试。");
      if (controller.signal.aborted) return;
      setStatus(data);
      setError("");
      setEstimateSnapshot(previous => previous?.revision === data.snapshot?.revision ? previous : data.snapshot);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure.name === "TimeoutError" ? "读取估算状态超时，请重试。" : failure.message);
    } finally {
      if (activeRequest.current === controller) {
        activeRequest.current = null;
        if (method !== "GET") setAction(null);
      }
    }
  }, [setEstimateSnapshot]);

  useEffect(() => {
    const refreshWhenVisible = () => { if (!document.hidden) void request(); };
    void request();
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      activeRequest.current?.abort();
      activeRequest.current = null;
    };
  }, [request]);

  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) void request(); }, status?.running ? 2000 : 30_000);
    return () => clearInterval(timer);
  }, [request, status?.running]);

  return (
    <div className="mt-4 space-y-2 border-t border-border-subtle pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-text-muted" role="status">
          <span>{status?.snapshot ? `上次估算 ${dateTime.format(status.snapshot.completedAt)}` : status ? "尚未生成估算" : "正在读取估算状态…"}</span>
          {status?.nextRunAt && <span>下次更新 {dateTime.format(status.nextRunAt)}</span>}
          {status?.running && <span>正在更新，页面显示上次结果。</span>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-xs text-text-muted">
            定时更新
            <select
              className="h-7 rounded-lg border border-border bg-surface px-2 text-xs text-text-main focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50"
              value={status?.intervalHours ?? 0}
              disabled={!status || !!action}
              onChange={event => request("PATCH", { intervalHours: Number(event.target.value) })}
            >
              {CODEX_QUOTA_ESTIMATE_INTERVALS.map(hours => (
                <option key={hours} value={hours}>{hours ? `每 ${hours} 小时` : "关闭"}</option>
              ))}
            </select>
          </label>
          <Button type="button" size="sm" variant="secondary" icon="calculate"
            loading={action === "POST" || status?.running} disabled={!status || !!action} onClick={() => request("POST")}>
            更新估算
          </Button>
        </div>
      </div>
      {(error || status?.lastError) && <p role="alert" className="text-xs text-red-500">{error || status.lastError}</p>}
      {!status && error && <Button type="button" size="sm" variant="ghost" onClick={() => request()}>重试</Button>}
    </div>
  );
}
