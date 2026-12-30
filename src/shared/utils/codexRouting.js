const SENSITIVE_HEADER_RE = /(?:cookie|authorization|secret|token|credential|api-key|password)/i;
const ALLOWLIST_EXACT_HEADERS = new Set([
  "openai-model",
  "openai-processing-ms",
  "openai-version",
  "openai-organization",
  "openai-project",
  "x-model",
  "x-upstream-model",
  "x-oai-request-id",
  "x-request-id",
  "request-id",
  "x-openai-request-id",
  "x-openai-proxy-wasm",
  "x-models-etag",
  "anthropic-organization-id",
  "anthropic-version",
  "anthropic-request-id",
  "x-anthropic-request-id",
  "x-goog-api-client",
  "x-amzn-requestid",
  "x-amz-cf-id",
  "x-amz-cf-pop",
  "x-served-by",
  "x-cache",
  "x-envoy-upstream-service-time",
  "cf-ray",
  "cf-cache-status",
  "server",
  "via",
  "date",
  "content-type",
  "retry-after",
]);
const ALLOWLIST_PREFIXES = ["x-codex-", "x-ratelimit-", "anthropic-ratelimit-", "x-groq-", "x-deepseek-"];
const EFFORT_SUFFIX_RE = /-(?:none|minimal|low|medium|high|xhigh|max|ultra)$/;

function decodeBase64Length(value) {
  if (!value || !/^[A-Za-z0-9+/=_-]+$/.test(value)) return null;
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    if (typeof Buffer !== "undefined") {
      return Buffer.from(normalized, "base64").length;
    }
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    return atob(padded).length;
  } catch {
    return null;
  }
}

export function describeTurnState(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === "") {
    return {
      present: false,
      length: 0,
      decodedBytes: null,
      dotParts: 0,
      looksBase64: false,
      prefix: null,
    };
  }
  const value = String(rawValue);
  const looksBase64 = /^[A-Za-z0-9+/=_-]+$/.test(value);
  return {
    present: true,
    length: value.length,
    decodedBytes: looksBase64 ? decodeBase64Length(value) : null,
    dotParts: value.split(".").length,
    looksBase64,
    // Keep only the leading format marker (e.g. "gAAA"); never store the opaque state token.
    prefix: value.slice(0, 4),
  };
}

function iterateHeaders(headers) {
  if (!headers) return [];
  if (typeof headers.entries === "function") return [...headers.entries()];
  if (typeof headers.forEach === "function") {
    const pairs = [];
    headers.forEach((value, name) => pairs.push([name, value]));
    return pairs;
  }
  if (typeof headers === "object") return Object.entries(headers);
  return [];
}

