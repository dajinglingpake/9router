const SENSITIVE_HEADER_RE = /(?:cookie|authorization|secret|token|credential|api-key|password)/i;
const ALLOWLIST_EXACT_HEADERS = new Set([
  "openai-model",
  "openai-processing-ms",
  "openai-version",
  "openai-organization",
  "openai-project",
  "x-oai-request-id",
  "x-request-id",
  "request-id",
  "x-openai-request-id",
  "x-openai-proxy-wasm",
  "x-models-etag",
  "cf-ray",
  "cf-cache-status",
  "server",
  "date",
  "content-type",
  "retry-after",
]);
const ALLOWLIST_PREFIXES = ["x-codex-", "x-ratelimit-"];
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
    null;

  return {
    headerModel: sortedRawHeaders["openai-model"] || null,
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
  const expected = normalizeCodexModelId(expectedModel || requestedModel);
  const observedSseModels = [...new Set((Array.isArray(sseModels) ? sseModels : []).filter((m) => typeof m === "string" && m.trim()).map((m) => m.trim()))];
  const observedHeaderModel = typeof headerModel === "string" && headerModel.trim() ? headerModel.trim() : null;
  const allObserved = [...new Set([...(observedHeaderModel ? [observedHeaderModel] : []), ...observedSseModels])];
  const fpPrediction =
    fingerprint && ["scored", "partial"].includes(fingerprint.decision) && typeof fingerprint.prediction === "string" && fingerprint.prediction.trim()
      ? normalizeCodexModelId(fingerprint.prediction)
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

  if (!hasSafetyHeader && !hasSafetySse) {
    reasons.push("safety_buffering_absent");
    return { verdict: "no_safety_buffering", reasons };
  }

  reasons.push("model_matched");
  if (fpPrediction && fpPrediction === expected) reasons.push("fingerprint_model_matched");
  if (hasSafetyHeader) reasons.push("safety_buffering_header_present");
  if (hasSafetySse) reasons.push("safety_buffering_sse_present");
  return { verdict: "matched", reasons };
}

export function resolveActualCodexModel({ requestedModel, headerModel = null, sseModel = null } = {}) {
  const req = normalizeCodexModelId(requestedModel);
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
