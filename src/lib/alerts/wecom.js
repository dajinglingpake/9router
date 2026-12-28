import { fetch as directFetch } from "undici";
import { getSettings } from "../db/repos/settingsRepo.js";
import { getAdapter } from "../db/driver.js";
import { getProviderConnectionById } from "../db/repos/connectionsRepo.js";
import { getConcurrencySnapshot } from "../../sse/services/concurrencyLimiter.js";
import { ALERT_DEFAULTS, ALERT_SEND_TIMEOUT_MS, isAlertTypeEnabled, validateWebhook } from "./config.js";
import { getApiKeys } from "../db/repos/apiKeysRepo.js";
import { getExclusiveApiKeyIds } from "@/shared/utils/accountApiKeyBindings.js";
import { getCodexRoutingPolicy } from "@/sse/local/routingPolicy.js";

const state = globalThis._wecomAlerts ||= { pending: Promise.resolve(), queued: new Set() };
const STATUS_KEY = "wecomAlertStatus";
// Only one drift notification at a time may enter the shared sender. Other
// alerts can go next even when many different API Keys drift together.
const driftQueue = state.drift ||= { pending: Promise.resolve(), queued: new Set() };
const MAX_PENDING_DRIFT = 32;

function enqueue(queue, key, send, capacity = Infinity) {
  if (queue.queued.has(key) || queue.queued.size >= capacity) return Promise.resolve(false);
  queue.queued.add(key);
  const task = queue.pending.then(send).finally(() => queue.queued.delete(key));
  queue.pending = task.catch(() => {});
  return task;
}

async function readState(key) {
  const db = await getAdapter();
  const row = db.get("SELECT value FROM _meta WHERE key = ?", [key]);
  return row ? JSON.parse(row.value) : {};
}
async function saveState(key, value) {
  const db = await getAdapter();
  db.run("INSERT INTO _meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, JSON.stringify(value)]);
}
export const getAlertStatus = () => readState(STATUS_KEY);

export async function sendWecomMessage(webhookUrl, content, mentionedList = []) {
  // Direct transport keeps the robot URL out of provider proxy logs and follows no redirects.
  const response = await directFetch(validateWebhook(webhookUrl), {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(ALERT_SEND_TIMEOUT_MS),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ msgtype: "text", text: {
      content: content.slice(0, 650),
      ...(mentionedList.length ? { mentioned_list: mentionedList } : {}),
    } }),
  });
  if (!response.ok) throw new Error(`企业微信 HTTP ${response.status}`);
  const result = await response.json();
  if (result.errcode !== 0) throw new Error(`企业微信错误码 ${Number(result.errcode) || "未知"}`);
}

export function queueAlert({ key, type, content, connectionId, quotaProvider, cooldownMs, test = false, riskRule }) {
  // Risk alerts are enabled by their individual rule modes and the existing master switch.
  const canSend = (config, settings) => {
    if (!config.webhookUrl) return false;
    if (test) return true;
    if (!config.enabled) return false;
    return type === "risk" ? ["alert", "protect"].includes(settings.accountRisk?.[riskRule]?.mode)
      : isAlertTypeEnabled(config, type);
  };
  const submit = () => enqueue(state, key, async () => {
    let settings = await getSettings();
    let config = { ...ALERT_DEFAULTS, ...settings.wecomAlerts };
    if (!canSend(config, settings)) return false;
    const now = Date.now();
    const recordKey = `wecomAlert:${key}`;
    const previous = await readState(recordKey);
    if (now - (previous.sentAt || 0) < (cooldownMs ?? config.cooldownMinutes * 60000)) return false;
    if (now - (previous.failedAt || 0) < 60000) return false;
    // One serialized sender, at most one message every four seconds, including failures.
    const status = await getAlertStatus();
    const waitMs = Math.max(0, 4000 - (Date.now() - (status.lastAttemptAt || 0)));
    if (waitMs) await new Promise(resolve => setTimeout(resolve, waitMs));
    settings = await getSettings();
    config = { ...ALERT_DEFAULTS, ...settings.wecomAlerts };
    if (!canSend(config, settings)) return false;
    const lastAttemptAt = Date.now();
    try {
      let mentionedList = [];
      if (quotaProvider === "codex") {
        const policy = getCodexRoutingPolicy(settings);
        if (policy.quotaModelSwitch) {
          content = content.replace("\n", `\n自动切换模型：${policy.quotaFallbackModel}（已用 ≥ ${policy.quotaUsedPercent}%，额度未耗尽且模型权限允许时生效）\n`);
        }
      }
      if (connectionId) {
        const connection = await getProviderConnectionById(connectionId);
        if (!connection || connection.isActive === false) return false;
        const ids = getExclusiveApiKeyIds(connection);
        if (ids.length) {
          const keys = await getApiKeys();
          // API Key names are WeCom UserIDs. Deleted keys never become @all.
          mentionedList = [...new Set(keys.filter(item => ids.includes(item.id))
            .map(item => item.name?.trim()).filter(name => name && name.toLowerCase() !== "@all"))];
          content = content.replace("\n", `\n额度归属：专用${mentionedList.length ? `（${mentionedList.map(name => `@${name}`).join("、")}）` : "（绑定人员不存在）"}\n`);
        } else {
          content = content.replace("\n", "\n额度归属：共享\n");
        }
      }
      await sendWecomMessage(config.webhookUrl, content, mentionedList);
      await saveState(recordKey, { sentAt: lastAttemptAt });
      await saveState(STATUS_KEY, { lastAttemptAt, lastSentAt: lastAttemptAt, lastError: null });
      return true;
    } catch (error) {
      // Never persist fetch errors: they can contain the secret Webhook URL.
      const message = /^企业微信 (HTTP|错误码)/.test(error.message) ? error.message : "企业微信推送失败，请检查网络或机器人配置";
      await saveState(recordKey, { ...previous, failedAt: lastAttemptAt });
      await saveState(STATUS_KEY, { ...status, lastAttemptAt, lastError: message });
      if (test) throw new Error(message);
      console.warn("[Alerts]", message);
      return false;
    }
  });
  return riskRule === "drift" ? enqueue(driftQueue, key, submit, MAX_PENDING_DRIFT) : submit();
}

