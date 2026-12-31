import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { DATA_DIR } from "@/lib/dataDir";
import { getProviderConnectionById, getProviderConnections, getProviderNodes, updateProviderConnection } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { getAccountPlan } from "@/lib/accountPlan";
import { getAccountQualityMetadata } from "@/shared/utils/accountQuality.js";
import { getAppealSummaries } from "@/lib/accountAppeals/history";
import { getTrialProviders } from "@/lib/codexTrials/catalog";
import { resolveCodexCatalog } from "@/lib/codexModels";
import { AI_PROVIDERS } from "@/shared/constants/providers";
import { PROVIDERS } from "open-sse/config/providers.js";
import { CODEX_CLI_VERSION } from "open-sse/providers/registry/codex.js";
import { CODEX_DEFAULT_INSTRUCTIONS } from "open-sse/config/codexInstructions.js";
import {
  getModelSupportedFormats,
  getModelTargetFormat,
  getModelUpstreamId,
  getProviderModels,
  PROVIDER_ID_TO_ALIAS,
} from "open-sse/config/providerModels.js";
import { isCodexSparkModel } from "open-sse/config/codexConstants.js";
import { getExecutor, hasSpecializedExecutor } from "open-sse/executors/index.js";
import { getTargetFormat, resolveTransport } from "open-sse/services/provider.js";
import { parseVertexSaJson } from "open-sse/services/tokenRefresh.js";
import { translateRequest } from "open-sse/translator/index.js";
import { FORMATS } from "open-sse/translator/formats.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { refreshProviderCredentials, shouldRefreshCredentials } from "open-sse/services/oauthCredentialManager.js";
import {
  computeCodexOutputTokPerSecFromSamples,
  ensureFingerprintProbabilities,
  evaluateCodexRoutingCheck,
  extractCodexRoutingHeaders,
  normalizeCodexModelId,
  normalizeProbeUsage,
  normalizeRoutingModelId,
  parseCodexSseRoutingSnapshot,
  parseSseRoutingSnapshot,
  resolveActualCodexModel,
  resolveCodexOutputTokPerSec,
} from "@/shared/utils/codexRouting.js";
import {
  generateFingerprintChallenges,
  getFingerprintBankInfo,
  scoreFingerprintOutputs,
} from "./fingerprint.js";

const STORE_FILE = path.join(DATA_DIR, "codex-routing-checks.json");
const MAX_PARALLEL = 10;
const DEFAULT_PARALLEL = 3;
const PROBE_TIMEOUT_MS = 20000;
const FINGERPRINT_CHALLENGE_TIMEOUT_MS = 65000;
const FINGERPRINT_CHALLENGE_COUNT = 3;
const MAX_SSE_EVENTS = 4;
const MAX_SSE_BUFFER_BYTES = 256 * 1024;
const MAX_LIVE_OUTPUT_CHARS = 4000;
const PROGRESS_THROTTLE_MS = 100;
const ALLOWED_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);

const state = globalThis.__ninerouterCodexRoutingChecks ||= {
  results: new Map(),
  activeJobs: new Map(),
  batchResultIds: new Set(),
  loaded: false,
  running: false,
  stopping: false,
  controller: null,
  batchId: null,
  parallel: null,
  batchStats: null,
  lastBatch: null,
  batchPromise: null,
};

function ensureStateShape() {
  if (!(state.results instanceof Map)) state.results = new Map();
  if (!(state.activeJobs instanceof Map)) state.activeJobs = new Map();
  if (!(state.batchResultIds instanceof Set)) state.batchResultIds = new Set();
  if (typeof state.running !== "boolean") state.running = false;
  if (typeof state.stopping !== "boolean") state.stopping = false;
  if (!("controller" in state)) state.controller = null;
  if (!("batchId" in state)) state.batchId = null;
  if (!("parallel" in state)) state.parallel = null;
  if (!("batchStats" in state)) state.batchStats = null;
  if (!("lastBatch" in state)) state.lastBatch = null;
  if (!("batchPromise" in state)) state.batchPromise = null;
}

function serializeActiveJob(job) {
  const outputTail = typeof job.outputTail === "string"
    ? job.outputTail.slice(-MAX_LIVE_OUTPUT_CHARS)
    : "";
  return {
    id: job.id,
    runId: job.runId,
    batchId: job.batchId,
    queueIndex: job.queueIndex,
    connectionId: job.connectionId,
    accountName: job.accountName,
    provider: job.provider,
    providerName: job.providerName,
    requestedModel: job.requestedModel,
    expectedModel: job.expectedModel,
    effort: job.effort,
    probeMode: job.probeMode,
    status: job.status,
    phase: job.phase,
    stopping: Boolean(state.stopping && job.batchId === state.batchId),
    currentRound: job.currentRound || 0,
    totalRounds: job.totalRounds || 1,
    completedRounds: job.completedRounds || 0,
    queuedAt: job.queuedAt,
    startedAt: job.startedAt,
    checkedAt: job.startedAt || job.queuedAt,
    lastOutputAt: job.lastOutputAt,
    activity: job.activity || "",
    outputTail,
    streamChars: job.streamChars || 0,
    liveOutputTokens: job.liveOutputTokens || 0,
    liveOutputTokensEstimated: Boolean(job.liveOutputTokensEstimated),
    liveTokensPerSec: typeof job.liveTokensPerSec === "number" && Number.isFinite(job.liveTokensPerSec)
      ? job.liveTokensPerSec
      : null,
    ttfbMs: typeof job.ttfbMs === "number" && Number.isFinite(job.ttfbMs) ? job.ttfbMs : null,
    hasPreviousResult: state.results.has(job.id),
    inCurrentBatch: true,
    error: job.error || null,
  };
}

function buildActiveBatchSummary() {
  if (!state.running || !state.batchStats) return null;
  let runningCount = 0;
  let queuedCount = 0;
  for (const job of state.activeJobs.values()) {
    if (job.batchId !== state.batchId) continue;
    if (job.status === "running") runningCount += 1;
    else if (job.status === "queued") queuedCount += 1;
  }
  return {
    id: state.batchStats.id,
    startedAt: state.batchStats.startedAt,
    total: state.batchStats.total,
    completed: state.batchStats.completed,
    failed: state.batchStats.failed,
    cancelled: state.batchStats.cancelled,
    running: runningCount,
    queued: queuedCount,
    parallel: state.parallel,
    stopping: state.stopping,
  };
}

function estimateStreamTokens(charCount) {
  if (!charCount || charCount <= 0) return 0;
  return Math.max(1, Math.round(charCount / 2.2));
}

function computeLiveTokPerSec(outputTokens, generationMs) {
  if (!outputTokens || outputTokens <= 0 || !generationMs || generationMs <= 0) return null;
  return Number((outputTokens / (Math.max(200, generationMs) / 1000)).toFixed(1));
}

function sanitizeRoundDivider(round, totalRounds) {
  return `${round > 1 ? "\n\n" : ""}--- 第 ${round}/${totalRounds} 轮 ---\n`;
}

function safeEmitProgress(onProgress, patch) {
  if (typeof onProgress !== "function" || !patch) return;
  try {
    onProgress(patch);
  } catch {
    // Progress hooks must never interrupt live routing probes.
  }
}

export function buildRoutingCheckResultId({ provider = "codex", connectionId, model, effort = "" } = {}) {
  const normProvider = typeof provider === "string" && provider.trim() ? provider.trim() : "codex";
  const normConn = String(connectionId || "").trim();
  const normModel = String(model || "").trim();
  const normEffort = typeof effort === "string" ? effort.trim() : "";
  return createHash("sha256")
    .update(JSON.stringify([normProvider, normConn, normModel, normEffort]))
    .digest("hex");
}

function normalizeStoredResult(key, value) {
  if (!value || typeof value !== "object") return null;
  const connectionId = typeof value.connectionId === "string" && value.connectionId.trim()
    ? value.connectionId.trim()
    : String(key || "").trim();
  if (!connectionId) return null;
  const provider = typeof value.provider === "string" && value.provider.trim()
    ? value.provider.trim()
    : "codex";
  const model = typeof value.requestedModel === "string" && value.requestedModel.trim()
    ? value.requestedModel.trim()
    : typeof value.expectedModel === "string" ? value.expectedModel.trim() : "";
  const effort = typeof value.effort === "string" ? value.effort.trim() : "";
  const id = typeof value.id === "string" && value.id.trim() && value.id !== connectionId
    ? value.id.trim()
    : buildRoutingCheckResultId({ provider, connectionId, model, effort });
  return { ...value, id, connectionId, provider, effort };
}

function initialize() {
  ensureStateShape();
  if (state.loaded) return;
  try {
    if (fs.existsSync(STORE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STORE_FILE, "utf8"));
      if (parsed && typeof parsed === "object") {
        for (const [key, value] of Object.entries(parsed)) {
          const normalized = normalizeStoredResult(key, value);
          if (normalized) state.results.set(normalized.id, normalized);
        }
      }
    }
  } catch (error) {
    console.warn("[CodexRoutingCheck] Failed to read saved results:", error.message);
  }
  state.loaded = true;
}