function isSafeDiagnosticHeader(name) {
  if (!name || name === "x-codex-turn-state") return false;
  if (SENSITIVE_HEADER_RE.test(name)) return false;
  if (ALLOWLIST_EXACT_HEADERS.has(name)) return true;
  return ALLOWLIST_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function extractCodexRoutingHeaders(headers) {
  const rawHeaders = {};
  let turnStateValue = null;

  try {
    for (const [rawName, rawValue] of iterateHeaders(headers)) {
      const name = String(rawName || "").toLowerCase().trim();
      if (!name || rawValue === undefined || rawValue === null) continue;
      if (name === "x-codex-turn-state") {
        turnStateValue = String(rawValue);
        continue;
      }
      if (!isSafeDiagnosticHeader(name)) continue;
      rawHeaders[name] = String(rawValue);
    }
  } catch {
    // Fail-open: header parsing must never disrupt live traffic.
  }

  const sortedRawHeaders = {};
  for (const key of Object.keys(rawHeaders).sort()) {
    sortedRawHeaders[key] = rawHeaders[key];
  }

  const cfRay = sortedRawHeaders["cf-ray"] || null;
  const cfPop = cfRay && cfRay.includes("-") ? cfRay.split("-").pop() || null : null;
  const requestId =
    sortedRawHeaders["x-oai-request-id"] ||
    sortedRawHeaders["x-request-id"] ||
    sortedRawHeaders["request-id"] ||
    sortedRawHeaders["x-openai-request-id"] ||
    sortedRawHeaders["anthropic-request-id"] ||
    sortedRawHeaders["x-anthropic-request-id"] ||
    sortedRawHeaders["x-amzn-requestid"] ||
    null;

  return {
    headerModel: sortedRawHeaders["openai-model"] || sortedRawHeaders["x-upstream-model"] || sortedRawHeaders["x-model"] || null,
    requestId,
    cfRay,
    cfPop,
    safetyBufferingEnabled: sortedRawHeaders["x-codex-safety-buffering-enabled"] ?? null,
    safetyBufferingFasterModel: sortedRawHeaders["x-codex-safety-buffering-faster-model"] ?? null,
    planType: sortedRawHeaders["x-codex-plan-type"] ?? null,
    activeLimit: sortedRawHeaders["x-codex-active-limit"] ?? null,
    modelsEtag: sortedRawHeaders["x-models-etag"] ?? null,
    proxyWasm: sortedRawHeaders["x-openai-proxy-wasm"] ?? null,
    turnState: describeTurnState(turnStateValue),
    rawHeaders: sortedRawHeaders,
  };
}

export function normalizeCodexModelId(model) {
  if (typeof model !== "string") return "";
  return model
    .trim()
    .replace(/^cx\//i, "")
    .replace(/\([^()]+\)\s*$/, "")
    .replace(/\[1m\]$/i, "")
    .replace(EFFORT_SUFFIX_RE, "");
}

export function normalizeRoutingModelId(provider, model) {
  if (typeof model !== "string") return "";
  if (!provider || provider === "codex") return normalizeCodexModelId(model);
  const trimmed = model.trim();
  const escaped = String(provider).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return trimmed
    .replace(new RegExp(`^${escaped}/`, "i"), "")
    .replace(/\([^()]+\)\s*$/, "")
    .replace(/\[1m\]$/i, "");
}

export function hasSafetyBufferingSignal(routing) {
  if (!routing || typeof routing !== "object") return false;
  return (
    (routing.safetyBufferingEnabled !== null && routing.safetyBufferingEnabled !== undefined && routing.safetyBufferingEnabled !== "") ||
    (routing.safetyBufferingFasterModel !== null && routing.safetyBufferingFasterModel !== undefined && routing.safetyBufferingFasterModel !== "") ||
    (routing.sseSafetyBuffering !== null && routing.sseSafetyBuffering !== undefined)
  );
}

export function isCodexModelMismatch(requestedModel, actualModel) {
  const req = normalizeCodexModelId(requestedModel);
  const act = typeof actualModel === "string" ? actualModel.trim() : "";
  if (!req || !act) return false;
  return req !== act;
}

export function evaluateCodexRoutingCheck({
  provider = "codex",
  requestedModel,
  expectedModel,
  status,
  headerModel = null,
  sseModels = [],
  safetyBufferingEnabled = null,
  safetyBufferingFasterModel = null,
  sseSafetyBuffering = undefined,
  fingerprint = null,
  error = null,
} = {}) {
  const isCodex = !provider || provider === "codex";
  const expected = normalizeRoutingModelId(provider, expectedModel || requestedModel);
  const observedSseModels = [...new Set((Array.isArray(sseModels) ? sseModels : []).filter((m) => typeof m === "string" && m.trim()).map((m) => m.trim()))];
  const observedHeaderModel = typeof headerModel === "string" && headerModel.trim() ? headerModel.trim() : null;
  const allObserved = [...new Set([...(observedHeaderModel ? [observedHeaderModel] : []), ...observedSseModels])];
  const fpPrediction =
    fingerprint && ["scored", "partial"].includes(fingerprint.decision) && typeof fingerprint.prediction === "string" && fingerprint.prediction.trim()
      ? normalizeRoutingModelId(provider, fingerprint.prediction)
      : null;
  const fpMismatch = Boolean(fpPrediction && expected && fpPrediction !== expected);
  const reasons = [];

  if (error || !Number.isFinite(status) || status < 200 || status >= 300) {
    reasons.push(error ? "probe_error" : `http_${status || "unknown"}`);
    return { verdict: "error", reasons };
  }

  const mismatched = allObserved.filter((m) => expected && m !== expected);
  if (mismatched.length > 0 || fpMismatch) {
    if (observedHeaderModel && expected && observedHeaderModel !== expected) reasons.push("header_model_mismatch");
    if (observedSseModels.some((m) => expected && m !== expected)) reasons.push("sse_model_mismatch");
    if (fpMismatch) reasons.push("fingerprint_model_mismatch");
    return { verdict: "model_mismatch", reasons };
  }

  if (allObserved.length === 0 && !fpPrediction) {
    reasons.push("model_not_observed");
    return { verdict: "incomplete", reasons };
  }

  const hasSafetyHeader =
    (safetyBufferingEnabled !== null && safetyBufferingEnabled !== undefined && safetyBufferingEnabled !== "") ||
    (safetyBufferingFasterModel !== null && safetyBufferingFasterModel !== undefined && safetyBufferingFasterModel !== "");
  const hasSafetySse = sseSafetyBuffering !== undefined && sseSafetyBuffering !== null;

  if (isCodex && !hasSafetyHeader && !hasSafetySse) {
    reasons.push("safety_buffering_absent");
    return { verdict: "no_safety_buffering", reasons };
  }

  reasons.push("model_matched");
  if (fpPrediction && fpPrediction === expected) reasons.push("fingerprint_model_matched");
  if (isCodex) {
    if (hasSafetyHeader) reasons.push("safety_buffering_header_present");
    if (hasSafetySse) reasons.push("safety_buffering_sse_present");
  } else {
    reasons.push("non_codex_protocol");
  }
  return { verdict: "matched", reasons };
}

export function resolveActualCodexModel({ provider = "codex", requestedModel, headerModel = null, sseModel = null } = {}) {
  const req = normalizeRoutingModelId(provider, requestedModel);
  const cleanHeader = typeof headerModel === "string" && headerModel.trim() ? headerModel.trim() : null;
  const cleanSse = typeof sseModel === "string" && sseModel.trim() ? sseModel.trim() : null;
  const headerMismatch = Boolean(cleanHeader && req && cleanHeader !== req);
  const sseMismatch = Boolean(cleanSse && req && cleanSse !== req);
  const mismatch = headerMismatch || sseMismatch;
  const mismatchSource = headerMismatch && sseMismatch ? "both" : headerMismatch ? "header" : sseMismatch ? "sse" : null;
  // Never hide a mismatch behind a matching echo from the other channel.
  const actualModel = headerMismatch && !sseMismatch
    ? cleanHeader
    : sseMismatch
      ? cleanSse
      : cleanSse || cleanHeader || null;
  return { actualModel, mismatch, mismatchSource };
}

export function buildCodexRoutingMeta({
  requestedModel,
  headers = null,
  sseModel = null,
  sseSafetyBuffering = undefined,
  sseServiceTier = null,
} = {}) {
  try {
    const parsedHeaders = headers?.turnState && headers?.rawHeaders ? headers : extractCodexRoutingHeaders(headers);
    const reqModel = normalizeCodexModelId(requestedModel) || (typeof requestedModel === "string" ? requestedModel.trim() : null) || null;
    const headerModel = parsedHeaders.headerModel || null;
    const cleanSseModel = typeof sseModel === "string" && sseModel.trim() ? sseModel.trim() : null;
    const { actualModel, mismatch, mismatchSource } = resolveActualCodexModel({
      requestedModel: reqModel,
      headerModel,
      sseModel: cleanSseModel,
    });
    const hasSafetyBuffering =
      parsedHeaders.safetyBufferingEnabled !== null ||
      parsedHeaders.safetyBufferingFasterModel !== null ||
      sseSafetyBuffering !== undefined;
    const turnStateLength = parsedHeaders.turnState?.present ? parsedHeaders.turnState.length : null;

    if (!actualModel && !parsedHeaders.requestId && !parsedHeaders.cfRay && !hasSafetyBuffering && turnStateLength === null) {
      return null;
    }

    const meta = {
      ...(reqModel ? { requestedModel: reqModel } : {}),
      ...(actualModel ? { actualModel } : {}),
      ...(headerModel ? { headerModel } : {}),
      ...(cleanSseModel ? { sseModel: cleanSseModel } : {}),
      mismatch,
      ...(mismatchSource ? { mismatchSource } : {}),
      ...(parsedHeaders.requestId ? { requestId: parsedHeaders.requestId } : {}),
      ...(parsedHeaders.cfRay ? { cfRay: parsedHeaders.cfRay } : {}),
      ...(parsedHeaders.safetyBufferingEnabled !== null ? { safetyBufferingEnabled: parsedHeaders.safetyBufferingEnabled } : {}),
      ...(parsedHeaders.safetyBufferingFasterModel !== null ? { safetyBufferingFasterModel: parsedHeaders.safetyBufferingFasterModel } : {}),
      ...(sseSafetyBuffering !== undefined && sseSafetyBuffering !== null ? { sseSafetyBuffering: Boolean(sseSafetyBuffering) } : {}),
      ...(turnStateLength !== null ? { turnStateLength } : {}),
      ...(typeof sseServiceTier === "string" && sseServiceTier.trim() ? { serviceTier: sseServiceTier.trim() } : {}),
    };
    return meta;
  } catch {
    return null;
  }
}

export function sanitizeRoutingMeta(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const str = (v) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : undefined);
  const out = {};
  if (str(raw.requestedModel)) out.requestedModel = str(raw.requestedModel);
  if (str(raw.actualModel)) out.actualModel = str(raw.actualModel);
  if (str(raw.headerModel)) out.headerModel = str(raw.headerModel);
  if (str(raw.sseModel)) out.sseModel = str(raw.sseModel);
  if (typeof raw.mismatch === "boolean") out.mismatch = raw.mismatch;
  if (["header", "sse", "both"].includes(raw.mismatchSource)) out.mismatchSource = raw.mismatchSource;
  if (str(raw.requestId)) out.requestId = str(raw.requestId);
  if (str(raw.cfRay)) out.cfRay = str(raw.cfRay);
  if (str(raw.safetyBufferingEnabled)) out.safetyBufferingEnabled = str(raw.safetyBufferingEnabled);
  if (str(raw.safetyBufferingFasterModel)) out.safetyBufferingFasterModel = str(raw.safetyBufferingFasterModel);
  if (typeof raw.sseSafetyBuffering === "boolean") out.sseSafetyBuffering = raw.sseSafetyBuffering;
  if (typeof raw.turnStateLength === "number" && Number.isFinite(raw.turnStateLength) && raw.turnStateLength >= 0) {
    out.turnStateLength = Math.floor(raw.turnStateLength);
  }
  if (str(raw.serviceTier)) out.serviceTier = str(raw.serviceTier);
  return Object.keys(out).length ? out : null;
}

export function parseCodexSseRoutingSnapshot(payload) {
  if (!payload || typeof payload !== "object") return null;
  const model = payload.response?.model || (payload.type?.startsWith?.("response.") ? payload.model : null);
  const hasSafety = Object.prototype.hasOwnProperty.call(payload, "safety_buffering");
  const serviceTier = payload.response?.service_tier || null;
  const reasoning = payload.response?.reasoning && typeof payload.response.reasoning === "object" ? payload.response.reasoning : null;
  if (!model && !hasSafety && !serviceTier && !reasoning) return null;
  return {
    model: typeof model === "string" && model.trim() ? model.trim() : null,
    ...(hasSafety ? { safetyBuffering: payload.safety_buffering } : {}),
    serviceTier: typeof serviceTier === "string" && serviceTier.trim() ? serviceTier.trim() : null,
    reasoning,
  };
}

export function parseSseRoutingSnapshot(payload) {
  if (!payload || typeof payload !== "object") return null;
  const codexSnap = parseCodexSseRoutingSnapshot(payload);
  if (codexSnap) return codexSnap;
  const model =
    (typeof payload.message?.model === "string" && payload.message.model) ||
    (typeof payload.modelVersion === "string" && payload.modelVersion) ||
    (typeof payload.response?.modelVersion === "string" && payload.response.modelVersion) ||
    ((Array.isArray(payload.choices) || String(payload.object || "").startsWith("chat.completion")) && typeof payload.model === "string"
      ? payload.model
      : null);
  const serviceTier = typeof payload.service_tier === "string" ? payload.service_tier : null;
  if (!model && !serviceTier) return null;
  return {
    model: model && model.trim() ? model.trim() : null,
    serviceTier: serviceTier && serviceTier.trim() ? serviceTier.trim() : null,
    reasoning: null,
  };
}

export function normalizeProbeUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  const input_tokens = num(raw.input_tokens ?? raw.prompt_tokens ?? raw.promptTokenCount);
  const output_tokens = num(raw.output_tokens ?? raw.completion_tokens ?? raw.candidatesTokenCount);
  const reasoning_tokens = num(
    raw.output_tokens_details?.reasoning_tokens ??
    raw.completion_tokens_details?.reasoning_tokens ??
    raw.thoughtsTokenCount ??
    raw.reasoning_tokens
  );
  if (input_tokens === 0 && output_tokens === 0 && reasoning_tokens === 0) return null;
  return { input_tokens, output_tokens, reasoning_tokens };
}

