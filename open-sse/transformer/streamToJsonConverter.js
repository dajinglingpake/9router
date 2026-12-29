/**
 * Stream-to-JSON Converter
 * Converts Responses API SSE stream to single JSON response
 * Used when client requests non-streaming but provider forces streaming (e.g., Codex)
 */

import { readResponsesJsonChunk } from "../utils/responsesJsonIdleTimeout.js";

/**
 * Process a single SSE message and update state accordingly.
 */
function processSSEMessage(msg, state) {
  if (!msg.trim()) return;

  const eventMatch = msg.match(/^event:\s*(.+)$/m);
  const dataMatch = msg.match(/^data:\s*(.+)$/m);
  if (!eventMatch || !dataMatch) return;

  const eventType = eventMatch[1].trim();
  const dataStr = dataMatch[1].trim();
  if (dataStr === "[DONE]") return;

  let parsed;
  try { parsed = JSON.parse(dataStr); }
  catch { return; }

  if (eventType === "response.created") {
    state.responseId = parsed.response?.id || state.responseId;
    state.created = parsed.response?.created_at || state.created;
    if (typeof parsed.response?.model === "string" && parsed.response.model.trim()) state.model = parsed.response.model.trim();
    if (typeof parsed.response?.service_tier === "string" && parsed.response.service_tier.trim()) state.serviceTier = parsed.response.service_tier.trim();
    if (Object.prototype.hasOwnProperty.call(parsed, "safety_buffering")) state.safetyBuffering = parsed.safety_buffering;
  } else if (eventType === "response.output_item.done") {
    state.items.set(parsed.output_index ?? 0, parsed.item);
  } else if (["response.completed", "response.done", "response.incomplete", "response.failed"].includes(eventType)) {
    state.status = parsed.response?.status || (eventType === "response.done" ? "completed" : eventType.slice("response.".length));
    state.responseId = parsed.response?.id || state.responseId;
    if (typeof parsed.response?.model === "string" && parsed.response.model.trim()) state.model = parsed.response.model.trim();
    if (typeof parsed.response?.service_tier === "string" && parsed.response.service_tier.trim()) state.serviceTier = parsed.response.service_tier.trim();
    state.incompleteDetails = parsed.response?.incomplete_details;
    state.error = parsed.response?.error;
    if (Array.isArray(parsed.response?.output)) {
      state.items = new Map(parsed.response.output.map((item, index) => [index, item]));
    }
    if (parsed.response?.usage) {
      state.usage = { ...state.usage, ...parsed.response.usage };
    }
  }
}

const EMPTY_RESPONSE = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };

/**
 * Convert Responses API SSE stream to single JSON response
 * @param {ReadableStream} stream - SSE stream from provider
 * @returns {Promise<Object>} Final JSON response in Responses API format
 */
export async function convertResponsesStreamToJson(stream, { onRouting } = {}) {
  if (!stream || typeof stream.getReader !== "function") {
    return { id: `resp_${Date.now()}`, object: "response", created_at: Math.floor(Date.now() / 1000), status: "failed", output: [], usage: { ...EMPTY_RESPONSE } };
  }

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const state = {
    responseId: "",
    created: Math.floor(Date.now() / 1000),
    status: "in_progress",
    usage: { ...EMPTY_RESPONSE },
    items: new Map()
  };

  try {
    while (true) {
      const { done, value } = await readResponsesJsonChunk(reader);
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const messages = buffer.split("\n\n");
      buffer = messages.pop() || "";

      for (const msg of messages) {
        processSSEMessage(msg, state);
      }
    }

    // Flush remaining buffer (last event may not end with \n\n)
    if (buffer.trim()) {
      processSSEMessage(buffer, state);
    }
  } finally {
    reader.releaseLock();
  }

  // Build output array from accumulated items (ordered by index)
  const output = [];
  const maxIndex = state.items.size > 0 ? Math.max(...state.items.keys()) : -1;
  for (let i = 0; i <= maxIndex; i++) {
    output.push(state.items.get(i) || { type: "message", content: [], role: "assistant" });
  }

  // Emit non-standard Codex routing telemetry through sidecar callback so the
  // OpenAI Responses JSON returned to downstream clients stays strictly standard.
  if (typeof onRouting === "function" && (state.model || state.serviceTier || state.safetyBuffering !== undefined)) {
    try {
      onRouting({
        model: state.model || null,
        serviceTier: state.serviceTier || null,
        ...(state.safetyBuffering !== undefined ? { safetyBuffering: state.safetyBuffering } : {}),
      });
    } catch { /* fail-open */ }
  }

  return {
    id: state.responseId || `resp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    object: "response",
    created_at: state.created,
    status: state.status || "completed",
    ...(state.model ? { model: state.model } : {}),
    ...(state.serviceTier ? { service_tier: state.serviceTier } : {}),
    ...(state.incompleteDetails ? { incomplete_details: state.incompleteDetails } : {}),
    ...(state.error ? { error: state.error } : {}),
    output,
    usage: state.usage
  };
}