function persist() {
  try {
    fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true, mode: 0o700 });
    const temp = `${STORE_FILE}.tmp`;
    const payload = Object.fromEntries(state.results.entries());
    fs.writeFileSync(temp, JSON.stringify(payload), { mode: 0o600 });
    fs.renameSync(temp, STORE_FILE);
  } catch (error) {
    console.warn("[CodexRoutingCheck] Failed to persist results:", error.message);
  }
}

function isResponsesLiteModel(model) {
  const baseId = normalizeCodexModelId(model);
  return getProviderModels("cx").some((entry) => entry.id === baseId && entry.responsesLite === true);
}

function buildProbePayload(requestedModel, effort, sessionId, promptText = "Reply OK") {
  const upstreamModel = normalizeCodexModelId(getModelUpstreamId("cx", requestedModel));
  const lite = isResponsesLiteModel(upstreamModel);
  const effectiveEffort = effort && ALLOWED_EFFORTS.has(effort) ? effort : "low";
  const normalizedEffort = lite && (effectiveEffort === "none" || effectiveEffort === "minimal") ? "low" : effectiveEffort;

  const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: promptText }] }];
  const body = {
    model: upstreamModel,
    stream: true,
    store: false,
    prompt_cache_key: sessionId,
    input,
  };

  if (lite) {
    body.input = [
      { type: "additional_tools", role: "developer", tools: [] },
      { type: "message", role: "developer", content: [{ type: "input_text", text: CODEX_DEFAULT_INSTRUCTIONS }] },
      ...input,
    ];
    body.instructions = "";
    body.tools = null;
    body.tool_choice = "auto";
    body.parallel_tool_calls = false;
    body.reasoning = { effort: normalizedEffort, context: "all_turns" };
  } else {
    body.instructions = CODEX_DEFAULT_INSTRUCTIONS;
    body.reasoning = { effort: normalizedEffort };
    if (!isCodexSparkModel(upstreamModel)) body.reasoning.summary = "auto";
  }

  if (normalizedEffort !== "none") {
    body.include = ["reasoning.encrypted_content"];
  }

  return { upstreamModel, effort: normalizedEffort, body };
}

function buildProbeHeaders(connection, accessToken, sessionId) {
  const psd = connection?.providerSpecificData || {};
  const accountId = psd.workspaceId || psd.chatgptAccountId || psd.accountId;
  const headers = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    Authorization: `Bearer ${accessToken}`,
    originator: PROVIDERS.codex.headers?.originator || "codex_cli_rs",
    "User-Agent": PROVIDERS.codex.headers?.["User-Agent"] || `codex_cli_rs/${CODEX_CLI_VERSION}`,
    version: PROVIDERS.codex.headers?.version || CODEX_CLI_VERSION,
    session_id: sessionId,
  };
  if (typeof accountId === "string" && accountId) {
    headers["ChatGPT-Account-ID"] = accountId;
  }
  // Never replay x-codex-turn-state across probes.
  return headers;
}

async function readFirstSseEvents(response, deadlineMs) {
  const sseModels = new Set();
  let sseSafetyBuffering = undefined;
  let serviceTier = null;
  let sseReasoning = null;
  let eventsRead = 0;

  if (!response?.body) return { sseModels: [], sseSafetyBuffering, serviceTier, sseReasoning, eventsRead };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (eventsRead < MAX_SSE_EVENTS && Date.now() < deadlineMs) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > MAX_SSE_BUFFER_BYTES) {
        buffer = buffer.slice(-MAX_SSE_BUFFER_BYTES);
        break;
      }
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(buffer)) !== null) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const lines = frame.split(/\r?\n/);
        const dataStr = lines
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n")
          .trim();
        if (!dataStr || dataStr === "[DONE]") continue;
        let payload;
        try {
          payload = JSON.parse(dataStr);
        } catch {
          continue;
        }
        eventsRead++;
        const snapshot = parseCodexSseRoutingSnapshot(payload);
        if (snapshot) {
          if (snapshot.model) sseModels.add(snapshot.model);
          if (Object.prototype.hasOwnProperty.call(snapshot, "safetyBuffering") && sseSafetyBuffering === undefined) {
            sseSafetyBuffering = snapshot.safetyBuffering;
          }
          if (snapshot.serviceTier && !serviceTier) serviceTier = snapshot.serviceTier;
          if (snapshot.reasoning && !sseReasoning) sseReasoning = snapshot.reasoning;
        }
        if (sseModels.size > 0 || eventsRead >= MAX_SSE_EVENTS) break;
      }
      if (sseModels.size > 0) break;
    }
  } finally {
    try { await reader.cancel(); } catch { /* best effort close */ }
    try { reader.releaseLock(); } catch { /* already released */ }
  }

  return {
    sseModels: [...sseModels],
    sseSafetyBuffering,
    serviceTier,
    sseReasoning,
    eventsRead,
  };
}

async function readFullChallengeSse(response, deadlineMs, { signal = null, onChunk = null } = {}) {
  const sseModels = new Set();
  let sseSafetyBuffering = undefined;
  let serviceTier = null;
  let sseReasoning = null;
  let text = "";
  let usage = null;
  let streamError = null;
  let lastEmitAt = 0;

  if (!response?.body) return { sseModels: [], sseSafetyBuffering, serviceTier, sseReasoning, text, usage, error: null };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const emitChunk = (force = false) => {
    if (typeof onChunk !== "function") return;
    const now = Date.now();
    if (!force && now - lastEmitAt < PROGRESS_THROTTLE_MS) return;
    lastEmitAt = now;
    try {
      onChunk({ text, sseModels: [...sseModels], usage });
    } catch { /* ignore observer errors */ }
  };

  try {
    while (Date.now() < deadlineMs && !signal?.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > MAX_SSE_BUFFER_BYTES) {
        buffer = buffer.slice(-MAX_SSE_BUFFER_BYTES);
        break;
      }
      let boundary;
      let sawDelta = false;
      while ((boundary = /\r?\n\r?\n/.exec(buffer)) !== null) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const lines = frame.split(/\r?\n/);
        const dataStr = lines
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n")
          .trim();
        if (!dataStr || dataStr === "[DONE]") continue;
        let payload;
        try {
          payload = JSON.parse(dataStr);
        } catch {
          continue;
        }
        const snapshot = parseCodexSseRoutingSnapshot(payload);
        if (snapshot) {
          if (snapshot.model) sseModels.add(snapshot.model);
          if (Object.prototype.hasOwnProperty.call(snapshot, "safetyBuffering") && sseSafetyBuffering === undefined) {
            sseSafetyBuffering = snapshot.safetyBuffering;
          }
          if (snapshot.serviceTier && !serviceTier) serviceTier = snapshot.serviceTier;
          if (snapshot.reasoning && !sseReasoning) sseReasoning = snapshot.reasoning;
        }
        if (payload.type === "response.output_text.delta" && typeof payload.delta === "string") {
          text += payload.delta;
          sawDelta = true;
        }
        if (payload.type === "error" || payload.type === "response.failed") {
          const errObj = payload.error || payload.response?.error;
          streamError = (errObj?.message || JSON.stringify(errObj || payload)).slice(0, 300);
          break;
        }
        if (payload.type === "response.completed" || payload.type === "response.done") {
          if (payload.response?.usage) usage = payload.response.usage;
          break;
        }
      }
      if (sawDelta) emitChunk(false);
      if (usage || streamError || signal?.aborted) break;
    }
  } finally {
    emitChunk(true);
    try { await reader.cancel(); } catch { /* best effort close */ }
    try { reader.releaseLock(); } catch { /* already released */ }
  }

  return {
    sseModels: [...sseModels],
    sseSafetyBuffering,
    serviceTier,
    sseReasoning,
    text,
    usage,
    error: streamError,
  };
}

function summarizeErrorBody(text, status) {
  if (!text) return `HTTP ${status || "error"}`;
  try {
    const parsed = JSON.parse(text);
    const msg = parsed?.error?.message || parsed?.detail || parsed?.message;
    if (typeof msg === "string" && msg.trim()) return msg.trim().slice(0, 300);
  } catch { /* plain text */ }
  return text.trim().slice(0, 300);
}

function resolveProviderName(provider, nodes = []) {
  const node = nodes.find((item) => item.id === provider);
  return node?.name || AI_PROVIDERS[provider]?.name || provider;
}