const MIN_GENERATION_WINDOW_MS = 100;

function effectiveSampleGenerationMs(elapsedMs, ttfbMs) {
  if (typeof elapsedMs !== "number" || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return null;
  if (typeof ttfbMs === "number" && Number.isFinite(ttfbMs) && ttfbMs >= 0 && ttfbMs < elapsedMs) {
    const genMs = elapsedMs - ttfbMs;
    if (genMs >= MIN_GENERATION_WINDOW_MS) return genMs;
  }
  return elapsedMs;
}

/**
 * Computes weighted per-stream output tokens/sec across completed samples.
 * Summing per-sample durations avoids multiplying throughput on parallel probes.
 */
export function computeCodexOutputTokPerSecFromSamples(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return { outputTokPerSec: null, generationMs: null, measuredSamples: 0 };
  }
  let totalOutputTokens = 0;
  let totalGenerationMs = 0;
  let measuredSamples = 0;

  for (const sample of samples) {
    if (!sample || typeof sample !== "object") continue;
    if (sample.status !== undefined && (typeof sample.status !== "number" || sample.status < 200 || sample.status >= 300)) {
      continue;
    }
    const outTokens = sample.usage?.output_tokens ?? sample.outputTokens;
    if (typeof outTokens !== "number" || !Number.isFinite(outTokens) || outTokens <= 0) continue;
    const genMs = effectiveSampleGenerationMs(sample.elapsedMs, sample.ttfbMs);
    if (genMs === null) continue;
    totalOutputTokens += outTokens;
    totalGenerationMs += genMs;
    measuredSamples += 1;
  }

  if (measuredSamples === 0 || totalGenerationMs <= 0 || totalOutputTokens <= 0) {
    return { outputTokPerSec: null, generationMs: null, measuredSamples: 0 };
  }

  return {
    outputTokPerSec: Number((totalOutputTokens / (totalGenerationMs / 1000)).toFixed(2)),
    generationMs: Math.round(totalGenerationMs),
    measuredSamples,
  };
}