export async function notifyRequestError(entry) {
  if (!entry.connectionId || entry.transient || entry.recovered) return;
  const statusCode = Number(entry.statusCode);
  const overloadTimeout = entry.source === "router" && statusCode === 503
    && entry.timeoutRemainingMs === 0
    && (entry.retryCount > 0 || /账号繁忙|等待重试已超过时限|排队等待超时/.test(entry.message || ""));
  const networkFailure = entry.source !== "client" && [502, 504].includes(statusCode);
  if (!overloadTimeout && !networkFailure && !(entry.source === "upstream" && [401, 402].includes(statusCode))) return;
  const config = { ...ALERT_DEFAULTS, ...(await getSettings()).wecomAlerts };
  if (!config.enabled) return;
  const connection = await getProviderConnectionById(entry.connectionId);
  if (!connection || connection.isActive === false) return;
  const kind = networkFailure ? "network" : overloadTimeout ? "overload" : statusCode === 402 ? "quota" : "auth";
  const type = kind === "quota" && connection.provider === "deepseek" ? "balance" : kind;
  if (!isAlertTypeEnabled(config, type)) return;
  if (connection.provider === "codex" && kind === "quota" && config.codexQuotaMode === "total" && !getExclusiveApiKeyIds(connection).length) return;
  const label = {
    network: "上游网络连接失败",
    overload: "账号繁忙或等待超时",
    quota: type === "balance" ? "余额不足" : "额度不足",
    auth: "账号凭证失效",
  }[kind];
  const metrics = await getRequestAlertMetrics();
  const reason = networkFailure
    ? `原因：${String(entry.message || "上游连接失败").slice(0, 160)}${entry.networkCode ? `（${entry.networkCode}）` : ""}`
    : overloadTimeout
      ? "原因：账号繁忙，等待重试已超过时限，请稍后重试。"
      : "请在运行状态的错误日志中查看详情。";
  const proxy = entry.proxyConfigured === false ? "未配置"
    : entry.proxyConfigured === true ? "已配置" : "未知";
  return queueAlert({
    type,
    key: `${connection.id}:${kind}`,
    ...(kind === "quota" ? { connectionId: connection.id, quotaProvider: connection.provider } : {}),
    content: [
      `9router 告警｜${label}`,
      `账号：${connection.name || connection.email || connection.id}`,
      `提供商：${connection.provider}`,
      `模型：${entry.model || "—"}`,
      `状态：${statusCode || entry.statusCode || "—"}`,
      `当前请求：${metrics.currentRequests} 个（活跃 ${metrics.activeRequests}，排队 ${metrics.queuedRequests}）`,
      `请求吞吐率：${metrics.throughputPerMinute} req/min（近 5 分钟）`,
      reason,
      ...(networkFailure ? [`代理：${proxy}`] : []),
      ...(overloadTimeout ? ["结果：已向客户端返回 503。"] : []),
      `时间：${new Date(entry.timestamp).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}`,
    ].join("\n"),
  });
}

async function getRequestAlertMetrics() {
  const fallback = {
    currentRequests: "未知", activeRequests: "未知", queuedRequests: "未知",
    throughputPerMinute: "未知",
  };
  try {
    const db = await getAdapter();
    const [throughputRow, activeSnapshot] = await Promise.all([
      safeMetric(() => db.get(
        "SELECT COUNT(*) AS count FROM usageHistory WHERE timestamp >= ?",
        [new Date(Date.now() - 5 * 60 * 1000).toISOString()],
      ), { count: 0 }),
      (async () => {
        try {
          const { getActiveRequests } = await import("../db/repos/usageRepo.js");
          return await getActiveRequests();
        } catch {
          return null;
        }
      })(),
    ]);
    const pools = getConcurrencySnapshot();
    const queuedRequests = pools.reduce((sum, item) => sum + (Number(item.queued) || 0), 0);
    const trackedRequests = activeSnapshot?.activeRequests?.reduce((sum, item) => sum + (Number(item.count) || 0), 0);
    const activeRequests = trackedRequests === undefined
      ? pools.reduce((sum, item) => sum + (Number(item.active) || 0), 0)
      : Math.max(0, trackedRequests - queuedRequests);
    const throughput = Math.round((Number(throughputRow?.count) || 0) / 5 * 10) / 10;
    return {
      currentRequests: trackedRequests ?? activeRequests + queuedRequests,
      activeRequests,
      queuedRequests,
      throughputPerMinute: throughput,
    };
  } catch {
    return fallback;
  }
}

async function safeMetric(read, fallback) {
  try {
    return await read();
  } catch {
    return fallback;
  }
}