function extractUnifiedTextAndUsage(payload) {
  if (!payload || typeof payload !== "object") return { text: "", usage: null };
  let text = "";
  if (typeof payload.delta === "string" && payload.type === "response.output_text.delta") {
    text = payload.delta;
  } else if (payload.type === "content_block_delta" && payload.delta?.type === "text_delta" && typeof payload.delta.text === "string") {
    text = payload.delta.text;
  } else if (typeof payload.choices?.[0]?.delta?.content === "string") {
    text = payload.choices[0].delta.content;
  } else if (typeof payload.choices?.[0]?.message?.content === "string") {
    text = payload.choices[0].message.content;
  } else if (Array.isArray(payload.content)) {
    text = payload.content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("");
  } else if (typeof payload.output_text === "string") {
    text = payload.output_text;
  } else if (Array.isArray(payload.output)) {
    text = payload.output
      .flatMap((item) => (Array.isArray(item?.content) ? item.content : []))
      .filter((part) => part?.type === "output_text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("");
  } else {
    const parts = (payload.candidates || payload.response?.candidates)?.[0]?.content?.parts;
    if (Array.isArray(parts)) {
      text = parts.filter((part) => !part?.thought && typeof part?.text === "string").map((part) => part.text).join("");
    }
  }
  const rawUsage = payload.response?.usage || payload.message?.usage || payload.usage || payload.usageMetadata || payload.response?.usageMetadata || null;
  return { text, usage: rawUsage };
}

function mergeRawUsage(target, raw) {
  if (!raw || typeof raw !== "object") return target;
  const norm = normalizeProbeUsage(raw);
  if (!norm) return target;
  return {
    input_tokens: norm.input_tokens || target?.input_tokens || 0,
    output_tokens: norm.output_tokens || target?.output_tokens || 0,
    reasoning_tokens: norm.reasoning_tokens || target?.reasoning_tokens || 0,
  };
}

async function readUnifiedResponse(response, deadlineMs, { full = false, signal = null, onChunk = null } = {}) {
  const sseModels = new Set();
  let sseSafetyBuffering = undefined;
  let serviceTier = null;
  let sseReasoning = null;
  let text = "";
  let usage = null;
  let streamError = null;
  let eventsRead = 0;
  let lastEmitAt = 0;

  const emitChunk = (force = false) => {
    if (typeof onChunk !== "function") return;
    const now = Date.now();
    if (!force && now - lastEmitAt < PROGRESS_THROTTLE_MS) return;
    lastEmitAt = now;
    try {
      onChunk({ text, sseModels: [...sseModels], usage });
    } catch { /* ignore observer errors */ }
  };

  const contentType = (response?.headers?.get?.("content-type") || "").toLowerCase();
  if (contentType.includes("application/json") && !contentType.includes("text/event-stream")) {
    try {
      const payload = await response.json();
      const snapshot = parseSseRoutingSnapshot(payload);
      if (snapshot?.model) sseModels.add(snapshot.model);
      if (snapshot?.serviceTier) serviceTier = snapshot.serviceTier;
      if (snapshot?.reasoning) sseReasoning = snapshot.reasoning;
      if (Object.prototype.hasOwnProperty.call(snapshot || {}, "safetyBuffering")) {
        sseSafetyBuffering = snapshot.safetyBuffering;
      }
      if (payload?.error) {
        streamError = (payload.error?.message || JSON.stringify(payload.error)).slice(0, 300);
      }
      const extracted = extractUnifiedTextAndUsage(payload);
      text = extracted.text || "";
      usage = mergeRawUsage(usage, extracted.usage);
      eventsRead = 1;
      emitChunk(true);
    } catch (error) {
      streamError = `解析响应 JSON 失败：${error.message}`.slice(0, 300);
    }
    return { sseModels: [...sseModels], sseSafetyBuffering, serviceTier, sseReasoning, text, usage, error: streamError, eventsRead };
  }

  if (!response?.body) {
    return { sseModels: [], sseSafetyBuffering, serviceTier, sseReasoning, text, usage, error: null, eventsRead };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (Date.now() < deadlineMs && !signal?.aborted && (full || eventsRead < MAX_SSE_EVENTS)) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > MAX_SSE_BUFFER_BYTES) {
        buffer = buffer.slice(-MAX_SSE_BUFFER_BYTES);
        break;
      }
      let boundary;
      let shouldStop = false;
      let sawDelta = false;
      while ((boundary = /\r?\n\r?\n/.exec(buffer)) !== null) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const dataStr = frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n")
          .trim();
        if (!dataStr) continue;
        if (dataStr === "[DONE]") {
          shouldStop = true;
          break;
        }
        let payload;
        try {
          payload = JSON.parse(dataStr);
        } catch {
          continue;
        }
        eventsRead++;
        const snapshot = parseSseRoutingSnapshot(payload);
        if (snapshot) {
          if (snapshot.model) sseModels.add(snapshot.model);
          if (Object.prototype.hasOwnProperty.call(snapshot, "safetyBuffering") && sseSafetyBuffering === undefined) {
            sseSafetyBuffering = snapshot.safetyBuffering;
          }
          if (snapshot.serviceTier && !serviceTier) serviceTier = snapshot.serviceTier;
          if (snapshot.reasoning && !sseReasoning) sseReasoning = snapshot.reasoning;
        }
        const extracted = extractUnifiedTextAndUsage(payload);
        if (extracted.text) {
          text += extracted.text;
          sawDelta = true;
        }
        if (extracted.usage) usage = mergeRawUsage(usage, extracted.usage);

        if (payload.type === "error" || payload.type === "response.failed" || payload.error) {
          const errObj = payload.error || payload.response?.error;
          streamError = (errObj?.message || JSON.stringify(errObj || payload)).slice(0, 300);
          shouldStop = true;
          break;
        }
        if (payload.type === "response.completed" || payload.type === "response.done" || payload.type === "message_stop") {
          shouldStop = true;
          break;
        }
        if (!full && (sseModels.size > 0 || eventsRead >= MAX_SSE_EVENTS)) {
          shouldStop = true;
          break;
        }
      }
      if (sawDelta) emitChunk(false);
      if (shouldStop || signal?.aborted) break;
    }
  } finally {
    emitChunk(true);
    try { await reader.cancel(); } catch { /* best effort close */ }
    try { reader.releaseLock(); } catch { /* already released */ }
  }

  return {
    sseModels: [...sseModels],
    sseSafetyBuffering,
    serviceTier,
    sseReasoning,
    text,
    usage,
    error: streamError,
    eventsRead,
  };
}

function buildUnifiedProbeRequest({
  connection,
  accessToken,
  provider,
  requestedModel,
  upstreamModel,
  effort,
  promptText,
  maxTokens = null,
  includeUsage = false,
}) {
  const credentials = {
    ...connection,
    connectionId: connection.id,
    accessToken: accessToken || connection.accessToken || "",
    apiKey: connection.apiKey || "",
    copilotToken: connection.providerSpecificData?.copilotToken,
    providerSpecificData: connection.providerSpecificData || {},
  };
  const sourceBody = {
    model: upstreamModel,
    stream: true,
    messages: [{ role: "user", content: promptText }],
    ...(effort && effort !== "none" && ALLOWED_EFFORTS.has(effort) ? { reasoning_effort: effort } : {}),
    ...(Number.isFinite(maxTokens) && maxTokens > 0 ? { max_tokens: maxTokens } : {}),
  };
  const alias = PROVIDER_ID_TO_ALIAS[provider] || provider;
  const modelLookup = requestedModel || upstreamModel;
  const modelTargetFormat = getModelTargetFormat(alias, modelLookup);
  const modelSupportedFormats = getModelSupportedFormats(alias, modelLookup);
  const runtimeTransport = resolveTransport(provider, FORMATS.OPENAI, sourceBody);
  const modelTargetTransport = modelTargetFormat ? resolveTransport(provider, modelTargetFormat) : null;
  const useTransport = (!modelSupportedFormats || modelSupportedFormats.includes(runtimeTransport?.format || FORMATS.OPENAI))
    ? runtimeTransport
    : modelTargetTransport;
  const targetFormat = useTransport?.format || modelTargetFormat || getTargetFormat(provider, credentials);
  if (useTransport) credentials.runtimeTransport = useTransport;

  if (includeUsage && targetFormat === FORMATS.OPENAI && !String(provider).startsWith("bedrock")) {
    sourceBody.stream_options = { include_usage: true };
  }

  const executor = getExecutor(provider);
  let translatedBody = translateRequest(FORMATS.OPENAI, targetFormat, upstreamModel, sourceBody, true, credentials, provider);
  if (!translatedBody || typeof translatedBody !== "object") translatedBody = sourceBody;
  if (includeUsage && targetFormat === FORMATS.OPENAI && !String(provider).startsWith("bedrock") && !translatedBody.stream_options) {
    translatedBody.stream_options = { include_usage: true };
  }
  delete translatedBody._toolNameMap;
  delete translatedBody._customToolNames;
  translatedBody.model = upstreamModel;
  return { executor, credentials, targetFormat, translatedBody };
}

async function sendUnifiedProbe({ executor, credentials, provider, upstreamModel, translatedBody, signal, proxyOptions, fetchImpl }) {
  if (fetchImpl === proxyAwareFetch && hasSpecializedExecutor(provider) && typeof executor.execute === "function") {
    const execResult = await executor.execute({
      model: upstreamModel,
      body: translatedBody,
      stream: true,
      credentials,
      signal,
      proxyOptions,
    });
    return execResult.response;
  }
  const transformedBody = executor.transformRequest(upstreamModel, translatedBody, true, credentials);
  const url = executor.buildUrl(upstreamModel, true, 0, credentials);
  const headers = executor.buildHeaders(credentials, true, url, upstreamModel, transformedBody);
  return fetchImpl(
    url,
    {
      method: "POST",
      headers,
      body: JSON.stringify(transformedBody),
      signal,
    },
    proxyOptions
  );
}