export const DEFAULT_FINGERPRINT_TAU = 4.319277081571435;

/**
 * Ensures fingerprint candidates always carry normalized closed-set probabilities
 * summing to ~1.0 (matching lmfpd-sdk ranking-temperature softmax), including for
 * 1/3 or 2/3 partial runs and legacy persisted results that only stored raw scores.
 */
export function ensureFingerprintProbabilities(fingerprint, defaultTau = DEFAULT_FINGERPRINT_TAU) {
  if (!fingerprint || typeof fingerprint !== "object") return fingerprint;
  const rawCandidates = Array.isArray(fingerprint.candidates) ? fingerprint.candidates : [];
  if (!rawCandidates.length) return fingerprint;

  const hasValidProbs = rawCandidates.every(
    (item) => typeof item?.probability === "number" && Number.isFinite(item.probability) && item.probability >= 0
  ) && rawCandidates.some((item) => item.probability > 0);

  if (hasValidProbs) {
    return typeof fingerprint.probability === "number" && Number.isFinite(fingerprint.probability)
      ? fingerprint
      : { ...fingerprint, probability: rawCandidates[0].probability };
  }

  const tauCandidate = Number(fingerprint.calibrationTau);
  const tau = Number.isFinite(tauCandidate) && tauCandidate >= 0.001 && tauCandidate <= 1000
    ? tauCandidate
    : defaultTau;

  const scored = rawCandidates.map((item) => (
    typeof item?.score === "number" && Number.isFinite(item.score) ? item.score : null
  ));
  if (scored.every((s) => s === null)) return fingerprint;

  const finiteScores = scored.filter((s) => s !== null);
  const minScore = Math.min(...finiteScores);
  const logits = scored.map((s) => tau * (s === null ? minScore - 5 : s));
  const maxLogit = Math.max(...logits);
  const weights = logits.map((v) => Math.exp(v - maxLogit));
  const sum = weights.reduce((acc, v) => acc + v, 0);
  if (!Number.isFinite(sum) || sum <= 0) return fingerprint;

  const candidates = rawCandidates.map((item, idx) => ({
    ...item,
    probability: Number((weights[idx] / sum).toFixed(6)),
  }));
  const topProb = candidates[0]?.probability ?? null;
  return {
    ...fingerprint,
    probability: topProb,
    calibrationTau: tau,
    candidates,
  };
}

