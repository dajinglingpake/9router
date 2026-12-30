import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DATA_DIR } from "@/lib/dataDir";
import { getProviderConnectionById, getProviderConnections, updateProviderConnection } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { resolveCodexCatalog } from "@/lib/codexModels";
import { getAccountPlan } from "@/lib/accountPlan";
import { getAccountQualityMetadata } from "@/shared/utils/accountQuality.js";
import { getAppealSummaries } from "@/lib/accountAppeals/history";
import { PROVIDERS } from "open-sse/config/providers.js";
import { CODEX_DEFAULT_INSTRUCTIONS } from "open-sse/config/codexInstructions.js";
import { getModelUpstreamId, getProviderModels } from "open-sse/config/providerModels.js";
import { isCodexSparkModel } from "open-sse/config/codexConstants.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { refreshProviderCredentials, shouldRefreshCredentials } from "open-sse/services/oauthCredentialManager.js";
import {
  computeCodexOutputTokPerSecFromSamples,
  evaluateCodexRoutingCheck,
  extractCodexRoutingHeaders,
  normalizeCodexModelId,
  parseCodexSseRoutingSnapshot,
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
const ALLOWED_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

const state = globalThis.__ninerouterCodexRoutingChecks ||= {
  results: new Map(),
  loaded: false,
  running: false,
  controller: null,
};

function initialize() {
  if (state.loaded) return;
  try {
    if (fs.existsSync(STORE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STORE_FILE, "utf8"));
      if (parsed && typeof parsed === "object") {
        for (const [key, value] of Object.entries(parsed)) {
          if (value && typeof value === "object") state.results.set(key, value);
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
    "User-Agent": PROVIDERS.codex.headers?.["User-Agent"] || "codex_cli_rs/0.177.1",
    version: PROVIDERS.codex.headers?.version || "0.177.1",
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

async function readFullChallengeSse(response, deadlineMs) {
  const sseModels = new Set();
  let sseSafetyBuffering = undefined;
  let serviceTier = null;
  let sseReasoning = null;
  let text = "";
  let usage = null;
  let streamError = null;

  if (!response?.body) return { sseModels: [], sseSafetyBuffering, serviceTier, sseReasoning, text, usage, error: null };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (Date.now() < deadlineMs) {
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
      if (usage || streamError) break;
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
}) {
  const checkedAt = new Date().toISOString();
  const startedAt = Date.now();
  const connection = await getProviderConnectionById(connectionId);
  if (!connection || connection.provider !== "codex") {
    return {
      connectionId,
      accountName: connectionId,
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
      error: "账号不存在或不是 Codex 账号。",
    };
  }

  const accountName = connection.displayName || connection.name || connection.email || connection.id;
  const basePayload = buildProbePayload(model, effort, randomUUID());
  const { upstreamModel, effort: normalizedEffort } = basePayload;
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
  try {
    if ((!accessToken || shouldRefreshCredentials("codex", connection)) && connection.refreshToken) {
      const refreshed = await refreshImpl("codex", connection, null, proxyOptions);
      if (refreshed?.accessToken) {
        accessToken = refreshed.accessToken;
        // Persist refreshed OAuth tokens + lastRefreshAt so accounts do not rotate on every probe.
        await updateProviderConnection(connection.id, {
          accessToken: refreshed.accessToken,
          ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
          ...(refreshed.expiresAt ? { expiresAt: refreshed.expiresAt } : {}),
          ...(refreshed.idToken ? { idToken: refreshed.idToken } : {}),
          ...(refreshed.lastRefreshAt ? { lastRefreshAt: refreshed.lastRefreshAt } : {}),
        }).catch(() => {});
      }
    }
  } catch (error) {
    const isAborted = error?.name === "TimeoutError" || error?.name === "AbortError" || refreshSignal.aborted;
    return {
      connectionId,
      accountName,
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

  if (!accessToken) {
    return {
      connectionId,
      accountName,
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
      error: "账号缺少可用的 accessToken。",
    };
  }

  // Fast protocol-only mode (1 minimal request, stop after first SSE event).
  if (!fingerprint) {
    const probeSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    const reqProxyOptions = { ...proxyOptions, signal: probeSignal };
    const sessionId = randomUUID();
    const headers = buildProbeHeaders(connection, accessToken, sessionId);
    const body = { ...basePayload.body, prompt_cache_key: sessionId };

    try {
      const response = await fetchImpl(
        PROVIDERS.codex.baseUrl,
        {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: probeSignal,
        },
        reqProxyOptions
      );
      const ttfbMs = Date.now() - startedAt;
      const headerInfo = extractCodexRoutingHeaders(response.headers);

      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        const evaluation = evaluateCodexRoutingCheck({
          requestedModel: model,
          expectedModel: upstreamModel,
          status: response.status,
          ...headerInfo,
          error: `HTTP ${response.status}`,
        });
        return {
          connectionId,
          accountName,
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

      const sse = await readFirstSseEvents(response, startedAt + timeoutMs);
      const mismatchedSseModel = sse.sseModels.find((m) => m !== upstreamModel) || null;
      const { actualModel, mismatchSource } = resolveActualCodexModel({
        requestedModel: upstreamModel,
        headerModel: headerInfo.headerModel,
        sseModel: mismatchedSseModel || sse.sseModels[0] || null,
      });
      const evaluation = evaluateCodexRoutingCheck({
        requestedModel: model,
        expectedModel: upstreamModel,
        status: response.status,
        headerModel: headerInfo.headerModel,
        sseModels: sse.sseModels,
        safetyBufferingEnabled: headerInfo.safetyBufferingEnabled,
        safetyBufferingFasterModel: headerInfo.safetyBufferingFasterModel,
        sseSafetyBuffering: sse.sseSafetyBuffering,
      });

      return {
        connectionId,
        accountName,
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
        okSamples: 1,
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
        usage: null,
        verdict: evaluation.verdict,
        reasons: evaluation.reasons,
        error: null,
      };
    } catch (error) {
      const isCancelled = Boolean(signal?.aborted);
      const isTimeout = !isCancelled && (error?.name === "TimeoutError" || error?.name === "AbortError");
      return {
        connectionId,
        accountName,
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

  // Fingerprint + protocol combined mode (3 parallel numeric challenges via lmfpd-sdk offline scorer).
  let challenges;
  try {
    challenges = await challengeGenerator(FINGERPRINT_CHALLENGE_COUNT);
  } catch (error) {
    return {
      connectionId,
      accountName,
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

  const sampleResults = await Promise.all(
    challenges.map(async (challenge) => {
      const cStart = Date.now();
      const challengeSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(FINGERPRINT_CHALLENGE_TIMEOUT_MS)])
        : AbortSignal.timeout(FINGERPRINT_CHALLENGE_TIMEOUT_MS);
      const cProxyOptions = { ...proxyOptions, signal: challengeSignal };
      const sessionId = randomUUID();
      const headers = buildProbeHeaders(connection, accessToken, sessionId);
      const { body } = buildProbePayload(model, effort, sessionId, challenge.prompt);

      try {
        const response = await fetchImpl(
          PROVIDERS.codex.baseUrl,
          {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: challengeSignal,
          },
          cProxyOptions
        );
        const ttfbMs = Date.now() - cStart;
        const headerInfo = extractCodexRoutingHeaders(response.headers);
        if (!response.ok) {
          const errorText = await response.text().catch(() => "");
          return {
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
            error: summarizeErrorBody(errorText, response.status),
          };
        }
        const sse = await readFullChallengeSse(response, cStart + FINGERPRINT_CHALLENGE_TIMEOUT_MS);
        return {
          expected_count: challenge.expected_count,
          status: response.status,
          ttfbMs,
          elapsedMs: Date.now() - cStart,
          headerInfo,
          ...sse,
        };
      } catch (error) {
        const isCancelled = Boolean(signal?.aborted);
        const isTimeout = !isCancelled && (error?.name === "TimeoutError" || error?.name === "AbortError");
        return {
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
          error: (isCancelled ? "检测已取消。" : isTimeout ? "指纹采样超时。" : error?.message || "网络请求失败。").slice(0, 300),
        };
      }
    })
  );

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
    if (!s.usage) return acc;
    acc.input_tokens += s.usage.input_tokens || 0;
    acc.output_tokens += s.usage.output_tokens || 0;
    acc.reasoning_tokens += s.usage.output_tokens_details?.reasoning_tokens || 0;
    return acc;
  }, { input_tokens: 0, output_tokens: 0, reasoning_tokens: 0 });
  const hasUsage = usage.input_tokens > 0 || usage.output_tokens > 0;

  const validOutputs = sampleResults
    .filter((s) => typeof s.text === "string" && s.text.trim())
    .map((s) => ({ text: s.text, expected_count: s.expected_count }));

  let fingerprintResult = null;
  let scoringError = null;
  if (validOutputs.length > 0) {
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
    requestedModel: upstreamModel,
    headerModel: headerInfo.headerModel,
    sseModel: mismatchedSseModel || allSseModels[0] || null,
  });

  const fpHasPrediction = fingerprintResult && ["scored", "partial"].includes(fingerprintResult.decision) && fingerprintResult.prediction;
  const fpMismatch = Boolean(fpHasPrediction && normalizeCodexModelId(fingerprintResult.prediction) !== upstreamModel);

  const actualModel = fpHasPrediction
    ? fingerprintResult.prediction
    : protocolResolved.actualModel;
  const mismatchSource = fpMismatch && protocolResolved.mismatchSource
    ? "both"
    : fpMismatch
      ? "fingerprint"
      : protocolResolved.mismatchSource;

  const evaluation = evaluateCodexRoutingCheck({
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
  const throughput = computeCodexOutputTokPerSecFromSamples(sampleResults);

  return {
    connectionId,
    accountName,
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
  const connections = (await getProviderConnections()).filter((c) => c.provider === "codex");
  // Prune stale results belonging to deleted accounts so the store stays hygienic.
  if (!state.running) {
    const liveIds = new Set(connections.map((c) => c.id));
    let pruned = false;
    for (const storedId of state.results.keys()) {
      if (!liveIds.has(storedId)) {
        state.results.delete(storedId);
        pruned = true;
      }
    }
    if (pruned) persist();
  }
  const catalog = await resolveCodexCatalog(connections, { cachedOnly: !discoverModels });
  const appeals = await getAppealSummaries();
  const models = (catalog?.models || [])
    .filter((m) => (m.kind || m.type || "llm") === "llm" && m.quotaFamily !== "review" && !m.id.endsWith("-review") && !m.id.endsWith("[1m]"))
    .map((m) => ({
      id: m.id,
      name: m.name || m.id,
      efforts: Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels : [],
      connectionIds: m.connectionIds || connections.map((c) => c.id),
    }));

  return {
    serverNow: Date.now(),
    running: state.running,
    fingerprintBank: getFingerprintBankInfo(),
    models,
    defaultModel:
      models.find((m) => m.id === "gpt-6.3-astra")?.id ||
      models.find((m) => m.id === "gpt-6.2-sol")?.id ||
      models.find((m) => m.id === "gpt-6.1-sol")?.id ||
      models[0]?.id ||
      "gpt-6.3-astra",
    accounts: connections.map((connection) => {
      const accountPlan = getAccountPlan(connection);
      return {
        id: connection.id,
        name: connection.displayName || connection.name || connection.email || connection.id,
        email: connection.email || "",
        enabled: connection.isActive !== false,
        provider: "codex",
        ...(accountPlan ? { accountPlan } : {}),
        ...getAccountQualityMetadata(connection),
        appealHistory: appeals[connection.id] || null,
        result: (() => {
          const stored = state.results.get(connection.id);
          if (!stored) return null;
          if (stored.outputTokPerSec !== undefined) return stored;
          const computed = resolveCodexOutputTokPerSec(stored);
          return {
            ...stored,
            outputTokPerSec: computed,
            ...(computed !== null ? { outputTokPerSecEstimated: true } : {}),
          };
        })(),
      };
    }),
  };
}

export function stopCodexRoutingChecks() {
  if (!state.running || !state.controller) return { stopping: false };
  state.controller.abort();
  return { stopping: true };
}

export async function runCodexRoutingChecks(input = {}, { probeFn = probeCodexAccountRouting, signal = null } = {}) {
  initialize();
  if (state.running) {
    throw Object.assign(new Error("路由检测正在执行，请等待本轮完成。"), { status: 409 });
  }
  const model = typeof input.model === "string" ? input.model.trim() : "";
  if (!model || !/^[^\s()[\]\x00-\x1f\x7f]{1,128}$/.test(model)) {
    throw Object.assign(new Error("请选择有效的 Codex 模型。"), { status: 400 });
  }
  const effort = typeof input.effort === "string" && ALLOWED_EFFORTS.has(input.effort) ? input.effort : "low";
  const fingerprint = input.fingerprint !== false;
  const parallel = Number(input.parallel ?? DEFAULT_PARALLEL);
  if (!Number.isInteger(parallel) || parallel < 1 || parallel > MAX_PARALLEL) {
    throw Object.assign(new Error(`并发数必须为 1–${MAX_PARALLEL}。`), { status: 400 });
  }

  const controller = new AbortController();
  const batchSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  // Reserve the running lock before the first await so concurrent POST/DELETE cannot race.
  state.running = true;
  state.controller = controller;
  const results = [];
  let cursor = 0;
  try {
    const connections = (await getProviderConnections()).filter((c) => c.provider === "codex");
    const targetIds = input.all === true
      ? connections.map((c) => c.id)
      : [...new Set(Array.isArray(input.ids) ? input.ids : [])].filter((id) => connections.some((c) => c.id === id));
    if (!targetIds.length) {
      throw Object.assign(new Error("请选择至少一个 Codex 账号。"), { status: 400 });
    }
    const workers = Array.from({ length: Math.min(parallel, targetIds.length) }, async () => {
      while (cursor < targetIds.length && !batchSignal.aborted) {
        const id = targetIds[cursor++];
        const result = await probeFn({ connectionId: id, model, effort, fingerprint, signal: batchSignal });
        state.results.set(id, result);
        results.push(result);
      }
    });
    await Promise.all(workers);
    persist();
  } finally {
    if (state.controller === controller) state.controller = null;
    state.running = false;
  }

  return { count: results.length, aborted: batchSignal.aborted, results };
}

export function deleteCodexRoutingChecks({ id = null, all = false } = {}) {
  initialize();
  if (state.running) {
    throw Object.assign(new Error("路由检测正在执行，请等待完成或停止后再清空。"), { status: 409 });
  }
  if (all) {
    const count = state.results.size;
    state.results.clear();
    persist();
    return { deleted: count };
  }
  if (id && state.results.delete(id)) {
    persist();
    return { deleted: 1 };
  }
  return { deleted: 0 };
}