export async function probeCodexAccountRouting({
  connectionId,
  model,
  effort = "low",
  fingerprint = true,
  fetchImpl = proxyAwareFetch,
  refreshImpl = refreshProviderCredentials,
  challengeGenerator = generateFingerprintChallenges,
  fingerprintScorer = scoreFingerprintOutputs,
  signal = null,
  onProgress = null,
}) {
  const checkedAt = new Date().toISOString();
  const startedAt = Date.now();
  const connection = await getProviderConnectionById(connectionId);
  if (!connection) {
    return {
      connectionId,
      accountName: connectionId,
      provider: "codex",
      providerName: "OpenAI Codex",
      requestedModel: model,
      expectedModel: normalizeCodexModelId(model),
      effort,
      probeMode: fingerprint ? "fingerprint" : "protocol",
      status: null,
      ttfbMs: null,
      elapsedMs: Date.now() - startedAt,
      checkedAt,
      verdict: "error",
      reasons: ["account_not_found"],
      error: "账号不存在。",
    };
  }

  const provider = connection.provider || "codex";
  const isCodex = provider === "codex";
  const nodes = isCodex ? [] : await getProviderNodes().catch(() => []);
  const providerName = resolveProviderName(provider, nodes);
  const accountName = connection.displayName || connection.name || connection.email || connection.id;
  const executor = isCodex ? null : getExecutor(provider);
  const codexBasePayload = isCodex ? buildProbePayload(model, effort, randomUUID()) : null;
  const upstreamModel = isCodex
    ? codexBasePayload.upstreamModel
    : normalizeRoutingModelId(provider, getModelUpstreamId(provider, model));
  const normalizedEffort = isCodex
    ? codexBasePayload.effort
    : (effort && ALLOWED_EFFORTS.has(effort) ? effort : "");
  const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
  const timeoutMs = fingerprint ? FINGERPRINT_CHALLENGE_TIMEOUT_MS : PROBE_TIMEOUT_MS;
  const refreshSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)])
    : AbortSignal.timeout(PROBE_TIMEOUT_MS);
  const proxyOptions = {
    proxyPoolId: proxyConfig.proxyPoolId || null,
    connectionProxyEnabled: proxyConfig.connectionProxyEnabled,
    connectionProxyUrl: proxyConfig.connectionProxyUrl,
    connectionNoProxy: proxyConfig.connectionNoProxy,
    vercelRelayUrl: proxyConfig.vercelRelayUrl || "",
    strictProxy: proxyConfig.strictProxy === true,
    signal: refreshSignal,
  };

  let accessToken = connection.accessToken;
  let effectiveConnection = connection;
  const isVertexSa = (provider === "vertex" || provider === "vertex-partner") && Boolean(parseVertexSaJson(connection.apiKey));
  try {
    if ((!accessToken || shouldRefreshCredentials(provider, connection)) && (connection.refreshToken || isVertexSa)) {
      safeEmitProgress(onProgress, { phase: "refreshing", activity: "正在刷新账号凭据…" });
      const refreshed = await refreshImpl(provider, connection, null, proxyOptions);
      if (refreshed?.accessToken || refreshed?.apiKey || refreshed?.copilotToken || refreshed?.providerSpecificData) {
        if (refreshed.accessToken) accessToken = refreshed.accessToken;
        const mergedPsd = {
          ...(connection.providerSpecificData || {}),
          ...(refreshed.providerSpecificData || {}),
          ...(refreshed.copilotToken ? { copilotToken: refreshed.copilotToken } : {}),
          ...(refreshed.copilotTokenExpiresAt ? { copilotTokenExpiresAt: refreshed.copilotTokenExpiresAt } : {}),
        };
        const patch = {
          ...(refreshed.accessToken ? { accessToken: refreshed.accessToken } : {}),
          ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
          ...(refreshed.expiresAt ? { expiresAt: refreshed.expiresAt } : {}),
          ...(refreshed.expiresIn ? { expiresIn: refreshed.expiresIn } : {}),
          ...(refreshed.idToken ? { idToken: refreshed.idToken } : {}),
          ...(refreshed.apiKey ? { apiKey: refreshed.apiKey } : {}),
          ...(refreshed.projectId ? { projectId: refreshed.projectId } : {}),
          ...(refreshed.lastRefreshAt ? { lastRefreshAt: refreshed.lastRefreshAt } : {}),
          ...((refreshed.providerSpecificData || refreshed.copilotToken || refreshed.copilotTokenExpiresAt)
            ? { providerSpecificData: mergedPsd }
            : {}),
        };
        effectiveConnection = {
          ...connection,
          ...patch,
          ...(patch.providerSpecificData ? { providerSpecificData: mergedPsd } : {}),
        };
        // Persist refreshed OAuth tokens + lastRefreshAt + extended metadata without dropping providerSpecificData.
        await updateProviderConnection(connection.id, patch).catch(() => {});
      }
    }
  } catch (error) {
    const isAborted = error?.name === "TimeoutError" || error?.name === "AbortError" || refreshSignal.aborted;
    return {
      connectionId,
      accountName,
      provider,
      providerName,
      email: connection.email || "",
      enabled: connection.isActive !== false,
      requestedModel: model,
      expectedModel: upstreamModel,
      effort: normalizedEffort,
      probeMode: fingerprint ? "fingerprint" : "protocol",
      status: null,
      ttfbMs: null,
      elapsedMs: Date.now() - startedAt,
      checkedAt,
      verdict: "error",
      reasons: [isAborted ? (signal?.aborted ? "cancelled" : "timeout") : "token_refresh_failed"],
      error: (isAborted
        ? (signal?.aborted ? "检测已取消。" : "刷新凭据超时。")
        : `刷新凭据失败：${error.message}`).slice(0, 300),
    };
  }

  const optionalCredField = AI_PROVIDERS[provider]?.apiKeyOptionalWith || PROVIDERS[provider]?.apiKeyOptionalWith;
  const hasOptionalAuth = Boolean(optionalCredField && effectiveConnection.providerSpecificData?.[optionalCredField]);
  const hasCopilotToken = Boolean(effectiveConnection.providerSpecificData?.copilotToken);
  const hasCredential = Boolean(
    accessToken ||
    (!isCodex && (effectiveConnection.apiKey || hasOptionalAuth || hasCopilotToken || executor?.noAuth))
  );
  if (!hasCredential) {
    return {
      connectionId,
      accountName,
      provider,
      providerName,
      email: connection.email || "",
      enabled: connection.isActive !== false,
      requestedModel: model,
      expectedModel: upstreamModel,
      effort: normalizedEffort,
      probeMode: fingerprint ? "fingerprint" : "protocol",
      status: null,
      ttfbMs: null,
      elapsedMs: Date.now() - startedAt,
      checkedAt,
      verdict: "error",
      reasons: ["missing_credentials"],
      error: isCodex ? "账号缺少可用的 accessToken。" : "账号缺少可用的凭据（accessToken / apiKey）。",
    };
  }

  // Fast protocol-only mode (1 minimal request, stop after first SSE event).
  if (!fingerprint) {
    const probeSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    const reqProxyOptions = { ...proxyOptions, signal: probeSignal };
    safeEmitProgress(onProgress, {
      phase: "protocol",
      currentRound: 1,
      totalRounds: 1,
      completedRounds: 0,
      activity: "第 1/1 轮 · 发送协议探测请求…",
    });

    try {
      let response;
      if (isCodex) {
        const sessionId = randomUUID();
        const headers = buildProbeHeaders(connection, accessToken, sessionId);
        const body = { ...codexBasePayload.body, prompt_cache_key: sessionId };
        response = await fetchImpl(
          PROVIDERS.codex.baseUrl,
          {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: probeSignal,
          },
          reqProxyOptions
        );
      } else {
        const req = buildUnifiedProbeRequest({
          connection: effectiveConnection,
          accessToken,
          provider,
          requestedModel: model,
          upstreamModel,
          effort: normalizedEffort,
          promptText: "Reply OK",
          maxTokens: 32,
          includeUsage: false,
        });
        response = await sendUnifiedProbe({
          executor: req.executor,
          credentials: req.credentials,
          provider,
          upstreamModel,
          translatedBody: req.translatedBody,
          signal: probeSignal,
          proxyOptions: reqProxyOptions,
          fetchImpl,
        });
      }
      const ttfbMs = Date.now() - startedAt;
      const headerInfo = extractCodexRoutingHeaders(response.headers);
      safeEmitProgress(onProgress, {
        phase: "streaming",
        currentRound: 1,
        totalRounds: 1,
        completedRounds: 0,
        ttfbMs,
        activity: "第 1/1 轮 · 正在读取响应头与首包…",
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        const evaluation = evaluateCodexRoutingCheck({
          provider,
          requestedModel: model,
          expectedModel: upstreamModel,
          status: response.status,
          ...headerInfo,
          error: `HTTP ${response.status}`,
        });
        return {
          connectionId,
          accountName,
          provider,
          providerName,
          email: connection.email || "",
          enabled: connection.isActive !== false,
          requestedModel: model,
          expectedModel: upstreamModel,
          effort: normalizedEffort,
          probeMode: "protocol",
          status: response.status,
          ttfbMs,
          elapsedMs: Date.now() - startedAt,
          checkedAt,
          ...headerInfo,
          sseModels: [],
          actualModel: headerInfo.headerModel || null,
          sseSafetyBuffering: null,
          serviceTier: null,
          sseReasoning: null,
          fingerprint: null,
          usage: null,
          generationMs: null,
          outputTokPerSec: null,
          okSamples: 0,
          totalSamples: 1,
          verdict: evaluation.verdict,
          reasons: evaluation.reasons,
          error: summarizeErrorBody(errorText, response.status),
        };
      }

      const sse = isCodex
        ? await readFirstSseEvents(response, startedAt + timeoutMs)
        : await readUnifiedResponse(response, startedAt + timeoutMs, {
            full: false,
            signal: probeSignal,
            onChunk: (chunk) => {
              const norm = normalizeProbeUsage(chunk.usage);
              const textLen = (chunk.text || "").length;
              const liveTokens = norm?.output_tokens || estimateStreamTokens(textLen);
              const genMs = Math.max(200, Date.now() - (startedAt + ttfbMs));
              safeEmitProgress(onProgress, {
                phase: "streaming",
                currentRound: 1,
                totalRounds: 1,
                completedRounds: 0,
                ttfbMs,
                lastOutputAt: textLen ? new Date().toISOString() : undefined,
                outputTail: textLen ? `${sanitizeRoundDivider(1, 1)}${chunk.text}`.slice(-MAX_LIVE_OUTPUT_CHARS) : undefined,
                streamChars: textLen,
                liveOutputTokens: liveTokens,
                liveOutputTokensEstimated: !norm?.output_tokens && textLen > 0,
                liveTokensPerSec: computeLiveTokPerSec(liveTokens, genMs),
                activity: "第 1/1 轮 · 正在接收流式响应…",
              });
            },
          });
      const sseError = sse.error || null;
      const mismatchedSseModel = sse.sseModels.find((m) => m !== upstreamModel) || null;
      const { actualModel, mismatchSource } = resolveActualCodexModel({
        provider,
        requestedModel: upstreamModel,
        headerModel: headerInfo.headerModel,
        sseModel: mismatchedSseModel || sse.sseModels[0] || null,
      });
      const evaluation = evaluateCodexRoutingCheck({
        provider,
        requestedModel: model,
        expectedModel: upstreamModel,
        status: response.status,
        headerModel: headerInfo.headerModel,
        sseModels: sse.sseModels,
        safetyBufferingEnabled: headerInfo.safetyBufferingEnabled,
        safetyBufferingFasterModel: headerInfo.safetyBufferingFasterModel,
        sseSafetyBuffering: sse.sseSafetyBuffering,
        error: sseError,
      });

      return {
        connectionId,
        accountName,
        provider,
        providerName,
        email: connection.email || "",
        enabled: connection.isActive !== false,
        requestedModel: model,
        expectedModel: upstreamModel,
        effort: normalizedEffort,
        probeMode: "protocol",
        status: response.status,
        ttfbMs,
        elapsedMs: Date.now() - startedAt,
        generationMs: null,
        outputTokPerSec: null,
        okSamples: sseError ? 0 : 1,
        totalSamples: 1,
        checkedAt,
        ...headerInfo,
        sseModels: sse.sseModels,
        actualModel,
        ...(mismatchSource ? { mismatchSource } : {}),
        sseSafetyBuffering: sse.sseSafetyBuffering === undefined ? null : Boolean(sse.sseSafetyBuffering),
        serviceTier: sse.serviceTier,
        sseReasoning: sse.sseReasoning,
        fingerprint: null,
        usage: sse.usage || null,
        verdict: evaluation.verdict,
        reasons: evaluation.reasons,
        error: sseError,
      };
    } catch (error) {
      const isCancelled = Boolean(signal?.aborted);
      const isTimeout = !isCancelled && (error?.name === "TimeoutError" || error?.name === "AbortError");
      return {
        connectionId,
        accountName,
        provider,
        providerName,
        email: connection.email || "",
        enabled: connection.isActive !== false,
        requestedModel: model,
        expectedModel: upstreamModel,
        effort: normalizedEffort,
        probeMode: "protocol",
        status: null,
        ttfbMs: null,
        elapsedMs: Date.now() - startedAt,
        checkedAt,
        verdict: "error",
        reasons: [isCancelled ? "cancelled" : isTimeout ? "timeout" : "network_error"],
        error: (isCancelled ? "检测已取消。" : isTimeout ? "探测请求超时。" : error?.message || "网络请求失败。").slice(0, 300),
      };
    }
  }

  // Fingerprint + protocol combined mode (3 sequential numeric challenges via lmfpd-sdk offline scorer).
  safeEmitProgress(onProgress, {
    phase: "preparing",
    currentRound: 0,
    totalRounds: FINGERPRINT_CHALLENGE_COUNT,
    completedRounds: 0,
    activity: "正在生成指纹挑战…",
  });
  let challenges;
  try {
    challenges = await challengeGenerator(FINGERPRINT_CHALLENGE_COUNT);
  } catch (error) {
    return {
      connectionId,
      accountName,
      provider,
      providerName,
      email: connection.email || "",
      enabled: connection.isActive !== false,
      requestedModel: model,
      expectedModel: upstreamModel,
      effort: normalizedEffort,
      probeMode: "fingerprint",
      status: null,
      ttfbMs: null,
      elapsedMs: Date.now() - startedAt,
      checkedAt,
      verdict: "error",
      reasons: ["fingerprint_init_failed"],
      error: `初始化指纹探针失败：${error.message}`.slice(0, 300),
    };
  }

  // Run the 3 fingerprint challenges sequentially per account to avoid triggering
  // per-account rate limits/queue timeouts on throttled accounts (multi-account
  // runs still execute concurrently via the worker pool).
  const sampleResults = [];
  const totalRounds = challenges.length;
  let previewBase = "";
  let completedStreamChars = 0;
  let completedOutputTokens = 0;
  let completedGenMs = 0;
  let bestTtfbMs = null;

  for (let idx = 0; idx < totalRounds; idx++) {
    const challenge = challenges[idx];
    const round = idx + 1;
    if (signal?.aborted) break;
    const cStart = Date.now();
    const challengeSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(FINGERPRINT_CHALLENGE_TIMEOUT_MS)])
      : AbortSignal.timeout(FINGERPRINT_CHALLENGE_TIMEOUT_MS);
    const cProxyOptions = { ...proxyOptions, signal: challengeSignal };
    const roundPreviewHeader = `${previewBase}${sanitizeRoundDivider(round, totalRounds)}`.slice(-MAX_LIVE_OUTPUT_CHARS);
    safeEmitProgress(onProgress, {
      phase: "requesting",
      currentRound: round,
      totalRounds,
      completedRounds: idx,
      ttfbMs: bestTtfbMs,
      outputTail: roundPreviewHeader,
      streamChars: completedStreamChars,
      liveOutputTokens: completedOutputTokens,
      liveOutputTokensEstimated: false,
      liveTokensPerSec: computeLiveTokPerSec(completedOutputTokens, completedGenMs),
      activity: `第 ${round}/${totalRounds} 轮 · 发送指纹挑战请求…`,
    });

    try {
      let response;
      if (isCodex) {
        const sessionId = randomUUID();
        const headers = buildProbeHeaders(connection, accessToken, sessionId);
        const { body } = buildProbePayload(model, effort, sessionId, challenge.prompt);
        response = await fetchImpl(
          PROVIDERS.codex.baseUrl,
          {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: challengeSignal,
          },
          cProxyOptions
        );
      } else {
        const req = buildUnifiedProbeRequest({
          connection: effectiveConnection,
          accessToken,
          provider,
          requestedModel: model,
          upstreamModel,
          effort: normalizedEffort,
          promptText: challenge.prompt,
          includeUsage: true,
        });
        response = await sendUnifiedProbe({
          executor: req.executor,
          credentials: req.credentials,
          provider,
          upstreamModel,
          translatedBody: req.translatedBody,
          signal: challengeSignal,
          proxyOptions: cProxyOptions,
          fetchImpl,
        });
      }
      const ttfbMs = Date.now() - cStart;
      bestTtfbMs = bestTtfbMs === null ? ttfbMs : Math.min(bestTtfbMs, ttfbMs);
      const headerInfo = extractCodexRoutingHeaders(response.headers);
      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        const errSummary = summarizeErrorBody(errorText, response.status);
        previewBase = `${roundPreviewHeader}[本轮失败: ${errSummary}]`.slice(-MAX_LIVE_OUTPUT_CHARS);
        sampleResults.push({
          expected_count: challenge.expected_count,
          status: response.status,
          ttfbMs,
          elapsedMs: Date.now() - cStart,
          headerInfo,
          sseModels: [],
          sseSafetyBuffering: undefined,
          serviceTier: null,
          sseReasoning: null,
          text: "",
          usage: null,
          error: errSummary,
        });
        safeEmitProgress(onProgress, {
          phase: "requesting",
          currentRound: round,
          totalRounds,
          completedRounds: round,
          ttfbMs: bestTtfbMs,
          outputTail: previewBase,
          activity: `第 ${round}/${totalRounds} 轮失败，继续下一轮…`,
        });
        continue;
      }

      let streamStartedAt = Date.now();
      let firstTextAt = null;
      safeEmitProgress(onProgress, {
        phase: "streaming",
        currentRound: round,
        totalRounds,
        completedRounds: idx,
        ttfbMs: bestTtfbMs,
        outputTail: roundPreviewHeader,
        activity: `第 ${round}/${totalRounds} 轮 · 已连接，等待流式输出…`,
      });

      const handleChunk = (chunk) => {
        const chunkText = chunk?.text || "";
        if (chunkText && firstTextAt === null) firstTextAt = Date.now();
        const roundNormUsage = normalizeProbeUsage(chunk?.usage);
        const reportedRoundTokens = roundNormUsage?.output_tokens || 0;
        const estimatedRoundTokens = reportedRoundTokens > 0 ? 0 : estimateStreamTokens(chunkText.length);
        const liveTokens = completedOutputTokens + reportedRoundTokens + estimatedRoundTokens;
        const totalChars = completedStreamChars + chunkText.length;
        const roundGenMs = firstTextAt !== null
          ? Math.max(200, Date.now() - firstTextAt)
          : Math.max(200, Date.now() - streamStartedAt);
        const combinedTail = `${roundPreviewHeader}${chunkText}`.slice(-MAX_LIVE_OUTPUT_CHARS);
        safeEmitProgress(onProgress, {
          phase: "streaming",
          currentRound: round,
          totalRounds,
          completedRounds: idx,
          ttfbMs: bestTtfbMs,
          ...(chunkText ? { lastOutputAt: new Date().toISOString() } : {}),
          outputTail: combinedTail,
          streamChars: totalChars,
          liveOutputTokens: liveTokens,
          liveOutputTokensEstimated: estimatedRoundTokens > 0,
          liveTokensPerSec: computeLiveTokPerSec(liveTokens, completedGenMs + (chunkText ? roundGenMs : 0)),
          activity: `第 ${round}/${totalRounds} 轮 · 正在接收流式输出…`,
        });
      };

      const sse = isCodex
        ? await readFullChallengeSse(response, cStart + FINGERPRINT_CHALLENGE_TIMEOUT_MS, { signal: challengeSignal, onChunk: handleChunk })
        : await readUnifiedResponse(response, cStart + FINGERPRINT_CHALLENGE_TIMEOUT_MS, { full: true, signal: challengeSignal, onChunk: handleChunk });
      const elapsedRoundMs = Date.now() - cStart;
      const roundText = sse.text || "";
      completedStreamChars += roundText.length;
      const roundNormUsage = normalizeProbeUsage(sse.usage);
      const roundOutTokens = roundNormUsage?.output_tokens || 0;
      completedOutputTokens += roundOutTokens;
      const roundGenMs = elapsedRoundMs > ttfbMs && (elapsedRoundMs - ttfbMs) >= 100
        ? elapsedRoundMs - ttfbMs
        : elapsedRoundMs;
      if (roundOutTokens > 0) completedGenMs += roundGenMs;
      previewBase = `${roundPreviewHeader}${roundText}${sse.error ? `\n[本轮异常: ${sse.error}]` : ""}`.slice(-MAX_LIVE_OUTPUT_CHARS);
      sampleResults.push({
        expected_count: challenge.expected_count,
        status: response.status,
        ttfbMs,
        elapsedMs: elapsedRoundMs,
        headerInfo,
        ...sse,
      });
      safeEmitProgress(onProgress, {
        phase: "streaming",
        currentRound: round,
        totalRounds,
        completedRounds: round,
        ttfbMs: bestTtfbMs,
        ...(roundText ? { lastOutputAt: new Date().toISOString() } : {}),
        outputTail: previewBase,
        streamChars: completedStreamChars,
        liveOutputTokens: completedOutputTokens,
        liveOutputTokensEstimated: false,
        liveTokensPerSec: computeLiveTokPerSec(completedOutputTokens, completedGenMs),
        activity: sse.error
          ? `第 ${round}/${totalRounds} 轮异常，继续下一轮…`
          : round < totalRounds
            ? `第 ${round}/${totalRounds} 轮完成，准备下一轮…`
            : `第 ${round}/${totalRounds} 轮完成`,
      });
    } catch (error) {
      const isCancelled = Boolean(signal?.aborted);
      const isTimeout = !isCancelled && (error?.name === "TimeoutError" || error?.name === "AbortError");
      const errSummary = (isCancelled ? "检测已取消。" : isTimeout ? "指纹采样超时。" : error?.message || "网络请求失败。").slice(0, 300);
      previewBase = `${roundPreviewHeader}[本轮失败: ${errSummary}]`.slice(-MAX_LIVE_OUTPUT_CHARS);
      sampleResults.push({
        expected_count: challenge.expected_count,
        status: null,
        ttfbMs: null,
        elapsedMs: Date.now() - cStart,
        headerInfo: null,
        sseModels: [],
        sseSafetyBuffering: undefined,
        serviceTier: null,
        sseReasoning: null,
        text: "",
        usage: null,
        error: errSummary,
      });
      safeEmitProgress(onProgress, {
        phase: "requesting",
        currentRound: round,
        totalRounds,
        completedRounds: round,
        outputTail: previewBase,
        activity: isCancelled ? "正在停止检测…" : `第 ${round}/${totalRounds} 轮失败：${errSummary}`,
      });
      if (isCancelled) break;
    }
  }

  const okSample = sampleResults.find((s) => s.status >= 200 && s.status < 300) || null;
  const anyWithHeaders = okSample || sampleResults.find((s) => s.headerInfo) || null;
  const headerInfo = anyWithHeaders?.headerInfo || extractCodexRoutingHeaders(null);
  const allSseModels = [...new Set(sampleResults.flatMap((s) => s.sseModels || []))];
  const sseSafetyBuffering = sampleResults.find((s) => s.sseSafetyBuffering !== undefined)?.sseSafetyBuffering;
  const serviceTier = sampleResults.find((s) => s.serviceTier)?.serviceTier || null;
  const sseReasoning = sampleResults.find((s) => s.sseReasoning)?.sseReasoning || null;
  const ttfbs = sampleResults.map((s) => s.ttfbMs).filter((n) => typeof n === "number");
  const ttfbMs = ttfbs.length ? Math.min(...ttfbs) : null;

  const usage = sampleResults.reduce((acc, s) => {
    const norm = normalizeProbeUsage(s.usage);
    if (!norm) return acc;
    acc.input_tokens += norm.input_tokens;
    acc.output_tokens += norm.output_tokens;
    acc.reasoning_tokens += norm.reasoning_tokens;
    return acc;
  }, { input_tokens: 0, output_tokens: 0, reasoning_tokens: 0 });
  const hasUsage = usage.input_tokens > 0 || usage.output_tokens > 0;

  const validOutputs = sampleResults
    .filter((s) => typeof s.text === "string" && s.text.trim())
    .map((s) => ({ text: s.text, expected_count: s.expected_count }));

  let fingerprintResult = null;
  let scoringError = null;
  if (validOutputs.length > 0 && !signal?.aborted) {
    safeEmitProgress(onProgress, {
      phase: "scoring",
      currentRound: totalRounds,
      totalRounds,
      completedRounds: totalRounds,
      activity: "正在进行离线指纹评分…",
      outputTail: previewBase,
    });
    try {
      fingerprintResult = await fingerprintScorer(validOutputs, { expectedOutputs: challenges.length });
    } catch (error) {
      scoringError = `指纹打分失败：${error.message}`.slice(0, 300);
    }
  }

  const firstError = sampleResults.find((s) => s.error)?.error || null;
  const status = okSample?.status ?? sampleResults.find((s) => s.status != null)?.status ?? null;
  const fatalError = !okSample ? (firstError || "探测请求失败。") : null;

  const mismatchedSseModel = allSseModels.find((m) => m !== upstreamModel) || null;
  const protocolResolved = resolveActualCodexModel({
    provider,
    requestedModel: upstreamModel,
    headerModel: headerInfo.headerModel,
    sseModel: mismatchedSseModel || allSseModels[0] || null,
  });

  const fpHasPrediction = fingerprintResult && ["scored", "partial"].includes(fingerprintResult.decision) && fingerprintResult.prediction;
  const fpMismatch = Boolean(fpHasPrediction && normalizeRoutingModelId(provider, fingerprintResult.prediction) !== upstreamModel);

  const actualModel = fpHasPrediction
    ? fingerprintResult.prediction
    : protocolResolved.actualModel;
  const mismatchSource = fpMismatch && protocolResolved.mismatchSource
    ? "both"
    : fpMismatch
      ? "fingerprint"
      : protocolResolved.mismatchSource;

  const evaluation = evaluateCodexRoutingCheck({
    provider,
    requestedModel: model,
    expectedModel: upstreamModel,
    status,
    headerModel: headerInfo.headerModel,
    sseModels: allSseModels,
    safetyBufferingEnabled: headerInfo.safetyBufferingEnabled,
    safetyBufferingFasterModel: headerInfo.safetyBufferingFasterModel,
    sseSafetyBuffering,
    fingerprint: fingerprintResult,
    error: fatalError,
  });

  const okSamples = sampleResults.filter((s) => s.status >= 200 && s.status < 300).length;
  const totalSamples = challenges.length;
  const normalizedSamples = sampleResults.map((s) => ({ ...s, usage: normalizeProbeUsage(s.usage) }));
  const throughput = computeCodexOutputTokPerSecFromSamples(normalizedSamples);

  return {
    connectionId,
    accountName,
    provider,
    providerName,
    email: connection.email || "",
    enabled: connection.isActive !== false,
    requestedModel: model,
    expectedModel: upstreamModel,
    effort: normalizedEffort,
    probeMode: "fingerprint",
    status,
    ttfbMs,
    elapsedMs: Date.now() - startedAt,
    generationMs: throughput.generationMs,
    outputTokPerSec: throughput.outputTokPerSec,
    okSamples,
    totalSamples,
    checkedAt,
    ...headerInfo,
    sseModels: allSseModels,
    actualModel,
    ...(mismatchSource ? { mismatchSource } : {}),
    sseSafetyBuffering: sseSafetyBuffering === undefined ? null : Boolean(sseSafetyBuffering),
    serviceTier,
    sseReasoning,
    fingerprint: fingerprintResult,
    sampleErrors: sampleResults.filter((s) => s.error).map((s) => s.error),
    usage: hasUsage ? usage : null,
    verdict: evaluation.verdict,
    reasons: evaluation.reasons,
    error: fatalError || scoringError || null,
  };
}

