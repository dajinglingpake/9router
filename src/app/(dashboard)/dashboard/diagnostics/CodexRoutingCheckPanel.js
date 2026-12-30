"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import Button from "@/shared/components/Button";
import { ConfirmModal } from "@/shared/components/Modal";
import AccountQualityBadge from "@/shared/components/AccountQualityBadge";
import AccountPlanBadge from "@/shared/components/AccountPlanBadge";
import { resolveCodexOutputTokPerSec } from "@/shared/utils/codexRouting.js";
import { getPreferredLocale } from "@/i18n/preference";
import { onLocaleChange } from "@/i18n/runtime";

const panel = "rounded-2xl border border-border bg-surface shadow-[var(--shadow-soft)]";
const control = "min-h-10 w-full rounded-lg border border-border bg-surface px-2.5 text-sm text-text-main outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50";

const EFFORT_LABELS = {
  "zh-CN": { none: "无", minimal: "极低", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高" },
  en: { none: "none", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
};

const COPY = {
  "zh-CN": {
    title: "Codex 路由检测",
    bankBadge: (b) => `离线库 ${b.modelCount} 模型`,
    bankTitle: (b) => `本地离线指纹库（lmfpd-sdk）· 构建于 ${b.builtAt || "未知"}`,
    modeLabel: "模式",
    modeFingerprint: "指纹 + 协议",
    modeProtocol: "仅协议头",
    modelLabel: "模型",
    effortLabel: "推理",
    accountLabel: "范围",
    allAccounts: "全部账号",
    parallelLabel: "并发",
    runAll: "一键检测",
    runOne: "检测",
    stopRun: "停止",
    recheck: "重测",
    deleteResult: "删除结果",
    deleteResultTitle: "删除此账号的路由检测结果",
    clearAll: "清空",
    clearConfirmTitle: "清空路由检测结果",
    clearConfirmMsg: "将清除全部已保存的路由检测记录，不影响账号配置、额度或鹈鹕测试结果。",
    clearConfirmBtn: "确认清空",
    cancel: "取消",
    summaryTotal: "总数",
    summaryMatched: "一致",
    summaryNoSb: "无安全缓冲",
    summaryMismatch: "不一致",
    summaryIncomplete: "未获模型",
    summaryError: "失败",
    searchPlaceholder: "搜索账号、模型或 request_id…",
    filterAll: "全部状态",
    filterUnchecked: "未检测",
    enabled: "启用",
    disabled: "禁用",
    verdicts: {
      matched: "已验证",
      no_safety_buffering: "无安全缓冲",
      model_mismatch: "模型不一致",
      incomplete: "未获模型",
      error: "失败",
      unchecked: "未检测",
    },
    calibratedTag: (used, total) => `${used}/${total} 校准`,
    partialTag: (used, total) => `${used}/${total} 评分`,
    moreCandidates: (n) => `其余 ${n} 个候选模型`,
    requestedTag: "请求",
    scoreLabel: (s) => `${s.toFixed(2)}`,
    absent: "未返回",
    headerModel: "openai-model",
    sseModel: "SSE model",
    turnState: "x-codex-turn-state",
    turnStateMeta: (ts) => `${ts.length} 字符${ts.decodedBytes != null ? ` · ${ts.decodedBytes} B` : ""}${ts.looksBase64 ? " · base64" : ""}${ts.prefix ? ` · ${ts.prefix}…` : ""}`,
    safetyBuffering: "安全缓冲",
    sbHeaderEnabled: "enabled",
    sbHeaderFaster: "faster",
    sbSse: "sse",
    sbPresent: "已返回安全缓冲信号",
    sbAbsent: "未返回安全缓冲信号",
    protocolOnlyLabel: "仅协议头",
    protocolOnlyShort: "协议",
    protocolOnlyHint: "已核验响应头与 SSE 模型",
    requestId: "request_id",
    cfRay: "CF-Ray",
    planLimit: "Plan / Limit",
    latency: "TTFB / 耗时",
    usage: "Token",
    usageMeta: (u) => `${u.input_tokens ?? 0} in / ${u.output_tokens ?? 0} out${u.reasoning_tokens ? ` (思考 ${u.reasoning_tokens})` : ""}`,
    metricTps: "输出 tok/s",
    metricTpsTitle: "单路有效生成速率（输出 tokens ÷ 有效生成耗时，并行采样不叠加）",
    metricTpsLegacyTitle: "历史记录估算值（旧结果无单样本生成耗时，按并行样本数回算）",
    metricTpsLegacySub: "回算",
    metricOutputTokens: "输出 tokens",
    metricTokensSub: (u) => `${(u.input_tokens ?? 0).toLocaleString("zh-CN")} in${u.reasoning_tokens ? ` · ${u.reasoning_tokens.toLocaleString("zh-CN")} 思考` : ""}`,
    metricElapsed: "总耗时",
    metricTtfbSub: (ms) => `TTFB ${ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`}`,
    metricSamples: "有效样本",
    metricSamplesCal: "校准",
    metricSamplesRaw: "评分",
    metricSamplesPartial: "部分",
    metricCheckedAt: "检测时间",
    genDuration: "生成耗时 / tok/s",
    httpStatus: "HTTP",
    serviceTier: "service_tier",
    checkedAt: "时间",
    sampleErrors: "未完成采样",
    technicalDetails: "技术详情",
    rawHeadersToggle: (n) => `原始响应头（${n}）`,
    noHeaders: "无响应头。",
    detailsLink: "请求明细 ↗",
    emptyAccounts: "尚未配置 Codex 账号。",
    emptyFiltered: "没有符合筛选条件的账号。",
    doneNotice: (n, aborted) => aborted ? `已停止，完成 ${n} 个账号。` : `已完成 ${n} 个账号检测。`,
    deletedNotice: (name) => `已删除 ${name} 的检测结果。`,
    clearedNotice: (n) => `已清空 ${n} 条记录。`,
    loading: "加载中…",
    uncheckPrompt: "等待检测",
    uncheckHint: "点击检测后，候选模型与指标将显示在这里。",
    errorTitle: "本次检测未完成",
  },
  en: {
    title: "Codex Routing Check",
    bankBadge: (b) => `Offline · ${b.modelCount} models`,
    bankTitle: (b) => `Local offline fingerprint bank (lmfpd-sdk) · built ${b.builtAt || "unknown"}`,
    modeLabel: "Mode",
    modeFingerprint: "Fingerprint + Protocol",
    modeProtocol: "Protocol Only",
    modelLabel: "Model",
    effortLabel: "Effort",
    accountLabel: "Scope",
    allAccounts: "All accounts",
    parallelLabel: "Parallel",
    runAll: "Run Check",
    runOne: "Check",
    stopRun: "Stop",
    recheck: "Re-check",
    deleteResult: "Delete",
    deleteResultTitle: "Delete routing check result for this account",
    clearAll: "Clear",
    clearConfirmTitle: "Clear Routing Check Results",
    clearConfirmMsg: "Deletes all saved routing check results. Account settings, quotas, and Pelican tests are untouched.",
    clearConfirmBtn: "Clear",
    cancel: "Cancel",
    summaryTotal: "Total",
    summaryMatched: "Verified",
    summaryNoSb: "No Safety Buffering",
    summaryMismatch: "Mismatch",
    summaryIncomplete: "Incomplete",
    summaryError: "Failed",
    searchPlaceholder: "Search account, model, request_id…",
    filterAll: "All statuses",
    filterUnchecked: "Unchecked",
    enabled: "Enabled",
    disabled: "Disabled",
    verdicts: {
      matched: "Verified",
      no_safety_buffering: "No Safety Buffering",
      model_mismatch: "Mismatch",
      incomplete: "Incomplete",
      error: "Failed",
      unchecked: "Unchecked",
    },
    calibratedTag: (used, total) => `${used}/${total} cal.`,
    partialTag: (used, total) => `${used}/${total} raw`,
    moreCandidates: (n) => `${n} more candidates`,
    requestedTag: "Req",
    scoreLabel: (s) => `${s.toFixed(2)}`,
    absent: "Absent",
    headerModel: "openai-model",
    sseModel: "SSE model",
    turnState: "x-codex-turn-state",
    turnStateMeta: (ts) => `${ts.length} chars${ts.decodedBytes != null ? ` · ${ts.decodedBytes} B` : ""}${ts.looksBase64 ? " · base64" : ""}${ts.prefix ? ` · ${ts.prefix}…` : ""}`,
    safetyBuffering: "Safety Buffering",
    sbHeaderEnabled: "enabled",
    sbHeaderFaster: "faster",
    sbSse: "sse",
    sbPresent: "Safety buffering signal present",
    sbAbsent: "Safety buffering signal absent",
    protocolOnlyLabel: "Protocol only",
    protocolOnlyShort: "Protocol",
    protocolOnlyHint: "Checked response headers and SSE model",
    requestId: "request_id",
    cfRay: "CF-Ray",
    planLimit: "Plan / Limit",
    latency: "TTFB / Total",
    usage: "Tokens",
    usageMeta: (u) => `${u.input_tokens ?? 0} in / ${u.output_tokens ?? 0} out${u.reasoning_tokens ? ` (${u.reasoning_tokens} reasoning)` : ""}`,
    metricTps: "Output tok/s",
    metricTpsTitle: "Per-stream output tokens per effective generation second",
    metricTpsLegacyTitle: "Estimated from legacy record (no per-sample duration stored)",
    metricTpsLegacySub: "est.",
    metricOutputTokens: "Output tokens",
    metricTokensSub: (u) => `${(u.input_tokens ?? 0).toLocaleString("en-US")} in${u.reasoning_tokens ? ` · ${u.reasoning_tokens.toLocaleString("en-US")} reason` : ""}`,
    metricElapsed: "Total time",
    metricTtfbSub: (ms) => `TTFB ${ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`}`,
    metricSamples: "Samples",
    metricSamplesCal: "cal.",
    metricSamplesRaw: "raw",
    metricSamplesPartial: "partial",
    metricCheckedAt: "Checked",
    genDuration: "Gen time / tok/s",
    httpStatus: "HTTP",
    serviceTier: "service_tier",
    checkedAt: "Time",
    sampleErrors: "Failed samples",
    technicalDetails: "Technical Details",
    rawHeadersToggle: (n) => `Raw headers (${n})`,
    noHeaders: "No headers captured.",
    detailsLink: "Details ↗",
    emptyAccounts: "No Codex accounts configured.",
    emptyFiltered: "No matching accounts.",
    doneNotice: (n, aborted) => aborted ? `Stopped. Completed ${n}.` : `Checked ${n} account(s).`,
    deletedNotice: (name) => `Deleted routing check result for ${name}.`,
    clearedNotice: (n) => `Cleared ${n} record(s).`,
    loading: "Loading…",
    uncheckPrompt: "Not checked",
    uncheckHint: "Run a check to view candidate probabilities and metrics here.",
    errorTitle: "Check failed",
  },
};

const VERDICT_STYLES = {
  matched: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/20",
  no_safety_buffering: "bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/25",
  model_mismatch: "bg-red-500/10 text-red-700 dark:text-red-300 border-red-500/25",
  incomplete: "bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/25",
  error: "bg-red-500/10 text-red-700 dark:text-red-300 border-red-500/25",
  unchecked: "bg-surface-2 text-text-muted border-border",
};

function useLocaleCopy() {
  const [locale, setLocale] = useState("zh-CN");
  useEffect(() => {
    setLocale(getPreferredLocale());
    return onLocaleChange(() => setLocale(getPreferredLocale()));
  }, []);
  return { locale, t: locale === "en" ? COPY.en : COPY["zh-CN"] };
}

function formatMs(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}

function formatElapsed(ms, locale) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  const isEn = locale === "en";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} ${isEn ? "s" : "秒"}`;
  const m = Math.floor(ms / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return isEn ? `${m}m ${s}s` : `${m} 分 ${s} 秒`;
}

function formatNumber(value, locale) {
  return typeof value === "number" && Number.isFinite(value)
    ? value.toLocaleString(locale === "en" ? "en-US" : "zh-CN")
    : "—";
}

function formatCheckedAtCompact(iso, locale) {
  if (!iso) return { time: "—", date: null, full: undefined };
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { time: "—", date: null, full: undefined };
  const loc = locale === "en" ? "en-US" : "zh-CN";
  const pad = (n) => String(n).padStart(2, "0");
  return {
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
    date: `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`,
    full: d.toLocaleString(loc, { hour12: false }),
  };
}

function Metric({ label, children, sub = null, title = undefined, danger = false, compact = false }) {
  return (
    <div className="min-w-0" title={title}>
      <dt className="truncate text-[11px] text-text-muted">{label}</dt>
      <dd className={`mt-1 truncate ${compact ? "text-sm" : "text-base"} font-semibold tabular-nums ${danger ? "text-red-600 dark:text-red-400" : "text-text-main"}`}>
        {children}
      </dd>
      {sub && <dd className="mt-0.5 truncate text-[10px] leading-tight text-text-muted tabular-nums">{sub}</dd>}
    </div>
  );
}

function FieldRow({ label, children, mono = true, breakAll = false }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-medium text-text-muted">{label}</dt>
      <dd className={`mt-0.5 ${breakAll ? "break-all" : "break-words"} text-xs text-text-main ${mono ? "font-mono" : ""}`}>{children}</dd>
    </div>
  );
}

function CandidateBar({ item, index, maxScore, calibrated, requestedModel, isTopMismatch, t }) {
  const pct = calibrated && typeof item.probability === "number"
    ? item.probability * 100
    : maxScore > 0 && typeof item.score === "number"
      ? Math.max(0, (item.score / maxScore) * 100)
      : 0;
  const width = Math.min(100, Math.max(pct > 0 ? 1.5 : 0, pct));
  const isRequested = item.model === requestedModel;
  const isTop = index === 0;
  const barColor = isTop
    ? (isTopMismatch ? "bg-red-500" : "bg-emerald-500")
    : isRequested
      ? "bg-primary/60"
      : "bg-slate-400/50 dark:bg-slate-500/50";

  return (
    <div className="flex items-center gap-2 text-xs">
      <span className="w-3.5 shrink-0 text-right font-mono text-[10px] text-text-muted">{index + 1}</span>
      <div className="min-w-0 flex-1">
        <div className="mb-0.5 flex items-center justify-between gap-2">
          <span className={`truncate font-mono text-[11px] ${isTop ? (isTopMismatch ? "font-semibold text-red-700 dark:text-red-300" : "font-semibold text-emerald-700 dark:text-emerald-300") : "text-text-main"}`}>
            {item.displayName || item.model}
            {isRequested && (
              <span className="ml-1 rounded bg-primary/10 px-1 py-px font-sans text-[10px] font-medium text-primary">
                {t.requestedTag}
              </span>
            )}
          </span>
          <span className="shrink-0 font-mono text-[11px] tabular-nums text-text-muted">
            {calibrated && typeof item.probability === "number"
              ? `${(item.probability * 100).toFixed(2)}%`
              : typeof item.score === "number"
                ? t.scoreLabel(item.score)
                : "—"}
          </span>
        </div>
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface">
          <div className={`h-full rounded-full ${barColor}`} style={{ width: `${width}%` }} />
        </div>
      </div>
    </div>
  );
}

function RoutingCard({ account, busy, deleting, t, locale, onCheck, onDelete }) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const result = account.result;
  const verdict = result?.verdict || "unchecked";
  const verdictStyle = VERDICT_STYLES[verdict] || VERDICT_STYLES.unchecked;
  const rawHeaderEntries = result?.rawHeaders ? Object.entries(result.rawHeaders) : [];
  const mismatch = verdict === "model_mismatch";
  const fp = result?.fingerprint || null;
  const candidates = Array.isArray(fp?.candidates) ? fp.candidates : [];
  const calibrated = fp?.probabilityStatus === "reference_calibrated" && fp?.probability != null;
  const top5 = candidates.slice(0, 5);
  const rest = candidates.slice(5);
  const maxScore = candidates[0]?.score || 1;
  const requestedModel = result?.expectedModel || result?.requestedModel || "";
  const effortMap = EFFORT_LABELS[locale === "en" ? "en" : "zh-CN"];
  const hasSafetySignal = Boolean(
    result && (
      result.safetyBufferingEnabled != null ||
      result.safetyBufferingFasterModel != null ||
      result.sseSafetyBuffering != null
    )
  );
  const isProtocolOnly = result?.probeMode === "protocol";
  const fatalOnlyError = Boolean(result?.error && top5.length === 0 && !result.actualModel);
  const tokPerSec = result ? resolveCodexOutputTokPerSec(result) : null;
  const isLegacyTpsEstimate = Boolean(
    result && tokPerSec !== null && (
      result.outputTokPerSecEstimated === true ||
      typeof result.outputTokPerSec !== "number" ||
      !Number.isFinite(result.outputTokPerSec)
    )
  );
  const compactStat = fp?.prediction
    ? calibrated
      ? `${(fp.probability * 100).toFixed(2)}%`
      : fp.rankingScore != null
        ? `${fp.usedOutputs}/${fp.expectedOutputs} · ${t.scoreLabel(fp.rankingScore)}`
        : `${fp.usedOutputs}/${fp.expectedOutputs}`
    : null;
  const checkedCompact = formatCheckedAtCompact(result?.checkedAt, locale);

  let sampleValue = "—";
  let sampleSub = null;
  let sampleDanger = false;
  if (result) {
    if (isProtocolOnly) {
      sampleValue = typeof result.status === "number" ? `HTTP ${result.status}` : t.protocolOnlyShort;
      sampleSub = typeof result.status === "number" ? t.protocolOnlyShort : null;
      sampleDanger = typeof result.status === "number" ? result.status < 200 || result.status >= 300 : verdict === "error";
    } else if (fp?.expectedOutputs > 0) {
      const used = fp.usedOutputs ?? 0;
      sampleValue = `${used}/${fp.expectedOutputs}`;
      sampleSub = calibrated ? t.metricSamplesCal : used < fp.expectedOutputs ? t.metricSamplesPartial : t.metricSamplesRaw;
      sampleDanger = used === 0;
    } else if (typeof result.totalSamples === "number" && result.totalSamples > 0) {
      const ok = result.okSamples ?? 0;
      sampleValue = `${ok}/${result.totalSamples}`;
      sampleDanger = ok === 0;
    }
  }

  return (
    <article data-routing-card={account.id} data-verdict={verdict} className={`${panel} flex min-w-0 flex-col overflow-hidden`}>
      {/* 1. Header (aligned with Pelican AccountCard) */}
      <div className="flex items-start justify-between gap-3 p-4">
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold text-text-main" title={account.email || account.name}>
            {account.name}
          </h2>
          <p className="mt-1 truncate text-xs font-medium text-text-muted" title={account.id}>
            Codex · {account.email && account.email !== account.name ? account.email : account.id.slice(0, 8)}
          </p>
          {result && requestedModel && (
            <p className="mt-1 break-all text-sm font-medium text-primary">
              {requestedModel} · {effortMap[result.effort] || result.effort || "—"}
            </p>
          )}
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${account.enabled ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "bg-surface-2 text-text-muted"}`}>
              {account.enabled ? t.enabled : t.disabled}
            </span>
            <AccountPlanBadge connection={account} locale={locale} />
            <AccountQualityBadge connection={account} />
          </div>
        </div>
        <span className={`shrink-0 rounded-full border px-2.5 py-1 text-xs font-medium ${verdictStyle}`}>
          {t.verdicts[verdict] || verdict}
        </span>
      </div>

      {/* 2. Center Canvas (replaces Pelican SVG slot with model comparison + candidate percentage bars) */}
      <div className="flex min-h-[14.5rem] flex-1 flex-col border-y border-border bg-surface-2/60 p-4">
        {!result ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 py-6 text-center">
            <span className="material-symbols-outlined text-[34px] text-text-muted">query_stats</span>
            <p className="text-sm font-medium text-text-main">{t.uncheckPrompt}</p>
            <p className="text-xs text-text-muted">{t.uncheckHint}</p>
          </div>
        ) : fatalOnlyError ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 py-6 text-center">
            <span className="material-symbols-outlined text-[34px] text-red-500">error_outline</span>
            <p className="text-sm font-medium text-text-main">{t.errorTitle}</p>
            <p role="alert" className="max-h-24 max-w-full overflow-auto whitespace-pre-wrap break-words text-xs leading-5 text-red-600 dark:text-red-400">
              {result.error}
            </p>
          </div>
        ) : (
          <div className="flex flex-1 flex-col gap-3">
            {result.error && (
              <p role="alert" className="rounded-lg border border-red-500/20 bg-red-500/5 px-2.5 py-1.5 text-xs text-red-700 dark:text-red-300 break-words">
                {result.error}
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface px-3 py-2">
              <div className="flex flex-wrap items-center gap-1.5 font-mono text-xs sm:text-sm">
                <span className="text-text-main">{requestedModel || "—"}</span>
                <span className="text-text-muted">→</span>
                <span className={`rounded border px-1.5 py-0.5 font-semibold ${
                  mismatch
                    ? "border-red-500/35 bg-red-500/10 text-red-700 dark:text-red-300"
                    : result.actualModel
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                      : "border-border bg-surface-2 text-text-muted"
                }`}>
                  {result.actualModel || t.absent}
                </span>
                {compactStat && (
                  <span className={`rounded-full px-2 py-0.5 font-sans text-[11px] font-medium tabular-nums ${
                    mismatch
                      ? "bg-red-500/10 text-red-700 dark:text-red-300"
                      : "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  }`}>
                    {compactStat}
                  </span>
                )}
              </div>
              {fp?.prediction ? (
                <span className="rounded border border-border-subtle bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium text-text-muted">
                  {calibrated ? t.calibratedTag(fp.usedOutputs, fp.expectedOutputs) : t.partialTag(fp.usedOutputs, fp.expectedOutputs)}
                </span>
              ) : isProtocolOnly ? (
                <span className="rounded border border-border-subtle bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium text-text-muted">
                  {t.protocolOnlyLabel}
                </span>
              ) : null}
            </div>

            {top5.length > 0 ? (
              <div className="space-y-1.5" data-fingerprint-probs>
                {top5.map((item, idx) => (
                  <CandidateBar
                    key={item.model}
                    item={item}
                    index={idx}
                    maxScore={maxScore}
                    calibrated={calibrated}
                    requestedModel={requestedModel}
                    isTopMismatch={mismatch}
                    t={t}
                  />
                ))}
                {rest.length > 0 && (
                  <details className="pt-0.5">
                    <summary className="cursor-pointer select-none text-[11px] font-medium text-primary hover:underline">
                      {t.moreCandidates(rest.length)}
                    </summary>
                    <div className="mt-1.5 max-h-48 space-y-1 overflow-auto rounded-lg border border-border bg-surface p-2">
                      {rest.map((item, idx) => (
                        <div key={item.model} className="flex items-center justify-between gap-2 font-mono text-[11px]">
                          <span className="truncate text-text-main">
                            <span className="mr-1.5 text-text-muted">{idx + 6}.</span>
                            {item.displayName || item.model}
                            {item.model === requestedModel && (
                              <span className="ml-1 rounded bg-primary/10 px-1 py-px font-sans text-[10px] text-primary">
                                {t.requestedTag}
                              </span>
                            )}
                          </span>
                          <span className="shrink-0 tabular-nums text-text-muted">
                            {calibrated && typeof item.probability === "number"
                              ? `${(item.probability * 100).toFixed(2)}%`
                              : typeof item.score === "number"
                                ? t.scoreLabel(item.score)
                                : "—"}
                          </span>
                        </div>
                      ))}
                    </div>
                  </details>
                )}
              </div>
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 py-4 text-center">
                <span className={`material-symbols-outlined text-[28px] ${
                  hasSafetySignal ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400"
                }`}>
                  {hasSafetySignal ? "verified_user" : "warning"}
                </span>
                <p className="text-xs font-medium text-text-main">
                  {hasSafetySignal ? t.sbPresent : t.sbAbsent}
                </p>
                {isProtocolOnly && <p className="text-[11px] text-text-muted">{t.protocolOnlyHint}</p>}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 3. Exposed Metrics Bar + Actions (aligned with Pelican AccountCard) */}
      <div className="p-4">
        <dl className="grid grid-cols-3 gap-3 sm:grid-cols-5 sm:gap-2" data-routing-metrics>
          <Metric
            label={t.metricTps}
            title={isLegacyTpsEstimate ? t.metricTpsLegacyTitle : t.metricTpsTitle}
            sub={isLegacyTpsEstimate ? t.metricTpsLegacySub : null}
          >
            {tokPerSec !== null ? tokPerSec.toFixed(1) : "—"}
          </Metric>
          <Metric
            label={t.metricOutputTokens}
            title={result?.usage ? t.usageMeta(result.usage) : undefined}
            sub={result?.usage ? t.metricTokensSub(result.usage) : null}
          >
            {formatNumber(result?.usage?.output_tokens, locale)}
          </Metric>
          <Metric
            label={t.metricElapsed}
            title={result ? `${formatMs(result.ttfbMs)} / ${formatMs(result.elapsedMs)}` : undefined}
            sub={result && typeof result.ttfbMs === "number" ? t.metricTtfbSub(result.ttfbMs) : null}
          >
            {formatElapsed(result?.elapsedMs, locale)}
          </Metric>
          <Metric label={t.metricSamples} danger={sampleDanger} sub={sampleSub}>
            {sampleValue}
          </Metric>
          <Metric label={t.metricCheckedAt} title={checkedCompact.full} sub={checkedCompact.date} compact>
            {checkedCompact.time}
          </Metric>
        </dl>

        {/* 4. Footer Actions */}
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            icon="play_arrow"
            disabled={busy}
            onClick={() => onCheck([account.id])}
          >
            {result ? t.recheck : t.runOne}
          </Button>
          {result && (
            <Button
              size="sm"
              variant="ghost"
              aria-expanded={detailsOpen}
              onClick={() => setDetailsOpen((open) => !open)}
            >
              <span className="inline-flex items-center gap-0.5">
                <span className={`material-symbols-outlined text-[16px] transition-transform ${detailsOpen ? "rotate-90" : ""}`}>chevron_right</span>
                {t.technicalDetails}
              </span>
            </Button>
          )}
          {result && (
            <Button
              size="sm"
              variant="ghost"
              icon="delete_outline"
              disabled={busy || deleting}
              title={t.deleteResultTitle}
              aria-label={`${t.deleteResult} ${account.name}`}
              onClick={() => onDelete(account)}
            >
              {t.deleteResult}
            </Button>
          )}
          <Link
            className="ml-auto py-1 text-xs font-medium text-primary hover:underline"
            href={`/dashboard/diagnostics?focusConnectionId=${encodeURIComponent(account.id)}`}
          >
            {t.detailsLink}
          </Link>
        </div>

        {/* 5. Collapsible Technical Details (default collapsed) */}
        {result && detailsOpen && (
          <div data-routing-tech-details className="mt-3 space-y-3 rounded-xl border border-border bg-surface-2/60 p-3">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 sm:grid-cols-3">
              <FieldRow label={t.headerModel}>{result.headerModel || t.absent}</FieldRow>
              <FieldRow label={t.sseModel}>{result.sseModels?.length ? result.sseModels.join(", ") : t.absent}</FieldRow>
              <FieldRow label={t.safetyBuffering}>
                {hasSafetySignal ? (
                  <span className="flex flex-col gap-0.5">
                    <span>{t.sbHeaderEnabled}: {result.safetyBufferingEnabled ?? t.absent}</span>
                    <span>{t.sbHeaderFaster}: {result.safetyBufferingFasterModel ?? t.absent}</span>
                    <span>{t.sbSse}: {result.sseSafetyBuffering === null || result.sseSafetyBuffering === undefined ? t.absent : String(result.sseSafetyBuffering)}</span>
                  </span>
                ) : (
                  <span className="text-amber-700 dark:text-amber-300">{t.absent}</span>
                )}
              </FieldRow>
              <FieldRow label={t.turnState}>
                {result.turnState?.present ? t.turnStateMeta(result.turnState) : t.absent}
              </FieldRow>
              <FieldRow label={t.latency}>{formatMs(result.ttfbMs)} / {formatMs(result.elapsedMs)}</FieldRow>
              <FieldRow label={t.genDuration}>
                {`${formatMs(result.generationMs)} / ${tokPerSec !== null ? `${tokPerSec.toFixed(1)} tok/s` : "—"}`}
              </FieldRow>
              {result.usage && (
                <FieldRow label={t.usage} mono={false}>{t.usageMeta(result.usage)}</FieldRow>
              )}
              <FieldRow label={t.requestId} breakAll>{result.requestId || "—"}</FieldRow>
              <FieldRow label={t.cfRay}>{result.cfRay ? `${result.cfRay}${result.cfPop ? ` (${result.cfPop})` : ""}` : "—"}</FieldRow>
              <FieldRow label={t.planLimit}>{result.planType || result.activeLimit ? `${result.planType || "—"} / ${result.activeLimit || "—"}` : "—"}</FieldRow>
              <FieldRow label={t.httpStatus}>{result.status ?? "—"}</FieldRow>
              <FieldRow label={t.serviceTier}>{result.serviceTier || "—"}</FieldRow>
              <FieldRow label={t.checkedAt} mono={false}>{checkedCompact.full || "—"}</FieldRow>
              {result.sampleErrors?.length > 0 && (
                <FieldRow label={t.sampleErrors} mono={false}>
                  <span className="text-amber-700 dark:text-amber-300">{result.sampleErrors.length} ({[...new Set(result.sampleErrors)].join("; ")})</span>
                </FieldRow>
              )}
            </dl>

            <details className="rounded-lg border border-border-subtle bg-surface">
              <summary className="cursor-pointer select-none px-2.5 py-1.5 text-[11px] font-medium text-text-muted hover:text-text-main">
                {t.rawHeadersToggle(rawHeaderEntries.length)}
              </summary>
              <div className="max-h-52 overflow-auto border-t border-border-subtle px-2.5 py-1.5">
                {rawHeaderEntries.length === 0 ? (
                  <p className="text-[11px] text-text-muted">{t.noHeaders}</p>
                ) : (
                  <dl className="divide-y divide-border-subtle font-mono text-[11px]">
                    {rawHeaderEntries.map(([k, v]) => (
                      <div key={k} className="grid grid-cols-1 gap-x-3 gap-y-0.5 py-1 sm:grid-cols-[minmax(0,44%)_minmax(0,1fr)]">
                        <dt className="break-words font-semibold text-text-muted [overflow-wrap:anywhere]">{k}</dt>
                        <dd className="break-words text-text-main [overflow-wrap:anywhere]">{v}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </div>
            </details>
          </div>
        )}
      </div>
    </article>
  );
}

export default function CodexRoutingCheckPanel() {
  const { locale, t } = useLocaleCopy();
  const [data, setData] = useState(null);
  const [probeMode, setProbeMode] = useState("fingerprint");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("low");
  const [targetId, setTargetId] = useState("");
  const [parallel, setParallel] = useState(3);
  const [search, setSearch] = useState("");
  const [verdictFilter, setVerdictFilter] = useState("all");
  const [running, setRunning] = useState(false);
  const [deletingId, setDeletingId] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const mounted = useRef(true);

  const load = useCallback(async (discoverModels = false) => {
    try {
      const res = await fetch(`/api/codex-routing-check${discoverModels ? "?refreshModels=1" : ""}`, { cache: "no-store" });
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.error || "Failed to load routing checks.");
      if (!mounted.current) return;
      setData(payload);
      setModel((prev) => prev || payload.defaultModel || payload.models?.[0]?.id || "gpt-6.3-astra");
    } catch (cause) {
      if (mounted.current) setError(cause.message);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    load(false);
    return () => { mounted.current = false; };
  }, [load]);

  const accounts = data?.accounts || [];
  const modelOptions = useMemo(() => {
    const list = data?.models || [];
    if (model && !list.some((m) => m.id === model)) return [{ id: model, name: model, efforts: ["low", "medium", "high"] }, ...list];
    return list.length ? list : [{ id: "gpt-6.3-astra", name: "gpt-6.3-astra", efforts: ["low", "medium", "high"] }];
  }, [data, model]);

  const selectedModelMeta = modelOptions.find((m) => m.id === model);
  const effortOptions = selectedModelMeta?.efforts?.length ? selectedModelMeta.efforts : ["low", "medium", "high"];

  const counts = useMemo(() => {
    const c = { total: accounts.length, checked: 0, matched: 0, no_safety_buffering: 0, model_mismatch: 0, incomplete: 0, error: 0 };
    for (const acc of accounts) {
      const v = acc.result?.verdict;
      if (!v) continue;
      c.checked++;
      if (v in c) c[v]++;
    }
    return c;
  }, [accounts]);

  const visibleAccounts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return accounts.filter((acc) => {
      const v = acc.result?.verdict || "unchecked";
      if (verdictFilter !== "all" && v !== verdictFilter) return false;
      if (!q) return true;
      const haystack = [
        acc.name,
        acc.email,
        acc.id,
        acc.qualityLabel,
        acc.result?.actualModel,
        acc.result?.requestedModel,
        acc.result?.fingerprint?.prediction,
        acc.result?.requestId,
        acc.result?.cfRay,
      ].filter(Boolean).join(" ").toLowerCase();
      return haystack.includes(q);
    });
  }, [accounts, search, verdictFilter]);

  async function runCheck(ids = null) {
    setRunning(true);
    setError("");
    setNotice("");
    try {
      const body = {
        model: model || "gpt-6.3-astra",
        effort,
        fingerprint: probeMode === "fingerprint",
        parallel: Math.max(1, Math.min(10, Number(parallel) || 3)),
        ...(ids ? { ids } : targetId ? { ids: [targetId] } : { all: true }),
      };
      const res = await fetch("/api/codex-routing-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.error || "Routing check failed.");
      setNotice(t.doneNotice(payload.count || 0, payload.aborted === true));
      await load(false);
    } catch (cause) {
      setError(cause.message);
    } finally {
      setRunning(false);
    }
  }

  async function stopCheck() {
    try {
      await fetch("/api/codex-routing-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "stop" }),
      });
    } catch { /* best effort stop */ }
  }

  async function deleteOne(account) {
    if (!account?.id || deletingId || running) return;
    setDeletingId(account.id);
    setError("");
    setNotice("");
    try {
      const res = await fetch("/api/codex-routing-check", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: account.id }),
      });
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.error || "Delete failed.");
      setNotice(t.deletedNotice(account.name));
      await load(false);
    } catch (cause) {
      setError(cause.message);
    } finally {
      setDeletingId(null);
    }
  }

  async function clearAll() {
    setConfirmClear(false);
    setError("");
    setNotice("");
    try {
      const res = await fetch("/api/codex-routing-check", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ all: true }),
      });
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.error || "Clear failed.");
      setNotice(t.clearedNotice(payload.deleted || 0));
      await load(false);
    } catch (cause) {
      setError(cause.message);
    }
  }

  const bank = data?.fingerprintBank;

  return (
    <div data-i18n-skip data-codex-routing-panel className="flex min-w-0 flex-col gap-4 text-text-main">
      {/* Slim single-row header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold tracking-tight">{t.title}</h1>
        {bank?.available && (
          <span title={t.bankTitle(bank)} className="rounded-full border border-border bg-surface px-2.5 py-1 text-xs text-text-muted">
            {t.bankBadge(bank)}
          </span>
        )}
      </div>

      {/* Slim single-row control bar */}
      <section className={`${panel} p-3.5`} aria-label={t.title}>
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1.15fr)_minmax(0,0.7fr)_minmax(0,1.15fr)_72px_auto] lg:items-end">
          <label className="flex min-w-0 flex-col gap-1 text-[11px] text-text-muted">
            {t.modeLabel}
            <select aria-label={t.modeLabel} className={control} value={probeMode} disabled={running} onChange={(e) => setProbeMode(e.target.value)}>
              <option value="fingerprint">{t.modeFingerprint}</option>
              <option value="protocol">{t.modeProtocol}</option>
            </select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-[11px] text-text-muted">
            {t.modelLabel}
            <select aria-label={t.modelLabel} className={control} value={model} disabled={running} onChange={(e) => setModel(e.target.value)}>
              {modelOptions.map((item) => (
                <option key={item.id} value={item.id}>{item.id}</option>
              ))}
            </select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-[11px] text-text-muted">
            {t.effortLabel}
            <select aria-label={t.effortLabel} className={control} value={effort} disabled={running} onChange={(e) => setEffort(e.target.value)}>
              {effortOptions.map((level) => (
                <option key={level} value={level}>{level}</option>
              ))}
            </select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-[11px] text-text-muted">
            {t.accountLabel}
            <select aria-label={t.accountLabel} className={control} value={targetId} disabled={running} onChange={(e) => setTargetId(e.target.value)}>
              <option value="">{t.allAccounts} ({accounts.length})</option>
              {accounts.map((acc) => (
                <option key={acc.id} value={acc.id}>{acc.name}</option>
              ))}
            </select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-[11px] text-text-muted">
            {t.parallelLabel}
            <input
              aria-label={t.parallelLabel}
              type="number"
              min={1}
              max={10}
              step={1}
              value={parallel}
              disabled={running}
              onChange={(e) => setParallel(e.target.value)}
              className={control}
            />
          </label>
          <div className="col-span-2 flex items-center gap-2 sm:col-span-1 lg:col-span-1">
            <Button
              size="md"
              icon="query_stats"
              loading={running}
              disabled={running || accounts.length === 0 || !model}
              onClick={() => runCheck(null)}
              className="w-full lg:w-auto"
            >
              {targetId ? t.runOne : t.runAll}
            </Button>
            {running && (
              <Button size="md" variant="danger" icon="stop" onClick={stopCheck}>
                {t.stopRun}
              </Button>
            )}
          </div>
        </div>
      </section>

      {error && (
        <p role="alert" className="rounded-xl border border-red-500/20 bg-red-500/5 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300">{error}</p>
      )}
      {notice && (
        <p role="status" className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 px-3.5 py-2 text-xs text-emerald-700 dark:text-emerald-300">{notice}</p>
      )}

      {/* Compact stats + filter bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="flex flex-wrap gap-x-3.5 gap-y-1 text-xs" aria-live="polite">
          <span className="text-text-muted">{t.summaryTotal} <b className="text-text-main">{counts.total}</b></span>
          <span className="text-emerald-700 dark:text-emerald-400">{t.summaryMatched} <b>{counts.matched}</b></span>
          <span className="text-amber-700 dark:text-amber-300">{t.summaryNoSb} <b>{counts.no_safety_buffering}</b></span>
          <span className="text-red-600 dark:text-red-400">{t.summaryMismatch} <b>{counts.model_mismatch}</b></span>
          <span className="text-amber-700 dark:text-amber-300">{t.summaryIncomplete} <b>{counts.incomplete}</b></span>
          <span className="text-red-600 dark:text-red-400">{t.summaryError} <b>{counts.error}</b></span>
        </p>

        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <input
            aria-label={t.searchPlaceholder}
            className={`${control} sm:!w-64`}
            placeholder={t.searchPlaceholder}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select
            aria-label={t.filterAll}
            className={`${control} sm:!w-40`}
            value={verdictFilter}
            onChange={(e) => setVerdictFilter(e.target.value)}
          >
            <option value="all">{t.filterAll}</option>
            <option value="matched">{t.verdicts.matched}</option>
            <option value="no_safety_buffering">{t.verdicts.no_safety_buffering}</option>
            <option value="model_mismatch">{t.verdicts.model_mismatch}</option>
            <option value="incomplete">{t.verdicts.incomplete}</option>
            <option value="error">{t.verdicts.error}</option>
            <option value="unchecked">{t.filterUnchecked}</option>
          </select>
          <Button
            size="sm"
            variant="ghost"
            disabled={running || counts.checked === 0}
            onClick={() => setConfirmClear(true)}
          >
            {t.clearAll}
          </Button>
        </div>
      </div>

      {!data ? (
        <div role="status" className={`${panel} p-8 text-center text-sm text-text-muted`}>{t.loading}</div>
      ) : visibleAccounts.length === 0 ? (
        <div className={`${panel} p-8 text-center text-sm text-text-muted`}>
          {accounts.length === 0 ? t.emptyAccounts : t.emptyFiltered}
        </div>
      ) : (
        <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-2">
          {visibleAccounts.map((account) => (
            <RoutingCard
              key={account.id}
              account={account}
              busy={running}
              deleting={deletingId === account.id}
              t={t}
              locale={locale}
              onCheck={runCheck}
              onDelete={deleteOne}
            />
          ))}
        </div>
      )}

      <ConfirmModal
        isOpen={confirmClear}
        onClose={() => setConfirmClear(false)}
        onConfirm={clearAll}
        title={t.clearConfirmTitle}
        message={t.clearConfirmMsg}
        confirmText={t.clearConfirmBtn}
        cancelText={t.cancel}
      />
    </div>
  );
}
