"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Card from "@/shared/components/Card";
import Button from "@/shared/components/Button";
import CodexSharedQuotaGroups from "@/shared/components/CodexSharedQuotaGroups";
import { AUTO_REFRESH_STORAGE_KEY, REFRESH_INTERVAL_MS } from "../../usage/components/ProviderLimits/utils";
import { QUOTA_REQUEST_TIMEOUT_MS } from "@/shared/utils/quotaRequests.js";
import CodexQuotaEstimateControls from "./CodexQuotaEstimateControls";

export default function CodexQuotaSummary({ estimateSnapshot, setEstimateSnapshot }) {
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const controllerRef = useRef(null);

  const refresh = useCallback(async (force = false, replace = false) => {
    if (controllerRef.current && !replace) return;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const timeout = AbortSignal.timeout(QUOTA_REQUEST_TIMEOUT_MS);
    setLoading(true); setError("");
    try {
      const response = await fetch(`/api/usage/codex-summary${force ? "?force=1" : ""}`, {
        cache: "no-store", signal: AbortSignal.any([controller.signal, timeout]),
      });
      if (!response.ok) throw new Error("读取 Codex 额度汇总失败，请重试");
      const data = await response.json();
      if (!controller.signal.aborted) setSummary(data);
    } catch (failure) {
      if (!controller.signal.aborted) setError(timeout.aborted ? "Codex 额度汇总超时，请重试" : failure.message);
    } finally {
      if (!controller.signal.aborted) { setLoading(false); controllerRef.current = null; }
    }
  }, []);

  useEffect(() => {
    const autoRefresh = () => {
      if (!document.hidden && window.localStorage.getItem(AUTO_REFRESH_STORAGE_KEY) !== "false") void refresh();
    };
    const initialRefresh = setTimeout(() => void refresh(), 0);
    const timer = setInterval(autoRefresh, REFRESH_INTERVAL_MS);
    document.addEventListener("visibilitychange", autoRefresh);
    return () => {
      clearTimeout(initialRefresh);
      clearInterval(timer);
      document.removeEventListener("visibilitychange", autoRefresh);
      controllerRef.current?.abort(); controllerRef.current = null;
    };
  }, [refresh]);

  const displayedRevision = summary?.estimateRevision ?? (summary ? 0 : null);
  const savedRevision = estimateSnapshot?.revision;
  useEffect(() => {
    if (displayedRevision !== null && savedRevision > displayedRevision) void refresh(false, true);
  }, [displayedRevision, savedRevision, refresh]);

  return <Card className="mb-4" padding="sm" aria-label="Codex 共享额度汇总">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h2 className="text-lg font-semibold text-text-primary">Codex 共享额度汇总</h2>
        <p className="text-xs text-text-muted">按套餐汇总所有已启用的共享账号。</p>
      </div>
      <Button size="sm" variant="secondary" icon="refresh" disabled={loading} onClick={() => refresh(true)}>刷新额度</Button>
    </div>
    {error && <p role="alert" className="mt-3 text-sm text-red-500">{error}{summary ? "，下方保留上次结果。" : ""}</p>}
    {loading && !summary && <p role="status" className="mt-3 text-sm text-text-muted">正在汇总共享额度…</p>}
    {summary && <>
      <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-text-muted">
        <span>共享账号：{summary.sharedAccountCount} 个</span>
        <span>额度更新时间：{new Date(summary.generatedAt).toLocaleTimeString("zh-CN", { hour12: false })}</span>
      </div>
      {!summary.sharedAccountCount && <p className="mt-3 text-sm text-text-muted">暂无启用的共享 Codex 账号。</p>}
      <CodexSharedQuotaGroups summary={summary} />
      {summary.sharedAccountCount > 0 && <p className="mt-3 text-xs text-text-muted">美元等值使用近 14 天 9Router 记录的 API 费用，在同一重置周期内观察到至少 5 个百分点的额度降幅后计算。其他客户端的用量也可能影响估算。</p>}
      {summary.sharedAccountCount > 0 && <p className="mt-3 text-xs text-text-muted">5 小时与每周分别判断告警，同时触发合并通知。</p>}
    </>}
    <CodexQuotaEstimateControls setEstimateSnapshot={setEstimateSnapshot} />
  </Card>;
}