export async function listCodexRoutingChecks({ discoverModels = false } = {}) {
  initialize();
  const initialConnections = await getProviderConnections();
  const providers = await getTrialProviders(initialConnections, { discoverModels });
  // Re-read the live connection snapshot after async discovery so a newly added
  // account's result is never pruned due to a stale pre-await list.
  const allConnections = await getProviderConnections();
  const providerMap = new Map(providers.map((item) => [item.id, item]));
  const connections = allConnections.filter((c) => providerMap.has(c.provider));
  // Prune stale results belonging to deleted accounts so the store stays hygienic.
  if (!state.running && state.activeJobs.size === 0) {
    const liveIds = new Set(allConnections.map((c) => c.id));
    let pruned = false;
    for (const [storedKey, record] of state.results.entries()) {
      const ownerConnectionId = record?.connectionId || storedKey;
      if (!liveIds.has(ownerConnectionId)) {
        state.results.delete(storedKey);
        pruned = true;
      }
    }
    if (pruned) persist();
  }
  const appeals = await getAppealSummaries();
  const codexProvider = providerMap.get("codex") || providers[0] || null;
  const models = codexProvider?.models || [];
  const defaultModel =
    models.find((m) => m.id === "gpt-6.3-astra")?.id ||
    models.find((m) => m.id === "gpt-6.2-sol")?.id ||
    models.find((m) => m.id === "gpt-6.1-sol")?.id ||
    codexProvider?.defaultModel ||
    models[0]?.id ||
    "";

  const resultsByConnection = new Map();
  const overlayIds = new Set();
  for (const job of state.activeJobs.values()) {
    const publicJob = serializeActiveJob(job);
    overlayIds.add(publicJob.id);
    if (!resultsByConnection.has(publicJob.connectionId)) resultsByConnection.set(publicJob.connectionId, []);
    resultsByConnection.get(publicJob.connectionId).push(publicJob);
  }
  for (const [storedKey, stored] of state.results.entries()) {
    const ownerId = stored?.connectionId || storedKey;
    const resolvedId = stored?.id || buildRoutingCheckResultId({
      provider: stored?.provider || "codex",
      connectionId: ownerId,
      model: stored?.requestedModel || stored?.expectedModel || "",
      effort: typeof stored?.effort === "string" ? stored.effort : "",
    });
    if (overlayIds.has(resolvedId)) continue;
    if (!resultsByConnection.has(ownerId)) resultsByConnection.set(ownerId, []);
    resultsByConnection.get(ownerId).push(stored);
  }

  return {
    serverNow: Date.now(),
    running: state.running,
    stopping: state.stopping,
    parallel: state.parallel,
    activeBatch: buildActiveBatchSummary(),
    lastBatch: state.lastBatch,
    fingerprintBank: getFingerprintBankInfo(),
    providers,
    defaultProvider: codexProvider?.id || "",
    models,
    defaultModel,
    accounts: connections.map((connection) => {
      const providerId = connection.provider || "codex";
      const providerInfo = providerMap.get(providerId);
      const accountPlan = providerId === "codex" ? getAccountPlan(connection) : null;
      const results = (resultsByConnection.get(connection.id) || [])
        .map((stored) => {
          if (stored.status === "queued" || stored.status === "running") {
            return stored;
          }
          const resolvedId = stored.id || buildRoutingCheckResultId({
            provider: stored.provider || providerId || "codex",
            connectionId: connection.id,
            model: stored.requestedModel || stored.expectedModel || "",
            effort: typeof stored.effort === "string" ? stored.effort : "",
          });
          const normalized = {
            ...stored,
            id: resolvedId,
            connectionId: connection.id,
            provider: stored.provider || providerId || "codex",
            providerName: stored.providerName || providerInfo?.name || stored.provider || providerId || "codex",
            inCurrentBatch: state.batchResultIds.has(resolvedId),
            ...(stored.fingerprint ? { fingerprint: ensureFingerprintProbabilities(stored.fingerprint) } : {}),
          };
          if (normalized.outputTokPerSec !== undefined) return normalized;
          const computed = resolveCodexOutputTokPerSec(normalized);
          return {
            ...normalized,
            outputTokPerSec: computed,
            ...(computed !== null ? { outputTokPerSecEstimated: true } : {}),
          };
        })
        .sort((a, b) => Date.parse(b.checkedAt || 0) - Date.parse(a.checkedAt || 0));
      return {
        id: connection.id,
        name: connection.displayName || connection.name || connection.email || connection.id,
        email: connection.email || "",
        enabled: connection.isActive !== false,
        provider: providerId,
        providerName: providerInfo?.name || providerId,
        ...(accountPlan ? { accountPlan } : {}),
        ...getAccountQualityMetadata(connection),
        appealHistory: providerId === "codex" ? appeals[connection.id] || null : null,
        results,
        result: results[0] || null,
      };
    }),
  };
}

