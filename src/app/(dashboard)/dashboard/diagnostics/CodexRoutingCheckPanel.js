"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import Button from "@/shared/components/Button";
import { ConfirmModal } from "@/shared/components/Modal";
import AccountQualityBadge from "@/shared/components/AccountQualityBadge";
import AccountPlanBadge from "@/shared/components/AccountPlanBadge";
import { resolveCodexOutputTokPerSec } from "@/shared/utils/codexRouting.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { getPreferredLocale } from "@/i18n/preference";
import { onLocaleChange } from "@/i18n/runtime";

const panel = "rounded-2xl border border-border bg-surface shadow-[var(--shadow-soft)]";
const control = "min-h-11 w-full rounded-lg border border-border bg-surface px-3 text-sm text-text-main outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50";

const EFFORT_LABELS = {
  "zh-CN": { none: "无", minimal: "极低", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高", ultra: "超高", persistent: "持续" },
  en: { none: "none", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max", ultra: "ultra", persistent: "persistent" },
};

const COPY = {
  "zh-CN": {
    title: "路由检测",
    subtitle: "统一指纹与协议核验，覆盖全部已配置供应商与账号（含禁用账号）。",
    bankBadge: (b) => `离线指纹库 ${b.modelCount} 模型`,
    bankTitle: (b) => `本地离线指纹库（lmfpd-sdk）· 构建于 ${b.builtAt || "未知"}`,
    configAria: "路由检测配置",
    modeLabel: "检测模式",
    modeFingerprint: "指纹 + 协议",
    modeProtocol: "仅协议头",
    providerLabel: "供应商",
    modelLabel: "模型",
    modelPlaceholder: "选择或输入模型 ID",
    modelRequiredHint: "请先选择或输入模型 ID。",
    effortLabel: "推理强度",
    effortDefault: "模型默认",
    accountLabel: "测试账号",
    allAccounts: "全部匹配账号",
    parallelLabel: "并发数",
    runAll: "一键测试所选模型",
    runOne: "测试此账号",
    stopRun: "停止检测",
    recheck: "重测此模型",
    checkOne: "检测",
    deleteResult: "删除结果",
    deleteResultTitle: "删除此账号的路由检测结果",
    deleteFiltered: (n) => `删除筛选结果（${n}）`,
    deleteFilteredTitle: "删除筛选结果",
    deleteFilteredMsg: (n, models) => `将永久删除当前筛选中的 ${n} 条路由检测结果${models ? `（涉及模型：${models}）` : ""}，不影响账号配置、额度或鹈鹕测试结果。此操作不可撤销。`,
    deleteFilteredConfirm: (n) => `删除 ${n} 条结果`,
    cancel: "取消",
    modelsLoading: "正在更新可用模型…",
    modelsError: (msg) => `模型列表更新失败：${msg}。已有检测结果仍可查看。`,
    selectionSummary: (accCount, provName, model) => `${accCount} 个匹配账号 · ${provName || "—"}${model ? ` / ${model}` : ""}`,
    summaryTotal: "全部结果",
    summaryMatched: "已验证",
    summaryNoSb: "无安全缓冲",
    summaryMismatch: "模型不一致",
    summaryIncomplete: "未获模型",
    summaryError: "失败",
    summaryUnchecked: "未检测",
    searchLabel: "搜索账号、供应商或模型",
    searchPlaceholder: "搜索账号、模型或 request_id…",
    filterProviderLabel: "筛选供应商",
    filterAllProviders: "全部供应商",
    filterModelLabel: "筛选模型",
    filterAllModels: "全部模型",
    filterResultLabel: "筛选测试结果",
    filterAll: "全部结果",
    filterDisabled: "禁用账号",
    filterUnchecked: "未检测",
    verdictNoSbFilter: "无安全缓冲（仅 Codex）",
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
    headerModel: "响应头模型",
    headerModelCodex: "openai-model",
    sseModel: "SSE / 响应体 model",
    protocolNoteLabel: "协议判定",
    protocolNoteNonCodex: "非 Codex 供应商，不检查 x-codex-safety-buffering / turn-state。",
    turnState: "x-codex-turn-state",
    turnStateMeta: (ts) => `${ts.length} 字符${ts.decodedBytes != null ? ` · ${ts.decodedBytes} B` : ""}${ts.looksBase64 ? " · base64" : ""}${ts.prefix ? ` · ${ts.prefix}…` : ""}`,
    safetyBuffering: "安全缓冲",
    sbHeaderEnabled: "enabled",
    sbHeaderFaster: "faster",
    sbSse: "sse",
    sbPresent: "已返回安全缓冲信号",
    sbAbsent: "未返回安全缓冲信号",
    nonCodexObserved: "已核验上游返回模型",
    nonCodexHint: "非 Codex 供应商不检测安全缓冲头",
    protocolOnlyLabel: "仅协议头",
    protocolOnlyShort: "协议",
    protocolOnlyHint: "已核验响应头与响应体模型",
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
    emptyAccounts: "尚未配置可用于测试的供应商账号。",
    emptyFiltered: "没有符合筛选条件的账号或检测结果。",
    doneNotice: (n, aborted) => aborted ? `已停止，完成 ${n} 个账号。` : `已完成 ${n} 个账号检测。`,
    deletedNotice: (name) => `已删除 ${name} 的检测结果。`,
    deletedBatchNotice: (n) => `已删除 ${n} 条检测结果。`,
    loading: "正在读取结果…",
    uncheckPrompt: "等待检测",
    uncheckHint: "点击检测后，候选模型概率与指标将显示在这里。",
    errorTitle: "本次检测未完成",
    ruleNote: "说明：所有供应商统一使用本地 90 模型离线指纹库（3 轮随机整数挑战）评估真实模型；仅 Codex 供应商判定 x-codex-safety-buffering-* 与 turn-state 协议头，其他供应商不误报“无安全缓冲”。",
  },
  en: {
    title: "Routing Check",
    subtitle: "Unified fingerprint and protocol verification across all configured providers and accounts (including disabled).",
    bankBadge: (b) => `Offline · ${b.modelCount} models`,
    bankTitle: (b) => `Local offline fingerprint bank (lmfpd-sdk) · built ${b.builtAt || "unknown"}`,
    configAria: "Routing check configuration",
    modeLabel: "Mode",
    modeFingerprint: "Fingerprint + Protocol",
    modeProtocol: "Protocol Only",
    providerLabel: "Provider",
    modelLabel: "Model",
    modelPlaceholder: "Select or enter model ID",
    modelRequiredHint: "Select or enter a model ID first.",
    effortLabel: "Reasoning effort",
    effortDefault: "Model default",
    accountLabel: "Account",
    allAccounts: "All matching accounts",
    parallelLabel: "Concurrency",
    runAll: "Check selected model",
    runOne: "Check this account",
    stopRun: "Stop",
    recheck: "Re-check model",
    checkOne: "Check",
    deleteResult: "Delete result",
    deleteResultTitle: "Delete routing check result for this account",
    deleteFiltered: (n) => `Delete filtered (${n})`,
    deleteFilteredTitle: "Delete Filtered Results",
    deleteFilteredMsg: (n, models) => `Permanently delete ${n} routing check result(s) matching the current filter${models ? ` (models: ${models})` : ""}. Account settings, quotas, and Pelican tests are untouched.`,
    deleteFilteredConfirm: (n) => `Delete ${n} result(s)`,
    cancel: "Cancel",
    modelsLoading: "Refreshing available models…",
    modelsError: (msg) => `Failed to refresh model list: ${msg}. Saved results remain viewable.`,
    selectionSummary: (accCount, provName, model) => `${accCount} matching account(s) · ${provName || "—"}${model ? ` / ${model}` : ""}`,
    summaryTotal: "Total",
    summaryMatched: "Verified",
    summaryNoSb: "No Safety Buffering",
    summaryMismatch: "Mismatch",
    summaryIncomplete: "Incomplete",
    summaryError: "Failed",
    summaryUnchecked: "Unchecked",
    searchLabel: "Search account, provider, or model",
    searchPlaceholder: "Search account, model, id…",
    filterProviderLabel: "Filter provider",
    filterAllProviders: "All providers",
    filterModelLabel: "Filter model",
    filterAllModels: "All models",
    filterResultLabel: "Filter result",
    filterAll: "All results",
    filterDisabled: "Disabled accounts",
    filterUnchecked: "Unchecked",
    verdictNoSbFilter: "No Safety Buffering (Codex)",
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
    headerModel: "Header model",
    headerModelCodex: "openai-model",
    sseModel: "SSE / body model",
    protocolNoteLabel: "Protocol check",
    protocolNoteNonCodex: "Non-Codex provider: x-codex-safety-buffering / turn-state headers are not required.",
    turnState: "x-codex-turn-state",
    turnStateMeta: (ts) => `${ts.length} chars${ts.decodedBytes != null ? ` · ${ts.decodedBytes} B` : ""}${ts.looksBase64 ? " · base64" : ""}${ts.prefix ? ` · ${ts.prefix}…` : ""}`,
    safetyBuffering: "Safety Buffering",
    sbHeaderEnabled: "enabled",
    sbHeaderFaster: "faster",
    sbSse: "sse",
    sbPresent: "Safety buffering signal present",
    sbAbsent: "Safety buffering signal absent",
    nonCodexObserved: "Upstream model observed",
    nonCodexHint: "Safety buffering headers are checked for Codex only",
    protocolOnlyLabel: "Protocol only",
    protocolOnlyShort: "Protocol",
    protocolOnlyHint: "Checked response headers and response model",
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
    emptyAccounts: "No provider accounts configured for testing.",
    emptyFiltered: "No matching accounts or routing check results.",
    doneNotice: (n, aborted) => aborted ? `Stopped. Completed ${n}.` : `Checked ${n} account(s).`,
    deletedNotice: (name) => `Deleted routing check result for ${name}.`,
    deletedBatchNotice: (n) => `Deleted ${n} routing check result(s).`,
    loading: "Loading…",
    uncheckPrompt: "Not checked",
    uncheckHint: "Run a check to view candidate probabilities and metrics here.",
    errorTitle: "Check failed",
    ruleNote: "Note: All providers run the same local 90-model offline fingerprint bank (3 numeric challenges). Only Codex accounts are evaluated for x-codex-safety-buffering-* and turn-state headers; non-Codex providers are never flagged for lacking safety buffering.",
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

function RoutingCard({ account, busy, deleting, t, locale, onCheckAccount, onDelete }) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const result = account.result;
  const providerId = account.provider || result?.provider || "codex";
  const providerName = account.providerName || result?.providerName || providerId;
  const isCodex = providerId === "codex";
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
  const tokPerSec = result && !isProtocolOnly ? resolveCodexOutputTokPerSec(result) : null;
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
    <article
      data-routing-card={account.id}
      data-provider={providerId}
      data-verdict={verdict}
      className={`${panel} flex min-w-0 flex-col overflow-hidden`}
    >
      {/* 1. Header (aligned with Pelican AccountCard) */}
      <div className="flex items-start justify-between gap-3 p-4">
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold text-text-main" title={account.email || account.name}>
            {account.name}
          </h2>
          <p className="mt-1 truncate text-xs font-medium text-text-muted" title={account.id}>
            {providerName} · {account.email && account.email !== account.name ? account.email : account.id.slice(0, 8)}
          </p>
          {result && requestedModel && (
            <p className="mt-1 break-all text-sm font-medium text-primary">
              {requestedModel} · {effortMap[result.effort] || result.effort || t.effortDefault}
            </p>
          )}
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${account.enabled ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "bg-surface-2 text-text-muted"}`}>
              {account.enabled ? t.enabled : t.disabled}
            </span>
            {isCodex && <AccountPlanBadge connection={account} locale={locale} />}
            <AccountQualityBadge connection={account} />
          </div>
        </div>
        <span className={`shrink-0 rounded-full border px-2.5 py-1 text-xs font-medium ${verdictStyle}`}>
          {t.verdicts[verdict] || verdict}
        </span>
      </div>

      {/* 2. Center Canvas (model comparison + candidate percentage bars) */}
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
            ) : isCodex ? (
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
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 py-4 text-center">
                <span className={`material-symbols-outlined text-[28px] ${
                  mismatch ? "text-red-600 dark:text-red-400" : "text-emerald-600 dark:text-emerald-400"
                }`}>
                  {mismatch ? "warning" : "verified"}
                </span>
                <p className="text-xs font-medium text-text-main">
                  {t.nonCodexObserved}
                </p>
                <p className="text-[11px] text-text-muted">{t.nonCodexHint}</p>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 3. Exposed 5-Column Metrics Bar (aligned with Pelican AccountCard) */}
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

        {/* 4. Footer Actions (aligned with Pelican AccountCard) */}
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            icon="play_arrow"
            disabled={busy}
            onClick={() => onCheckAccount(account, result)}
          >
            {result ? t.recheck : t.checkOne}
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
              aria-label={`${t.deleteResult} ${providerName} ${account.name}`}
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
              <FieldRow label={isCodex ? t.headerModelCodex : t.headerModel}>{result.headerModel || t.absent}</FieldRow>
              <FieldRow label={t.sseModel}>{result.sseModels?.length ? result.sseModels.join(", ") : t.absent}</FieldRow>
              {isCodex ? (
                <>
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
                </>
              ) : (
                <FieldRow label={t.protocolNoteLabel} mono={false}>
                  <span className="text-text-muted">{t.protocolNoteNonCodex}</span>
                </FieldRow>
              )}
              <FieldRow label={t.latency}>{formatMs(result.ttfbMs)} / {formatMs(result.elapsedMs)}</FieldRow>
              <FieldRow label={t.genDuration}>
                {`${formatMs(result.generationMs)} / ${tokPerSec !== null ? `${tokPerSec.toFixed(1)} tok/s` : "—"}`}
              </FieldRow>
              {result.usage && (
                <FieldRow label={t.usage} mono={false}>{t.usageMeta(result.usage)}</FieldRow>
              )}
              <FieldRow label={t.requestId} breakAll>{result.requestId || "—"}</FieldRow>
              {(isCodex || result.cfRay) && (
                <FieldRow label={t.cfRay}>{result.cfRay ? `${result.cfRay}${result.cfPop ? ` (${result.cfPop})` : ""}` : "—"}</FieldRow>
              )}
              {isCodex && (
                <FieldRow label={t.planLimit}>{result.planType || result.activeLimit ? `${result.planType || "—"} / ${result.activeLimit || "—"}` : "—"}</FieldRow>
              )}
              <FieldRow label={t.httpStatus}>{result.status ?? "—"}</FieldRow>
              {(isCodex || result.serviceTier) && (
                <FieldRow label={t.serviceTier}>{result.serviceTier || "—"}</FieldRow>
              )}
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
  const [selectedProviderId, setSelectedProviderId] = useState("");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [targetId, setTargetId] = useState("");
  const [parallel, setParallel] = useState(3);
  const [search, setSearch] = useState("");
  const [providerFilter, setProviderFilter] = useState("");
  const [modelFilter, setModelFilter] = useState("");
  const [verdictFilter, setVerdictFilter] = useState("all");
  const [modelsLoading, setModelsLoading] = useState(true);
  const [modelReadError, setModelReadError] = useState("");
  const [running, setRunning] = useState(false);
  const [deletingId, setDeletingId] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [deleteSelection, setDeleteSelection] = useState(null);
  const mounted = useRef(true);

  const applyDefaultSelection = useCallback((payload) => {
    const provs = payload.providers || [];
    const defaultProv = provs.find((p) => p.id === (payload.defaultProvider || "codex")) || provs[0] || null;
    if (!defaultProv) return;
    setSelectedProviderId((prev) => (prev && provs.some((p) => p.id === prev) ? prev : defaultProv.id));
    setModel((prev) => {
      if (prev) return prev;
      return defaultProv.defaultModel || defaultProv.models?.[0]?.id || payload.defaultModel || "";
    });
    setEffort((prev) => {
      if (prev !== "") return prev;
      if (defaultProv.id === "codex") return "low";
      return "";
    });
  }, []);

  const load = useCallback(async (discoverModels = false) => {
    try {
      const res = await fetch(`/api/codex-routing-check${discoverModels ? "?refreshModels=1" : ""}`, { cache: "no-store" });
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.error || "Failed to load routing checks.");
      if (!mounted.current) return;
      setData((previous) => {
        // Keep discovered providers when doing quick status/result reloads.
        const merged = !discoverModels && previous?.providers?.length && payload.providers?.length
          ? {
              ...payload,
              providers: payload.providers.map((prov) => {
                const prevProv = previous.providers.find((p) => p.id === prov.id);
                if (prevProv && prevProv.models?.length > (prov.models?.length || 0)) {
                  return { ...prov, models: prevProv.models, defaultModel: prevProv.defaultModel || prov.defaultModel };
                }
                return prov;
              }),
            }
          : payload;
        return merged;
      });
      applyDefaultSelection(payload);
    } catch (cause) {
      if (mounted.current) {
        if (discoverModels) setModelReadError(cause.message);
        else setError(cause.message);
      }
    } finally {
      if (discoverModels && mounted.current) setModelsLoading(false);
    }
  }, [applyDefaultSelection]);

  useEffect(() => {
    mounted.current = true;
    load(false);
    load(true);
    return () => { mounted.current = false; };
  }, [load]);

  const providers = useMemo(() => {
    if (data?.providers?.length) return data.providers;
    if (data?.models?.length) {
      return [{ id: "codex", name: "OpenAI Codex", models: data.models, defaultModel: data.defaultModel || data.models[0]?.id || "", allowCustomModel: false }];
    }
    return [];
  }, [data]);

  const activeProvider = useMemo(
    () => providers.find((p) => p.id === selectedProviderId) || providers.find((p) => p.id === "codex") || providers[0] || null,
    [providers, selectedProviderId]
  );

  const accounts = data?.accounts || [];
  const matchingAccounts = useMemo(() => {
    if (!activeProvider) return accounts;
    const providerAccounts = accounts.filter((acc) => (acc.provider || "codex") === activeProvider.id);
    if (activeProvider.id !== "codex") return providerAccounts;
    const meta = activeProvider.models?.find((m) => m.id === model);
    if (!meta?.connectionIds?.length) return providerAccounts;
    const allowed = new Set(meta.connectionIds);
    return providerAccounts.filter((acc) => allowed.has(acc.id));
  }, [accounts, activeProvider, model]);

  const modelOptions = activeProvider?.models || [];
  const selectedModelMeta = modelOptions.find((m) => m.id === model);
  const effortOptions = useMemo(() => {
    if (selectedModelMeta?.efforts?.length) return selectedModelMeta.efforts;
    if (activeProvider?.id) {
      const levels = getThinkingLevels(activeProvider.id, model);
      if (Array.isArray(levels) && levels.length) return levels;
    }
    return [];
  }, [selectedModelMeta, activeProvider, model]);

  const resolveSupportedEfforts = (provObj, modelId) => {
    if (!provObj) return [];
    const meta = provObj.models?.find((m) => m.id === modelId);
    if (meta?.efforts?.length) return meta.efforts;
    const levels = getThinkingLevels(provObj.id, modelId);
    return Array.isArray(levels) ? levels : [];
  };

  const handleProviderChange = (nextId) => {
    setSelectedProviderId(nextId);
    setTargetId("");
    const nextProv = providers.find((p) => p.id === nextId);
    const nextModel = nextProv?.defaultModel || nextProv?.models?.[0]?.id || "";
    setModel(nextModel);
    const nextEfforts = resolveSupportedEfforts(nextProv, nextModel);
    setEffort(nextId === "codex" && nextEfforts.includes("low") ? "low" : "");
  };

  const handleModelChange = (nextModel) => {
    setModel(nextModel);
    setTargetId("");
    const nextEfforts = resolveSupportedEfforts(activeProvider, nextModel);
    setEffort((prev) => {
      if (prev && nextEfforts.includes(prev)) return prev;
      return activeProvider?.id === "codex" && nextEfforts.includes("low") ? "low" : "";
    });
  };

  const resultProviders = useMemo(() => {
    const map = new Map();
    for (const acc of accounts) {
      const id = acc.provider || "codex";
      if (!map.has(id)) map.set(id, acc.providerName || id);
    }
    return [...map.entries()];
  }, [accounts]);

  const providerFilteredAccounts = useMemo(
    () => accounts.filter((acc) => !providerFilter || (acc.provider || "codex") === providerFilter),
    [accounts, providerFilter]
  );

  const resultModels = useMemo(() => {
    const set = new Set();
    for (const acc of providerFilteredAccounts) {
      const m = acc.result?.expectedModel || acc.result?.requestedModel;
      if (m) set.add(m);
    }
    if (modelFilter) set.add(modelFilter);
    return [...set].sort();
  }, [providerFilteredAccounts, modelFilter]);

  const counts = useMemo(() => {
    const c = { total: providerFilteredAccounts.length, checked: 0, matched: 0, no_safety_buffering: 0, model_mismatch: 0, incomplete: 0, error: 0, unchecked: 0 };
    for (const acc of providerFilteredAccounts) {
      const v = acc.result?.verdict;
      if (!v) {
        c.unchecked++;
        continue;
      }
      c.checked++;
      if (v in c) c[v]++;
    }
    return c;
  }, [providerFilteredAccounts]);

  const visibleAccounts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return providerFilteredAccounts.filter((acc) => {
      const v = acc.result?.verdict || "unchecked";
      if (verdictFilter === "disabled") {
        if (acc.enabled) return false;
      } else if (verdictFilter !== "all" && v !== verdictFilter) {
        return false;
      }
      const resModel = acc.result?.expectedModel || acc.result?.requestedModel || "";
      if (modelFilter && resModel !== modelFilter) return false;
      if (!q) return true;
      const haystack = [
        acc.providerName,
        acc.provider,
        acc.name,
        acc.email,
        acc.id,
        acc.qualityLabel,
        acc.result?.actualModel,
        acc.result?.requestedModel,
        acc.result?.expectedModel,
        acc.result?.fingerprint?.prediction,
        acc.result?.requestId,
        acc.result?.cfRay,
      ].filter(Boolean).join(" ").toLowerCase();
      return haystack.includes(q);
    });
  }, [providerFilteredAccounts, search, verdictFilter, modelFilter]);

  const deletableVisible = useMemo(
    () => visibleAccounts.filter((acc) => Boolean(acc.result)),
    [visibleAccounts]
  );

  async function runCheck({ providerId, modelId, effortValue, ids, all }) {
    setRunning(true);
    setError("");
    setNotice("");
    try {
      const body = {
        provider: providerId || undefined,
        model: modelId,
        effort: effortValue || "",
        fingerprint: probeMode === "fingerprint",
        parallel: Math.max(1, Math.min(10, Number(parallel) || 3)),
        ...(all ? { all: true } : { ids }),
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

  function runToolbarCheck() {
    if (!activeProvider || !model.trim()) return;
    runCheck({
      providerId: activeProvider.id,
      modelId: model.trim(),
      effortValue: effort,
      ids: targetId ? [targetId] : undefined,
      all: !targetId,
    });
  }

  function runAccountCheck(account, result) {
    const provId = account.provider || "codex";
    const provCatalog = providers.find((p) => p.id === provId);
    const chosenModel = result?.requestedModel || result?.expectedModel || (provId === activeProvider?.id ? model : provCatalog?.defaultModel || provCatalog?.models?.[0]?.id || "");
    if (!chosenModel) return;
    const chosenEffort = result ? (result.effort || "") : (provId === activeProvider?.id ? effort : (provId === "codex" ? "low" : ""));
    runCheck({
      providerId: provId,
      modelId: chosenModel,
      effortValue: chosenEffort,
      ids: [account.id],
      all: false,
    });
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

  async function deleteFilteredBatch() {
    if (!deleteSelection?.length || running) return;
    const ids = deleteSelection.map((acc) => acc.id);
    setDeleteSelection(null);
    setError("");
    setNotice("");
    try {
      const res = await fetch("/api/codex-routing-check", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      });
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.error || "Delete failed.");
      setNotice(t.deletedBatchNotice(payload.deleted || 0));
      await load(false);
    } catch (cause) {
      setError(cause.message);
    }
  }

  const bank = data?.fingerprintBank;
  const effortMap = EFFORT_LABELS[locale === "en" ? "en" : "zh-CN"];
  const deleteModelsSummary = [...new Set((deleteSelection || []).map((acc) => acc.result?.expectedModel || acc.result?.requestedModel).filter(Boolean))].join(locale === "en" ? ", " : "、");
  const validParallel = Number.isInteger(Number(parallel)) && Number(parallel) >= 1 && Number(parallel) <= 10;

  return (
    <div data-i18n-skip data-codex-routing-panel className="flex min-w-0 flex-col gap-5 text-text-main">
      {/* Header aligned with Pelican Test */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{t.title}</h1>
          <p className="mt-1.5 text-sm text-text-muted">{t.subtitle}</p>
        </div>
        {bank?.available && (
          <span title={t.bankTitle(bank)} className="rounded-full border border-border bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
            {t.bankBadge(bank)}
          </span>
        )}
      </div>

      {/* Unified Control Panel (aligned with Pelican Test dimensions) */}
      <section className={`${panel} p-4 sm:p-5`} aria-label={t.configAria}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_minmax(0,0.9fr)_minmax(0,0.9fr)]">
          <label className="flex min-w-0 flex-col gap-1 text-xs text-text-muted">
            {t.providerLabel}
            <select
              aria-label={t.providerLabel}
              className={control}
              value={activeProvider?.id || ""}
              disabled={running || providers.length === 0}
              onChange={(e) => handleProviderChange(e.target.value)}
            >
              {providers.map((prov) => (
                <option key={prov.id} value={prov.id}>{prov.name}</option>
              ))}
            </select>
          </label>

          <label className="flex min-w-0 flex-col gap-1 text-xs text-text-muted">
            {t.modelLabel}
            {activeProvider?.allowCustomModel ? (
              <>
                <datalist id="routing-check-model-options">
                  {modelOptions.map((item) => (
                    <option key={item.id} value={item.id}>{item.name}</option>
                  ))}
                </datalist>
                <input
                  aria-label={t.modelLabel}
                  list="routing-check-model-options"
                  className={control}
                  value={model}
                  disabled={running}
                  placeholder={t.modelPlaceholder}
                  onChange={(e) => handleModelChange(e.target.value)}
                />
              </>
            ) : (
              <select
                aria-label={t.modelLabel}
                className={control}
                value={model}
                disabled={running || modelOptions.length === 0}
                onChange={(e) => handleModelChange(e.target.value)}
              >
                {modelOptions.map((item) => (
                  <option key={item.id} value={item.id}>{item.id}</option>
                ))}
              </select>
            )}
          </label>

          <label className="flex min-w-0 flex-col gap-1 text-xs text-text-muted">
            {t.effortLabel}
            <select
              aria-label={t.effortLabel}
              className={control}
              value={effort}
              disabled={running || !effortOptions.length}
              onChange={(e) => setEffort(e.target.value)}
            >
              <option value="">{t.effortDefault}</option>
              {effortOptions.map((level) => (
                <option key={level} value={level}>{effortMap[level] || level}{locale === "en" ? "" : ` · ${level}`}</option>
              ))}
            </select>
          </label>

          <label className="flex min-w-0 flex-col gap-1 text-xs text-text-muted">
            {t.modeLabel}
            <select
              aria-label={t.modeLabel}
              className={control}
              value={probeMode}
              disabled={running}
              onChange={(e) => setProbeMode(e.target.value)}
            >
              <option value="fingerprint">{t.modeFingerprint}</option>
              <option value="protocol">{t.modeProtocol}</option>
            </select>
          </label>
        </div>

        {modelsLoading && <p role="status" className="mt-2 text-xs text-text-muted">{t.modelsLoading}</p>}
        {modelReadError && <p role="alert" className="mt-2 text-xs text-amber-700 dark:text-amber-300">{t.modelsError(modelReadError)}</p>}
        {activeProvider?.warning && <p role="status" className="mt-2 text-xs text-amber-700 dark:text-amber-300">{activeProvider.name}{locale === "en" ? ": " : "："}{activeProvider.warning}</p>}
        {activeProvider?.allowCustomModel && !model.trim() && <p role="status" className="mt-2 text-xs text-amber-700 dark:text-amber-300">{t.modelRequiredHint}</p>}

        <div className="mt-4 flex flex-wrap items-end justify-between gap-3">
          <p className="text-sm text-text-muted">
            {t.selectionSummary(targetId ? 1 : matchingAccounts.length, activeProvider?.name, model)}
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex min-w-0 max-w-full flex-col gap-1 text-xs text-text-muted">
              {t.accountLabel}
              <select
                aria-label={t.accountLabel}
                className={`${control} sm:!w-56`}
                value={targetId}
                disabled={running}
                onChange={(e) => setTargetId(e.target.value)}
              >
                <option value="">{t.allAccounts} ({matchingAccounts.length})</option>
                {matchingAccounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>{acc.name}</option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs text-text-muted" htmlFor="routing-check-parallel">
              {t.parallelLabel}
              <input
                id="routing-check-parallel"
                aria-label={t.parallelLabel}
                type="number"
                min={1}
                max={10}
                step={1}
                value={parallel}
                disabled={running}
                aria-invalid={!validParallel}
                onChange={(e) => setParallel(e.target.value)}
                className={`${control} !w-20`}
              />
            </label>
            {running && (
              <Button size="lg" variant="danger" icon="stop" onClick={stopCheck}>
                {t.stopRun}
              </Button>
            )}
            <Button
              size="lg"
              icon="play_arrow"
              loading={running}
              disabled={running || !activeProvider || !model.trim() || matchingAccounts.length === 0 || !validParallel}
              onClick={runToolbarCheck}
            >
              {targetId ? t.runOne : t.runAll}
            </Button>
          </div>
        </div>
      </section>

      {error && (
        <p role="alert" className="rounded-xl border border-red-500/20 bg-red-500/5 px-4 py-3 text-sm text-red-700 dark:text-red-300">{error}</p>
      )}
      {notice && (
        <p role="status" className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 px-4 py-2.5 text-sm text-emerald-700 dark:text-emerald-300">{notice}</p>
      )}

      {/* Summary + Filter Bar (unified with Pelican Test) */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <p className="flex flex-wrap gap-x-4 gap-y-1 text-sm" aria-live="polite">
          <span className="text-text-muted">{t.summaryTotal} <b className="text-text-main">{counts.total}</b></span>
          <span className="text-emerald-700 dark:text-emerald-400">{t.summaryMatched} {counts.matched}</span>
          <span className="text-amber-700 dark:text-amber-300">{t.summaryNoSb} {counts.no_safety_buffering}</span>
          <span className="text-red-600 dark:text-red-400">{t.summaryMismatch} {counts.model_mismatch}</span>
          <span className="text-amber-700 dark:text-amber-300">{t.summaryIncomplete} {counts.incomplete}</span>
          <span className="text-red-600 dark:text-red-400">{t.summaryError} {counts.error}</span>
          {counts.unchecked > 0 && <span className="text-text-muted">{t.summaryUnchecked} {counts.unchecked}</span>}
        </p>

        <div className="flex w-full flex-wrap items-end gap-3">
          <label className="flex w-full min-w-0 flex-col text-xs text-text-muted sm:w-auto">
            {t.searchLabel}
            <input
              aria-label={t.searchPlaceholder}
              className={`${control} mt-1 sm:!w-56`}
              placeholder={t.searchPlaceholder}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          <label className="flex w-full min-w-0 flex-col text-xs text-text-muted sm:w-auto">
            {t.filterProviderLabel}
            <select
              aria-label={t.filterProviderLabel}
              className={`${control} mt-1 sm:!w-48`}
              value={providerFilter}
              onChange={(e) => { setProviderFilter(e.target.value); setModelFilter(""); }}
            >
              <option value="">{t.filterAllProviders}</option>
              {resultProviders.map(([id, name]) => (
                <option key={id} value={id}>{name}</option>
              ))}
            </select>
          </label>
          <label className="flex w-full min-w-0 flex-col text-xs text-text-muted sm:w-auto">
            {t.filterModelLabel}
            <select
              aria-label={t.filterModelLabel}
              className={`${control} mt-1 sm:!w-52`}
              value={modelFilter}
              onChange={(e) => setModelFilter(e.target.value)}
            >
              <option value="">{t.filterAllModels}</option>
              {resultModels.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          </label>
          <label className="flex w-full min-w-0 flex-col text-xs text-text-muted sm:w-auto">
            {t.filterResultLabel}
            <select
              aria-label={t.filterResultLabel}
              className={`${control} mt-1 sm:!w-44`}
              value={verdictFilter}
              onChange={(e) => setVerdictFilter(e.target.value)}
            >
              <option value="all">{t.filterAll}</option>
              <option value="matched">{t.verdicts.matched}</option>
              <option value="no_safety_buffering">{t.verdictNoSbFilter}</option>
              <option value="model_mismatch">{t.verdicts.model_mismatch}</option>
              <option value="incomplete">{t.verdicts.incomplete}</option>
              <option value="error">{t.verdicts.error}</option>
              <option value="disabled">{t.filterDisabled}</option>
              <option value="unchecked">{t.filterUnchecked}</option>
            </select>
          </label>
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto min-h-11 !font-normal"
            disabled={running || deletableVisible.length === 0}
            onClick={() => setDeleteSelection(deletableVisible)}
          >
            {t.deleteFiltered(deletableVisible.length)}
          </Button>
        </div>
      </div>

      <p className="-mt-2 text-xs leading-5 text-text-muted">{t.ruleNote}</p>

      {!data ? (
        <div role="status" className={`${panel} p-12 text-center text-sm text-text-muted`}>{t.loading}</div>
      ) : visibleAccounts.length === 0 ? (
        <div className={`${panel} p-12 text-center text-sm text-text-muted`}>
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
              onCheckAccount={runAccountCheck}
              onDelete={deleteOne}
            />
          ))}
        </div>
      )}

      <ConfirmModal
        isOpen={!!deleteSelection}
        onClose={() => { if (!running) setDeleteSelection(null); }}
        onConfirm={deleteFilteredBatch}
        title={t.deleteFilteredTitle}
        message={t.deleteFilteredMsg(deleteSelection?.length || 0, deleteModelsSummary)}
        confirmText={t.deleteFilteredConfirm(deleteSelection?.length || 0)}
        cancelText={t.cancel}
      />
    </div>
  );
}