/**
 * Resolves output tok/s from a routing check result, safely back-calculating
 * legacy persisted records that lack an explicit `outputTokPerSec` field.
 */
export function resolveCodexOutputTokPerSec(result) {
  if (!result || typeof result !== "object") return null;
  if (typeof result.outputTokPerSec === "number" && Number.isFinite(result.outputTokPerSec) && result.outputTokPerSec >= 0) {
    return result.outputTokPerSec;
  }
  if (Array.isArray(result.samples)) {
    return computeCodexOutputTokPerSecFromSamples(result.samples).outputTokPerSec;
  }

  const outTokens = result.usage?.output_tokens;
  if (typeof outTokens !== "number" || !Number.isFinite(outTokens) || outTokens <= 0) {
    return null;
  }

  if (typeof result.generationMs === "number" && Number.isFinite(result.generationMs) && result.generationMs > 0) {
    return Number((outTokens / (result.generationMs / 1000)).toFixed(2));
  }

  const perSampleMs = effectiveSampleGenerationMs(result.elapsedMs, result.ttfbMs);
  if (perSampleMs === null) return null;

  let parallelCount = 1;
  if (result.probeMode === "fingerprint") {
    const okSamples = Number.isInteger(result.okSamples) && result.okSamples > 0 ? result.okSamples : null;
    const expected = Number.isInteger(result.fingerprint?.expectedOutputs) && result.fingerprint.expectedOutputs > 0
      ? result.fingerprint.expectedOutputs
      : null;
    const errCount = Array.isArray(result.sampleErrors) ? result.sampleErrors.length : null;
    const used = Number.isInteger(result.fingerprint?.usedOutputs) && result.fingerprint.usedOutputs > 0
      ? result.fingerprint.usedOutputs
      : null;

    if (okSamples !== null) {
      parallelCount = okSamples;
    } else if (expected !== null && errCount !== null) {
      parallelCount = Math.max(1, expected - errCount);
    } else if (used !== null) {
      parallelCount = used;
    }
  }

  return Number((outTokens / ((perSampleMs * parallelCount) / 1000)).toFixed(2));
}