export function stopCodexRoutingChecks() {
  ensureStateShape();
  if (!state.running || !state.controller) return { stopping: false };
  state.stopping = true;
  // Drop queued jobs right away so they never linger as waiting cards while in-flight probes abort.
  for (const [id, job] of state.activeJobs.entries()) {
    if (job.batchId === state.batchId && job.status === "queued") {
      state.activeJobs.delete(id);
      if (state.batchStats) state.batchStats.cancelled += 1;
    }
  }
  state.controller.abort();
  return { stopping: true };
}

export async function startCodexRoutingChecks(input = {}, { probeFn = probeCodexAccountRouting, signal = null } = {}) {
  initialize();
  if (state.running) {
    throw Object.assign(new Error("路由检测正在执行，请等待本轮完成。"), { status: 409 });
  }
  const model = typeof input.model === "string" ? input.model.trim() : "";
  if (!model || !/^[^\s()[\]\x00-\x1f\x7f]{1,256}$/.test(model)) {
    throw Object.assign(new Error("请选择有效的模型。"), { status: 400 });
  }
  const requestedProvider = typeof input.provider === "string" && input.provider.trim() ? input.provider.trim() : null;
  const effort = typeof input.effort === "string" && ALLOWED_EFFORTS.has(input.effort) ? input.effort : "";
  const fingerprint = input.fingerprint !== false;
  const parallel = Number(input.parallel ?? DEFAULT_PARALLEL);
  if (!Number.isInteger(parallel) || parallel < 1 || parallel > MAX_PARALLEL) {
    throw Object.assign(new Error(`并发数必须为 1–${MAX_PARALLEL}。`), { status: 400 });
  }

  const controller = new AbortController();
  const batchSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const batchId = randomUUID();
  // Reserve the running lock before the first await so concurrent POST/DELETE cannot race.
  state.running = true;
  state.stopping = false;
  state.controller = controller;
  state.batchId = batchId;
  state.parallel = parallel;
  state.batchResultIds = new Set();

  let jobs = [];
  let batchStats;
  try {
    const allConnections = await getProviderConnections();
    const nodes = await getProviderNodes().catch(() => []);
    const connections = requestedProvider
      ? allConnections.filter((c) => c.provider === requestedProvider)
      : allConnections;
    let targetIds;
    if (input.all === true) {
      if (requestedProvider === "codex") {
        const codexCatalog = await resolveCodexCatalog(connections, { cachedOnly: true }).catch(() => null);
        const modelMeta = codexCatalog?.models?.find((m) => m.id === model);
        const allowedSet = modelMeta?.connectionIds?.length ? new Set(modelMeta.connectionIds) : null;
        targetIds = (allowedSet ? connections.filter((c) => allowedSet.has(c.id)) : connections).map((c) => c.id);
      } else {
        targetIds = connections.map((c) => c.id);
      }
    } else {
      targetIds = [...new Set(Array.isArray(input.ids) ? input.ids : [])].filter((id) => connections.some((c) => c.id === id));
    }
    if (!targetIds.length) {
      throw Object.assign(new Error("请选择至少一个匹配的账号。"), { status: 400 });
    }

    const connMap = new Map(connections.map((c) => [c.id, c]));
    const queuedAt = new Date().toISOString();
    const totalRounds = fingerprint ? FINGERPRINT_CHALLENGE_COUNT : 1;

    jobs = targetIds.map((id, queueIndex) => {
      const conn = connMap.get(id);
      const jobProvider = conn?.provider || requestedProvider || "codex";
      const isCodex = jobProvider === "codex";
      const expectedModel = isCodex
        ? normalizeCodexModelId(getModelUpstreamId("cx", model))
        : normalizeRoutingModelId(jobProvider, getModelUpstreamId(jobProvider, model));
      const normEffort = isCodex
        ? ((effort && ALLOWED_EFFORTS.has(effort) ? effort : "low"))
        : (effort && ALLOWED_EFFORTS.has(effort) ? effort : "");
      const resultId = buildRoutingCheckResultId({
        provider: jobProvider,
        connectionId: id,
        model,
        effort: normEffort,
      });
      const job = {
        id: resultId,
        runId: randomUUID(),
        batchId,
        queueIndex,
        connectionId: id,
        accountName: conn?.displayName || conn?.name || conn?.email || id,
        provider: jobProvider,
        providerName: resolveProviderName(jobProvider, nodes),
        requestedModel: model,
        expectedModel,
        effort: normEffort,
        probeMode: fingerprint ? "fingerprint" : "protocol",
        status: "queued",
        phase: "queued",
        currentRound: 0,
        totalRounds,
        completedRounds: 0,
        queuedAt,
        startedAt: null,
        lastOutputAt: null,
        activity: "等待可用检测位置",
        outputTail: "",
        streamChars: 0,
        liveOutputTokens: 0,
        liveOutputTokensEstimated: false,
        liveTokensPerSec: null,
        ttfbMs: null,
        error: null,
      };
      state.activeJobs.set(resultId, job);
      return job;
    });

    batchStats = {
      id: batchId,
      startedAt: queuedAt,
      finishedAt: null,
      total: jobs.length,
      completed: 0,
      failed: 0,
      cancelled: 0,
      aborted: false,
    };
    state.batchStats = batchStats;
  } catch (error) {
    for (const [id, job] of state.activeJobs.entries()) {
      if (job.batchId === batchId) state.activeJobs.delete(id);
    }
    if (state.controller === controller) {
      state.controller = null;
      state.running = false;
      state.stopping = false;
      state.batchId = null;
      state.parallel = null;
      state.batchStats = null;
      state.batchPromise = null;
    }
    throw error;
  }

  const results = [];
  let cursor = 0;
  const runBatch = async () => {
    try {
      const workers = Array.from({ length: Math.min(parallel, jobs.length) }, async () => {
        while (cursor < jobs.length) {
          const job = jobs[cursor++];
          if (batchSignal.aborted) {
            if (state.activeJobs.delete(job.id)) {
              batchStats.cancelled += 1;
            }
            continue;
          }
          const activeJob = state.activeJobs.get(job.id);
          if (!activeJob || activeJob.runId !== job.runId) continue;

          activeJob.status = "running";
          activeJob.phase = fingerprint ? "preparing" : "protocol";
          activeJob.startedAt = new Date().toISOString();
          activeJob.activity = fingerprint ? "正在启动指纹检测…" : "正在启动协议探测…";

          const onProgress = (patch) => {
            const current = state.activeJobs.get(job.id);
            if (!current || current.runId !== job.runId || current.status !== "running") return;
            for (const [key, value] of Object.entries(patch || {})) {
              if (value === undefined) continue;
              if (key === "outputTail" && typeof value === "string") {
                current.outputTail = value.slice(-MAX_LIVE_OUTPUT_CHARS);
              } else {
                current[key] = value;
              }
            }
          };

          let result;
          try {
            result = await probeFn({
              connectionId: job.connectionId,
              model: job.requestedModel,
              effort: job.effort,
              fingerprint,
              signal: batchSignal,
              onProgress,
            });
          } catch (error) {
            const isCancelled = Boolean(batchSignal.aborted);
            result = {
              connectionId: job.connectionId,
              accountName: job.accountName,
              provider: job.provider,
              providerName: job.providerName,
              requestedModel: job.requestedModel,
              expectedModel: job.expectedModel,
              effort: job.effort,
              probeMode: job.probeMode,
              status: null,
              ttfbMs: null,
              elapsedMs: activeJob.startedAt ? Date.now() - Date.parse(activeJob.startedAt) : null,
              checkedAt: new Date().toISOString(),
              verdict: "error",
              reasons: [isCancelled ? "cancelled" : "probe_exception"],
              error: (isCancelled ? "检测已取消。" : error?.message || "检测执行失败。").slice(0, 300),
            };
          }

          const resultProvider = result?.provider || job.provider || "codex";
          const resultModel = result?.requestedModel || job.requestedModel;
          const resultEffort = typeof result?.effort === "string" ? result.effort : job.effort;
          const resultId = buildRoutingCheckResultId({
            provider: resultProvider,
            connectionId: job.connectionId,
            model: resultModel,
            effort: resultEffort,
          });
          const storedRecord = {
            ...result,
            id: resultId,
            connectionId: job.connectionId,
            provider: resultProvider,
            effort: resultEffort,
          };

          state.activeJobs.delete(job.id);
          results.push(storedRecord);

          const isCancelled = Boolean(batchSignal.aborted) || Boolean(result?.reasons?.includes("cancelled"));
          if (isCancelled) {
            // Preserve any previously completed result for this composite key.
            batchStats.cancelled += 1;
          } else {
            state.results.set(resultId, storedRecord);
            state.batchResultIds.add(resultId);
            persist();
            if (storedRecord.verdict === "error") batchStats.failed += 1;
            else batchStats.completed += 1;
          }
        }
      });
      await Promise.all(workers);
      // Account for any remaining queued jobs not pulled before abort.
      for (const [id, job] of state.activeJobs.entries()) {
        if (job.batchId === batchId) {
          state.activeJobs.delete(id);
          batchStats.cancelled += 1;
        }
      }
      batchStats.aborted = Boolean(batchSignal.aborted);
      batchStats.finishedAt = new Date().toISOString();
      state.lastBatch = { ...batchStats };
      return { count: results.length, aborted: batchStats.aborted, results };
    } finally {
      for (const [id, job] of state.activeJobs.entries()) {
        if (job.batchId === batchId) state.activeJobs.delete(id);
      }
      if (state.controller === controller) {
        state.controller = null;
        state.running = false;
        state.stopping = false;
        state.batchId = null;
        state.parallel = null;
        state.batchStats = null;
      }
    }
  };

  const batchPromise = runBatch();
  batchPromise.catch((error) => {
    console.error("[CodexRoutingCheck] Background batch failed:", error.message);
  });
  state.batchPromise = batchPromise;

  return {
    accepted: true,
    batchId,
    count: jobs.length,
    parallel,
    jobIds: jobs.map((job) => job.id),
  };
}

export async function runCodexRoutingChecks(input = {}, options = {}) {
  await startCodexRoutingChecks(input, options);
  const promise = state.batchPromise;
  return promise ? await promise : { count: 0, aborted: false, results: [] };
}

function deleteByKeyOrLegacyConnectionId(target) {
  if (typeof target !== "string" || !target) return 0;
  if (state.results.delete(target)) return 1;
  let removed = 0;
  for (const [key, record] of state.results.entries()) {
    if (record?.connectionId === target) {
      state.results.delete(key);
      removed += 1;
    }
  }
  return removed;
}

export function deleteCodexRoutingChecks({ id = null, ids = null, all = false } = {}) {
  initialize();
  if (state.running) {
    throw Object.assign(new Error("路由检测正在执行，请等待完成或停止后再删除。"), { status: 409 });
  }
  if (all) {
    const count = state.results.size;
    state.results.clear();
    persist();
    return { deleted: count };
  }
  if (Array.isArray(ids)) {
    let deleted = 0;
    for (const item of new Set(ids)) {
      deleted += deleteByKeyOrLegacyConnectionId(item);
    }
    if (deleted > 0) persist();
    return { deleted };
  }
  if (id) {
    const deleted = deleteByKeyOrLegacyConnectionId(id);
    if (deleted > 0) persist();
    return { deleted };
  }
  return { deleted: 0 };
}
