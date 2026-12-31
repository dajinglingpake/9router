import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import {
  buildCodexRoutingMeta,
  computeCodexOutputTokPerSecFromSamples,
  DEFAULT_FINGERPRINT_TAU,
  describeTurnState,
  ensureFingerprintProbabilities,
  evaluateCodexRoutingCheck,
  extractCodexRoutingHeaders,
  hasSafetyBufferingSignal,
  isCodexModelMismatch,
  normalizeCodexModelId,
  normalizeProbeUsage,
  normalizeRoutingModelId,
  parseCodexSseRoutingSnapshot,
  parseSseRoutingSnapshot,
  resolveActualCodexModel,
  resolveCodexOutputTokPerSec,
  sanitizeRoutingMeta,
} from "@/shared/utils/codexRouting.js";
import { convertResponsesStreamToJson } from "open-sse/transformer/streamToJsonConverter.js";

const FAKE_TURN_STATE = "gAAA" + "A".repeat(774) + "zy"; // 780 chars like live probe

describe("codexRouting utilities", () => {
  it("describes x-codex-turn-state without exposing its raw value", () => {
    const absent = describeTurnState(null);
    expect(absent).toEqual({
      present: false,
      length: 0,
      decodedBytes: null,
      dotParts: 0,
      looksBase64: false,
      prefix: null,
    });

    const info = describeTurnState(FAKE_TURN_STATE);
    expect(info.present).toBe(true);
    expect(info.length).toBe(780);
    expect(info.decodedBytes).toBe(585);
    expect(info.dotParts).toBe(1);
    expect(info.looksBase64).toBe(true);
    expect(info.prefix).toBe("gAAA");
    expect(JSON.stringify(info)).not.toContain(FAKE_TURN_STATE);
  });

  it("extracts safe raw headers verbatim while dropping credentials and turn-state", () => {
    const headers = new Headers({
      "Authorization": "Bearer secret-token",
      "Set-Cookie": "session=super-secret",
      "Cookie": "sid=super-secret",
      "X-Api-Key": "sk-secret",
      "X-Codex-Access-Token": "tok-secret",
      "X-Codex-Turn-State": FAKE_TURN_STATE,
      "X-Codex-Safety-Buffering-Enabled": "true",
      "X-Codex-Safety-Buffering-Faster-Model": "gpt-6-luna",
      "X-Codex-Plan-Type": "prolite",
      "X-Codex-Active-Limit": "premium",
      "X-Oai-Request-Id": "34fa70d6-e449-48cd-bee3-fe1c6707b645",
      "CF-Ray": "a7197dea6c8f19e1-KIX",
      "X-Models-Etag": 'W/"f090962fe0a834d824b56c4944c66400"',
      "X-OpenAI-Proxy-Wasm": "v0.1",
    });

    const extracted = extractCodexRoutingHeaders(headers);
    expect(extracted.headerModel).toBeNull();
    expect(extracted.requestId).toBe("34fa70d6-e449-48cd-bee3-fe1c6707b645");
    expect(extracted.cfRay).toBe("a7197dea6c8f19e1-KIX");
    expect(extracted.cfPop).toBe("KIX");
    expect(extracted.safetyBufferingEnabled).toBe("true");
    expect(extracted.safetyBufferingFasterModel).toBe("gpt-6-luna");
    expect(extracted.planType).toBe("prolite");
    expect(extracted.activeLimit).toBe("premium");
    expect(extracted.turnState.length).toBe(780);
    expect(extracted.rawHeaders["x-codex-safety-buffering-faster-model"]).toBe("gpt-6-luna");
    expect(extracted.rawHeaders["x-oai-request-id"]).toBe("34fa70d6-e449-48cd-bee3-fe1c6707b645");

    const serialized = JSON.stringify(extracted);
    expect(serialized).not.toContain("secret-token");
    expect(serialized).not.toContain("super-secret");
    expect(serialized).not.toContain("sk-secret");
    expect(serialized).not.toContain("tok-secret");
    expect(serialized).not.toContain(FAKE_TURN_STATE);
    expect(extracted.rawHeaders).not.toHaveProperty("x-codex-turn-state");
    expect(extracted.rawHeaders).not.toHaveProperty("authorization");
    expect(extracted.rawHeaders).not.toHaveProperty("set-cookie");
  });

  it("normalizes codex model ids and detects mismatches accurately", () => {
    expect(normalizeCodexModelId("cx/gpt-6.2-sol-xhigh")).toBe("gpt-6.2-sol");
    expect(normalizeCodexModelId("gpt-6.2-sol(high)")).toBe("gpt-6.2-sol");
    expect(normalizeCodexModelId("gpt-6.2-sol[1m]")).toBe("gpt-6.2-sol");
    expect(normalizeCodexModelId("gpt-6.1-sol-low")).toBe("gpt-6.1-sol");
    expect(isCodexModelMismatch("cx/gpt-6.2-sol-high", "gpt-6.2-sol")).toBe(false);
    expect(isCodexModelMismatch("gpt-6.2-sol(medium)", "gpt-6.2-sol")).toBe(false);
    expect(isCodexModelMismatch("gpt-6.2-sol", "gpt-6-luna")).toBe(true);
    expect(isCodexModelMismatch("gpt-6.2-sol", null)).toBe(false);
  });

  it("reports the mismatched channel accurately when only headerModel mismatches", () => {
    const resolved = resolveActualCodexModel({
      requestedModel: "gpt-6.2-sol",
      headerModel: "gpt-6-luna",
      sseModel: "gpt-6.2-sol",
    });
    expect(resolved).toEqual({
      actualModel: "gpt-6-luna",
      mismatch: true,
      mismatchSource: "header",
    });

    const meta = buildCodexRoutingMeta({
      requestedModel: "gpt-6.2-sol",
      headers: new Headers({ "openai-model": "gpt-6-luna" }),
      sseModel: "gpt-6.2-sol",
    });
    expect(meta.actualModel).toBe("gpt-6-luna");
    expect(meta.mismatch).toBe(true);
    expect(meta.mismatchSource).toBe("header");
  });

  it("treats any of the three safety buffering signals symmetrically", () => {
    expect(hasSafetyBufferingSignal({})).toBe(false);
    expect(hasSafetyBufferingSignal({ safetyBufferingEnabled: "true" })).toBe(true);
    expect(hasSafetyBufferingSignal({ safetyBufferingFasterModel: "gpt-6-luna" })).toBe(true);
    expect(hasSafetyBufferingSignal({ sseSafetyBuffering: false })).toBe(true);
  });

  it("evaluates all routing check verdicts based on real observable signals", () => {
    expect(evaluateCodexRoutingCheck({
      requestedModel: "gpt-6.2-sol",
      status: 200,
      sseModels: ["gpt-6.2-sol"],
      safetyBufferingEnabled: "true",
      safetyBufferingFasterModel: "gpt-6-luna",
      sseSafetyBuffering: false,
    }).verdict).toBe("matched");

    expect(evaluateCodexRoutingCheck({
      requestedModel: "gpt-6.2-sol",
      status: 200,
      sseModels: ["gpt-6.2-sol"],
      safetyBufferingEnabled: null,
      safetyBufferingFasterModel: null,
      sseSafetyBuffering: undefined,
    }).verdict).toBe("no_safety_buffering");

    expect(evaluateCodexRoutingCheck({
      requestedModel: "gpt-6.2-sol",
      status: 200,
      headerModel: "gpt-6-luna",
      sseModels: ["gpt-6.2-sol"],
    }).verdict).toBe("model_mismatch");

    expect(evaluateCodexRoutingCheck({
      requestedModel: "gpt-6.2-sol",
      status: 200,
      sseModels: ["gpt-6-luna"],
      safetyBufferingEnabled: "true",
    }).verdict).toBe("model_mismatch");

    expect(evaluateCodexRoutingCheck({
      requestedModel: "gpt-6.2-sol",
      status: 200,
      sseModels: [],
    }).verdict).toBe("incomplete");

    expect(evaluateCodexRoutingCheck({
      requestedModel: "gpt-6.2-sol",
      status: 429,
      sseModels: [],
    }).verdict).toBe("error");

    expect(evaluateCodexRoutingCheck({
      requestedModel: "gpt-6.3-astra",
      status: 200,
      sseModels: ["gpt-6.3-astra"],
      safetyBufferingEnabled: "true",
      fingerprint: { decision: "scored", prediction: "gpt-5.6-luna", probability: 0.994 },
    })).toEqual({ verdict: "model_mismatch", reasons: ["fingerprint_model_mismatch"] });

    expect(evaluateCodexRoutingCheck({
      requestedModel: "gpt-6.3-astra",
      status: 200,
      sseModels: ["gpt-6.3-astra"],
      fingerprint: { decision: "partial", prediction: "gpt-5.6-luna", probability: null, usedOutputs: 1 },
    })).toEqual({ verdict: "model_mismatch", reasons: ["fingerprint_model_mismatch"] });

    expect(evaluateCodexRoutingCheck({
      requestedModel: "gpt-6.3-astra",
      status: 200,
      sseModels: ["gpt-6.3-astra"],
      safetyBufferingEnabled: "true",
      fingerprint: { decision: "scored", prediction: "gpt-6.3-astra", probability: 0.9969 },
    })).toEqual({
      verdict: "matched",
      reasons: ["model_matched", "fingerprint_model_matched", "safety_buffering_header_present"],
    });
  });

  it("builds and sanitizes compact live routing metadata safely", () => {
    expect(buildCodexRoutingMeta({ requestedModel: "gpt-6.2-sol", headers: null })).toBeNull();
    const meta = buildCodexRoutingMeta({
      requestedModel: "cx/gpt-6.2-sol-low",
      headers: new Headers({
        "X-Oai-Request-Id": "req-123",
        "CF-Ray": "abc-NRT",
        "X-Codex-Turn-State": FAKE_TURN_STATE,
        "X-Codex-Safety-Buffering-Enabled": "true",
        "X-Codex-Safety-Buffering-Faster-Model": "gpt-6-luna",
      }),
      sseModel: "gpt-6-luna",
      sseSafetyBuffering: false,
      sseServiceTier: "auto",
    });
    expect(meta).toEqual({
      requestedModel: "gpt-6.2-sol",
      actualModel: "gpt-6-luna",
      sseModel: "gpt-6-luna",
      mismatch: true,
      mismatchSource: "sse",
      requestId: "req-123",
      cfRay: "abc-NRT",
      safetyBufferingEnabled: "true",
      safetyBufferingFasterModel: "gpt-6-luna",
      sseSafetyBuffering: false,
      turnStateLength: 780,
      serviceTier: "auto",
    });
    expect(JSON.stringify(meta)).not.toContain(FAKE_TURN_STATE);

    const sanitized = sanitizeRoutingMeta({ ...meta, extraSecret: "nope", turnStateLength: -1 });
    expect(sanitized.extraSecret).toBeUndefined();
    expect(sanitized.turnStateLength).toBeUndefined();
    expect(sanitized.actualModel).toBe("gpt-6-luna");
    expect(sanitizeRoutingMeta(null)).toBeNull();
    expect(sanitizeRoutingMeta("bad")).toBeNull();
  });

  it("parses SSE routing snapshots fail-open", () => {
    expect(parseCodexSseRoutingSnapshot(null)).toBeNull();
    expect(parseCodexSseRoutingSnapshot({ type: "response.output_text.delta", delta: "hi" })).toBeNull();
    expect(parseCodexSseRoutingSnapshot({
      type: "response.created",
      safety_buffering: false,
      response: { model: "gpt-6.2-sol", service_tier: "auto", reasoning: { effort: "low" } },
    })).toEqual({
      model: "gpt-6.2-sol",
      safetyBuffering: false,
      serviceTier: "auto",
      reasoning: { effort: "low" },
    });
    expect(parseCodexSseRoutingSnapshot({
      type: "response.created",
      response: { model: "gpt-6.2-sol", service_tier: "auto" },
    })).toEqual({
      model: "gpt-6.2-sol",
      serviceTier: "auto",
      reasoning: null,
    });
  });

  it("computes accurate per-stream output tok/s from parallel samples and falls back safely", () => {
    const empty = computeCodexOutputTokPerSecFromSamples([]);
    expect(empty).toEqual({ outputTokPerSec: null, generationMs: null, measuredSamples: 0 });

    // 3 parallel samples: genMs = 2500, 3400, 8300 => total 14200ms; total out = 1050 => 73.94 tok/s
    // (NOT 1050 / 9.0s = 116.7 tok/s or 3x inflated!)
    const parallel = computeCodexOutputTokPerSecFromSamples([
      { status: 200, ttfbMs: 500, elapsedMs: 3000, usage: { output_tokens: 300 } },
      { status: 200, ttfbMs: 600, elapsedMs: 4000, usage: { output_tokens: 350 } },
      { status: 200, ttfbMs: 700, elapsedMs: 9000, usage: { output_tokens: 400 } },
      // Failed / empty samples ignored
      { status: 429, ttfbMs: 100, elapsedMs: 200, usage: { output_tokens: 999 } },
      { status: 200, ttfbMs: 100, elapsedMs: 500, usage: { output_tokens: 0 } },
    ]);
    expect(parallel.measuredSamples).toBe(3);
    expect(parallel.generationMs).toBe(14200);
    expect(parallel.outputTokPerSec).toBeCloseTo(73.94, 2);

    // Buffered response where headers arrive with final chunk (elapsed - ttfb < 100ms): uses elapsedMs
    const buffered = computeCodexOutputTokPerSecFromSamples([
      { status: 200, ttfbMs: 980, elapsedMs: 1000, usage: { output_tokens: 50 } },
    ]);
    expect(buffered.generationMs).toBe(1000);
    expect(buffered.outputTokPerSec).toBe(50);

    // Persisted value wins directly
    expect(resolveCodexOutputTokPerSec({ outputTokPerSec: 88.5, elapsedMs: 1000, usage: { output_tokens: 999 } })).toBe(88.5);

    // Legacy 3-sample fingerprint record missing outputTokPerSec (no 3x inflation)
    expect(resolveCodexOutputTokPerSec({
      probeMode: "fingerprint",
      ttfbMs: 500,
      elapsedMs: 3500,
      usage: { output_tokens: 900 },
      fingerprint: { expectedOutputs: 3, usedOutputs: 3 },
      sampleErrors: [],
    })).toBe(100); // 900 / ((3.0s) * 3)

    // Legacy partial fingerprint record (2 failed => divisor 1)
    expect(resolveCodexOutputTokPerSec({
      probeMode: "fingerprint",
      ttfbMs: 500,
      elapsedMs: 4500,
      usage: { output_tokens: 400 },
      fingerprint: { expectedOutputs: 3, usedOutputs: 1 },
      sampleErrors: ["timeout", "timeout"],
    })).toBe(100); // 400 / 4.0s

    // Legacy protocol / missing usage / invalid values => null
    expect(resolveCodexOutputTokPerSec({ probeMode: "protocol", status: 200, elapsedMs: 500, usage: null })).toBeNull();
    expect(resolveCodexOutputTokPerSec({ usage: { output_tokens: 0 }, elapsedMs: 1000 })).toBeNull();
    expect(resolveCodexOutputTokPerSec({ usage: { output_tokens: 100 }, elapsedMs: 0 })).toBeNull();
    expect(resolveCodexOutputTokPerSec({ outputTokPerSec: Number.NaN })).toBeNull();
    expect(resolveCodexOutputTokPerSec(null)).toBeNull();
  });

  it("keeps safety_buffering off standard Responses JSON and delivers it via onRouting callback", async () => {
    const encoder = new TextEncoder();
    const sse = [
      `event: response.created\ndata: ${JSON.stringify({
        type: "response.created",
        safety_buffering: false,
        response: { id: "resp_1", created_at: 1000, model: "gpt-6.2-sol", service_tier: "auto" },
      })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          id: "resp_1",
          status: "completed",
          model: "gpt-6.2-sol",
          service_tier: "auto",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
          usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
        },
      })}\n\n`,
    ].join("");
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(sse));
        controller.close();
      },
    });
    let sidecar = null;
    const out = await convertResponsesStreamToJson(stream, {
      onRouting: (meta) => { sidecar = meta; },
    });
    expect(out.model).toBe("gpt-6.2-sol");
    expect(out.service_tier).toBe("auto");
    expect(out).not.toHaveProperty("safety_buffering");
    expect(sidecar).toEqual({
      model: "gpt-6.2-sol",
      serviceTier: "auto",
      safetyBuffering: false,
    });
  });
});

describe("codexRouting store, persistence, and legacy DB compatibility", () => {
  const originalDataDir = process.env.DATA_DIR;
  let tempDir;
  let db;
  let routingStore;
  let requestDiagnostics;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-codex-routing-"));
    process.env.DATA_DIR = tempDir;
    vi.resetModules();
    db = await import("@/lib/db/index.js");
    await db.initDb();
    await db.updateSettings({ enableObservability: false, observabilityBatchSize: 1 });
    routingStore = await import("@/lib/codexRoutingCheck/store.js");
    requestDiagnostics = await import("@/lib/requestDiagnostics.js");
  });

  afterAll(() => {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  });

  it("probes accounts concurrently, never replays turn-state, and persists without secrets", async () => {
    const connHealthy = await db.createProviderConnection({
      provider: "codex",
      authType: "oauth",
      name: "healthy@example.com",
      email: "healthy@example.com",
      accessToken: "secret-access-token-1",
      expiresAt: new Date(Date.now() + 86400_000).toISOString(),
      providerSpecificData: { workspaceId: "ws-1" },
    });
    const connDegraded = await db.createProviderConnection({
      provider: "codex",
      authType: "oauth",
      name: "degraded@example.com",
      email: "degraded@example.com",
      accessToken: "secret-access-token-2",
      expiresAt: new Date(Date.now() + 86400_000).toISOString(),
      providerSpecificData: { workspaceId: "ws-2" },
    });

    const seenHeaders = [];
    const mockFetch = async (_url, options) => {
      seenHeaders.push(options.headers);
      const isHealthy = options.headers["ChatGPT-Account-ID"] === "ws-1";
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        start(controller) {
          const event = isHealthy
            ? { type: "response.created", safety_buffering: false, response: { id: "resp_h", model: "gpt-6.2-sol", service_tier: "auto" } }
            : { type: "response.created", response: { id: "resp_d", model: "gpt-6.2-sol", service_tier: "auto" } };
          controller.enqueue(encoder.encode(`event: response.created\ndata: ${JSON.stringify(event)}\n\n`));
          controller.close();
        },
      });
      const headers = new Headers({
        "Content-Type": "text/event-stream",
        "Set-Cookie": "sid=must-not-leak",
        "X-Codex-Turn-State": FAKE_TURN_STATE,
        "X-Oai-Request-Id": isHealthy ? "req-h" : "req-d",
        "CF-Ray": isHealthy ? "ray-h-KIX" : "ray-d-NRT",
        "X-Codex-Plan-Type": "prolite",
        ...(isHealthy ? {
          "X-Codex-Safety-Buffering-Enabled": "true",
          "X-Codex-Safety-Buffering-Faster-Model": "gpt-6-luna",
        } : {}),
      });
      return new Response(body, { status: 200, headers });
    };

    const run = await routingStore.runCodexRoutingChecks(
      { all: true, model: "gpt-6.2-sol", effort: "low", fingerprint: false, parallel: 2 },
      { probeFn: (args) => routingStore.probeCodexAccountRouting({ ...args, fetchImpl: mockFetch }) }
    );
    expect(run.count).toBe(2);
    expect(seenHeaders.every((h) => !("x-codex-turn-state" in h) && !("X-Codex-Turn-State" in h))).toBe(true);

    const healthyRes = run.results.find((r) => r.connectionId === connHealthy.id);
    const degradedRes = run.results.find((r) => r.connectionId === connDegraded.id);
    expect(healthyRes.verdict).toBe("matched");
    expect(healthyRes.turnState.length).toBe(780);
    expect(degradedRes.verdict).toBe("no_safety_buffering");
    expect(degradedRes.turnState.length).toBe(780);

    const persisted = fs.readFileSync(path.join(tempDir, "codex-routing-checks.json"), "utf8");
    expect(persisted).not.toContain("secret-access-token");
    expect(persisted).not.toContain("must-not-leak");
    expect(persisted).not.toContain(FAKE_TURN_STATE);

    const deleted = routingStore.deleteCodexRoutingChecks({ all: true });
    expect(deleted.deleted).toBe(2);
  });

  it("forwards proxyPoolId, abort signal, and persists lastRefreshAt on OAuth refresh", async () => {
    const pool = await db.createProxyPool({
      name: "Inactive Strict Pool",
      proxyUrl: "",
      isActive: false,
      strictProxy: true,
    });
    const staleIso = new Date(Date.now() - 10 * 86400_000).toISOString();
    const conn = await db.createProviderConnection({
      provider: "codex",
      authType: "oauth",
      name: "strict-pool@example.com",
      email: "strict-pool@example.com",
      accessToken: "old-token",
      refreshToken: "old-refresh-token",
      expiresAt: new Date(Date.now() + 86400_000).toISOString(),
      lastRefreshAt: staleIso,
      providerSpecificData: { proxyPoolId: pool.id, chatgptPlanType: "prolite" },
    });

    const newRefreshAt = new Date().toISOString();
    let seenRefreshProxyOpts = null;
    let seenFetchProxyOpts = null;
    const res = await routingStore.probeCodexAccountRouting({
      connectionId: conn.id,
      model: "gpt-6.2-sol",
      effort: "low",
      fingerprint: false,
      refreshImpl: async (_provider, _creds, _log, proxyOpts) => {
        seenRefreshProxyOpts = proxyOpts;
        return {
          accessToken: "new-token",
          refreshToken: "new-refresh-token",
          expiresAt: new Date(Date.now() + 86400_000).toISOString(),
          lastRefreshAt: newRefreshAt,
        };
      },
      fetchImpl: async (_url, _options, proxyOpts) => {
        seenFetchProxyOpts = proxyOpts;
        return new Response("event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"model\":\"gpt-6.2-sol\"}}\n\n", {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });

    expect(seenRefreshProxyOpts.proxyPoolId).toBe(pool.id);
    expect(seenRefreshProxyOpts.strictProxy).toBe(true);
    expect(seenRefreshProxyOpts.signal).toBeInstanceOf(AbortSignal);
    expect(seenFetchProxyOpts.proxyPoolId).toBe(pool.id);
    expect(seenFetchProxyOpts.strictProxy).toBe(true);
    expect(seenFetchProxyOpts.signal).toBeInstanceOf(AbortSignal);
    expect(res.verdict).toBe("no_safety_buffering");

    const updated = await db.getProviderConnectionById(conn.id);
    expect(updated.lastRefreshAt).toBe(newRefreshAt);

    const listed = await routingStore.listCodexRoutingChecks();
    const listedAcc = listed.accounts.find((a) => a.id === conn.id);
    expect(listedAcc.accountPlan).toMatchObject({ type: "prolite", label: "Pro Lite", source: "account" });
  });

  it("refuses direct connection on inactive strict proxy pool via real proxyAwareFetch", async () => {
    const proxyKeys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];
    const saved = Object.fromEntries(proxyKeys.map((k) => [k, process.env[k]]));
    for (const k of proxyKeys) delete process.env[k];
    try {
      const pool = await db.createProxyPool({
        name: "Strict Empty Pool",
        proxyUrl: "",
        isActive: false,
        strictProxy: true,
      });
      const conn = await db.createProviderConnection({
        provider: "codex",
        authType: "oauth",
        name: "strict-refuse@example.com",
        email: "strict-refuse@example.com",
        accessToken: "valid-token",
        expiresAt: new Date(Date.now() + 86400_000).toISOString(),
        lastRefreshAt: new Date().toISOString(),
        providerSpecificData: { proxyPoolId: pool.id, chatgptPlanType: "plus" },
      });

      const res = await routingStore.probeCodexAccountRouting({
        connectionId: conn.id,
        model: "gpt-6.2-sol",
        effort: "low",
        fingerprint: false,
      });
      expect(res.verdict).toBe("error");
      expect(res.error).toMatch(/strictProxy=true|Proxy required/i);
    } finally {
      for (const k of proxyKeys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  it("supports stopping an active batch cleanly and guards delete while running", async () => {
    const conn = await db.createProviderConnection({
      provider: "codex",
      authType: "oauth",
      name: "stop-test@example.com",
      email: "stop-test@example.com",
      accessToken: "valid-token",
      expiresAt: new Date(Date.now() + 86400_000).toISOString(),
    });

    let started;
    const probeStarted = new Promise((resolve) => { started = resolve; });
    const runPromise = routingStore.runCodexRoutingChecks(
      { ids: [conn.id], model: "gpt-6.2-sol", effort: "low", parallel: 1 },
      {
        probeFn: ({ signal }) => new Promise((resolve) => {
          started();
          const onAbort = () => resolve({ connectionId: conn.id, verdict: "error", reasons: ["cancelled"], error: "检测已取消。" });
          if (signal.aborted) return onAbort();
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      }
    );

    await probeStarted;
    expect(() => routingStore.deleteCodexRoutingChecks({ all: true })).toThrow(/正在执行/);
    const stopped = routingStore.stopCodexRoutingChecks();
    expect(stopped.stopping).toBe(true);
    const out = await runPromise;
    expect(out.aborted).toBe(true);
    expect(out.results[0].reasons).toContain("cancelled");
  });

  it("prunes stale routing check results belonging to deleted accounts", async () => {
    const storePath = path.join(tempDir, "codex-routing-checks.json");
    const existing = JSON.parse(fs.readFileSync(storePath, "utf8"));
    existing["deleted-conn-ghost"] = { connectionId: "deleted-conn-ghost", verdict: "matched" };
    fs.writeFileSync(storePath, JSON.stringify(existing));

    delete globalThis.__ninerouterCodexRoutingChecks;
    vi.resetModules();
    const freshStore = await import("@/lib/codexRoutingCheck/store.js");
    const listed = await freshStore.listCodexRoutingChecks();
    expect(listed.accounts.some((a) => a.id === "deleted-conn-ghost")).toBe(false);
    const after = JSON.parse(fs.readFileSync(storePath, "utf8"));
    expect(after).not.toHaveProperty("deleted-conn-ghost");
  });

  it("runs offline lmfpd fingerprint mode, handles partial timeout, and flags silent routing", async () => {
    const fpMod = await import("@/lib/codexRoutingCheck/fingerprint.js");
    const bank = fpMod.getFingerprintBankInfo();
    expect(bank.available).toBe(true);
    expect(bank.modelCount).toBeGreaterThanOrEqual(80);

    const conn = await db.createProviderConnection({
      provider: "codex",
      authType: "oauth",
      name: "silent-route@example.com",
      email: "silent-route@example.com",
      accessToken: "valid-token",
      expiresAt: new Date(Date.now() + 86400_000).toISOString(),
      lastRefreshAt: new Date().toISOString(),
      providerSpecificData: { chatgptPlanType: "prolite" },
    });

    let callIdx = 0;
    const res = await routingStore.probeCodexAccountRouting({
      connectionId: conn.id,
      model: "gpt-6.3-astra",
      effort: "low",
      fingerprint: true,
      challengeGenerator: async () => [
        { id: "c1", expected_count: 300, prompt: "p1" },
        { id: "c2", expected_count: 305, prompt: "p2" },
        { id: "c3", expected_count: 310, prompt: "p3" },
      ],
      fetchImpl: async () => {
        const idx = callIdx++;
        if (idx > 0) throw new DOMException("Timed out", "TimeoutError");
        const sse = [
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r1", model: "gpt-6.3-astra", service_tier: "auto" } })}\n\n`,
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "7, 42, 118, 255" })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "r1", model: "gpt-6.3-astra", usage: { input_tokens: 210, output_tokens: 1032, output_tokens_details: { reasoning_tokens: 104 } } } })}\n\n`,
        ].join("");
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream", "X-Oai-Request-Id": "req-fp-1", "X-Codex-Turn-State": FAKE_TURN_STATE },
        });
      },
      fingerprintScorer: async (outputs, { expectedOutputs }) => {
        expect(outputs).toHaveLength(1);
        expect(expectedOutputs).toBe(3);
        return {
          decision: "partial",
          prediction: "gpt-5.6-luna",
          predictionName: "gpt-5.6-luna",
          familyPrediction: "gpt",
          familyPredictionName: "GPT",
          rankingScore: 3.9558,
          probability: null,
          probabilityStatus: "unavailable",
          usedOutputs: 1,
          expectedOutputs: 3,
          builtAt: bank.builtAt,
          candidates: [
            { model: "gpt-5.6-luna", displayName: "gpt-5.6-luna", score: 3.9558, probability: null },
            { model: "gpt-6-luna", displayName: "gpt-6-luna", score: 2.2503, probability: null },
          ],
        };
      },
    });

    expect(res.probeMode).toBe("fingerprint");
    expect(res.verdict).toBe("model_mismatch");
    expect(res.mismatchSource).toBe("fingerprint");
    expect(res.actualModel).toBe("gpt-5.6-luna");
    expect(res.sseModels).toEqual(["gpt-6.3-astra"]);
    expect(res.sampleErrors).toHaveLength(2);
    expect(res.okSamples).toBe(1);
    expect(res.totalSamples).toBe(3);
    expect(typeof res.outputTokPerSec === "number" || res.outputTokPerSec === null).toBe(true);
    expect(res.usage).toEqual({ input_tokens: 210, output_tokens: 1032, reasoning_tokens: 104 });
    expect(res.turnState.length).toBe(780);
    expect(JSON.stringify(res)).not.toContain(FAKE_TURN_STATE);
  });

  it("computes outputTokPerSec cleanly on persisted legacy results without modifying disk", async () => {
    const conn = await db.createProviderConnection({
      provider: "codex",
      authType: "oauth",
      name: "legacy-tps@example.com",
      email: "legacy-tps@example.com",
      accessToken: "valid-token",
      expiresAt: new Date(Date.now() + 86400_000).toISOString(),
    });
    const storePath = path.join(tempDir, "codex-routing-checks.json");
    const existing = fs.existsSync(storePath) ? JSON.parse(fs.readFileSync(storePath, "utf8")) : {};
    existing[conn.id] = {
      connectionId: conn.id,
      probeMode: "fingerprint",
      requestedModel: "gpt-6.3-astra",
      expectedModel: "gpt-6.3-astra",
      effort: "low",
      status: 200,
      ttfbMs: 500,
      elapsedMs: 5500,
      checkedAt: "2026-12-30T01:00:00.000Z",
      usage: { input_tokens: 600, output_tokens: 1200, reasoning_tokens: 150 },
      fingerprint: { decision: "scored", prediction: "gpt-6.3-astra", probability: 0.99, probabilityStatus: "reference_calibrated", usedOutputs: 3, expectedOutputs: 3, candidates: [] },
      sampleErrors: [],
      verdict: "matched",
      reasons: ["model_matched"],
    };
    fs.writeFileSync(storePath, JSON.stringify(existing));

    delete globalThis.__ninerouterCodexRoutingChecks;
    vi.resetModules();
    const freshStore = await import("@/lib/codexRoutingCheck/store.js");
    const listed = await freshStore.listCodexRoutingChecks();
    const legacyAcc = listed.accounts.find((a) => a.id === conn.id);
    // 1200 / ((5.5 - 0.5) * 3) = 80 tok/s
    expect(legacyAcc.result.outputTokPerSec).toBe(80);
    expect(legacyAcc.result.outputTokPerSecEstimated).toBe(true);

    // Ensure disk JSON was NOT rewritten on read
    const afterDisk = JSON.parse(fs.readFileSync(storePath, "utf8"));
    expect(afterDisk[conn.id].outputTokPerSec).toBeUndefined();
  });

  it("scores replies offline via bundled lmfpd-sdk and lmfpd-data with zero network calls", async () => {
    const fpMod = await import("@/lib/codexRoutingCheck/fingerprint.js");
    const detector = await fpMod.getLmfpdDetector();
    expect(detector.builtAt).toBeTruthy();
    const seq = Array.from({ length: 300 }, (_, i) => ((i * 73 + 17) % 355) + 1).join(", ");
    const scored = await fpMod.scoreFingerprintOutputs([
      { text: seq, expected_count: 300 },
      { text: seq, expected_count: 300 },
      { text: seq, expected_count: 300 },
    ]);
    expect(scored).toBeTruthy();
    expect(scored.usedOutputs).toBeLessThanOrEqual(3);
    expect(scored.builtAt).toBe(detector.builtAt);
  });

  it("saves live routing metadata alongside usageHistory and stays compatible with legacy rows", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const adapter = await getAdapter();
    const now = new Date().toISOString();
    // Legacy row without routing metadata
    adapter.run(
      `INSERT INTO usageHistory(timestamp, provider, model, connectionId, promptTokens, completionTokens, status, tokens, meta) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [now, "codex", "gpt-6.2-sol", "conn-legacy", 10, 5, "ok", JSON.stringify({ prompt_tokens: 10, completion_tokens: 5 }), JSON.stringify({ latency: { total: 500, ttft: 100 } })]
    );

    const routing = buildCodexRoutingMeta({
      requestedModel: "gpt-6.2-sol",
      headers: new Headers({
        "X-Oai-Request-Id": "req-live-1",
        "CF-Ray": "ray-live-NRT",
        "X-Codex-Turn-State": FAKE_TURN_STATE,
      }),
      sseModel: "gpt-6-luna",
    });

    await db.saveRequestUsage({
      provider: "codex",
      model: "gpt-6.2-sol",
      connectionId: "conn-live",
      timestamp: new Date(Date.now() + 1000).toISOString(),
      tokens: { prompt_tokens: 20, completion_tokens: 8 },
      latency: { total: 600, ttft: 120 },
      status: "ok",
      routing,
    });

    const details = await db.getUsageRequestDetails({ provider: "codex", page: 1, pageSize: 10 });
    const legacyRow = details.details.find((d) => d.connectionId === "conn-legacy");
    const liveRow = details.details.find((d) => d.connectionId === "conn-live");
    expect(legacyRow.routing).toBeUndefined();
    expect(liveRow.routing).toMatchObject({
      requestedModel: "gpt-6.2-sol",
      actualModel: "gpt-6-luna",
      mismatch: true,
      requestId: "req-live-1",
      turnStateLength: 780,
    });

    const report = await requestDiagnostics.getRequestDiagnostics({
      start: Date.now() - 3600_000,
      end: Date.now() + 3600_000,
      slowMs: 60000,
      page: 1,
      pageSize: 20,
      issue: "all",
      detailsOnly: true,
      includeAnalysis: false,
      provider: "codex",
      model: "all",
    });
    const diagLegacy = report.details.find((d) => d.connectionId === "conn-legacy");
    const diagLive = report.details.find((d) => d.connectionId === "conn-live");
    expect(diagLegacy.routing).toBeUndefined();
    expect(diagLive.routing.actualModel).toBe("gpt-6-luna");
    expect(diagLive.routing.mismatch).toBe(true);
    expect(diagLive.requestId).toBe("req-live-1");
  });
});

describe("CodexRoutingCheckPanel card metrics and interactions", () => {
  const require = createRequire(import.meta.url);
  let code;

  beforeAll(async () => {
    const swc = require("next/dist/build/swc");
    await swc.loadBindings();
    const source = fs.readFileSync(
      new URL("../../src/app/(dashboard)/dashboard/diagnostics/CodexRoutingCheckPanel.js", import.meta.url),
      "utf8"
    );
    ({ code } = await swc.transform(source, {
      filename: "CodexRoutingCheckPanel.js",
      jsc: { parser: { syntax: "ecmascript", jsx: true }, transform: { react: { runtime: "automatic" } } },
      module: { type: "commonjs" },
    }));
  });

  afterEach(() => vi.unstubAllGlobals());

  function mountPanel(data, locale = "zh-CN") {
    const fetchMock = vi.fn(async (_url, options) => ({
      ok: true,
      json: async () => options?.method === "DELETE" ? { deleted: 1 } : data,
    }));
    vi.stubGlobal("fetch", fetchMock);
    const states = [];
    let cursor = 0;
    const mod = { exports: {} };
    const scopedRequire = (name) => {
      if (name === "react") {
        return {
          ...require("react"),
          useEffect: () => {},
          useCallback: (fn) => fn,
          useMemo: (fn) => fn(),
          useRef: (value) => ({ current: value }),
          useState: (initial) => {
            const index = cursor++;
            if (!Object.hasOwn(states, index)) {
              states[index] = index === 0 ? locale : index === 1 ? data : (typeof initial === "function" ? initial() : initial);
            }
            return [states[index], (value) => { states[index] = typeof value === "function" ? value(states[index]) : value; }];
          },
        };
      }
      if (name === "react/jsx-runtime") return require(name);
      if (name === "next/link") return "a";
      if (name === "@/shared/components/Button") return "button";
      if (name === "@/shared/components/Modal") return { ConfirmModal: "confirm-modal" };
      if (name === "@/shared/components/AccountQualityBadge") return "quality-badge";
      if (name === "@/shared/components/AccountPlanBadge") return "plan-badge";
      if (name === "@/shared/utils/codexRouting.js") return { ensureFingerprintProbabilities, resolveCodexOutputTokPerSec };
      if (name === "open-sse/providers/thinkingLevels.js") return { getThinkingLevels: () => ["low", "medium", "high"] };
      if (name === "@/i18n/preference") return { getPreferredLocale: () => locale };
      if (name === "@/i18n/runtime") return { onLocaleChange: () => () => {} };
      return name;
    };
    new Function("require", "module", "exports", code)(scopedRequire, mod, mod.exports);

    const walk = (node) => {
      if (Array.isArray(node)) return node.flatMap(walk);
      if (!node || typeof node !== "object") return [];
      if (typeof node.type === "function") return walk(node.type(node.props));
      return [node, ...walk(node.props?.children)];
    };
    const renderNodes = () => {
      cursor = 0;
      const root = mod.exports.default();
      return walk(root);
    };
    const textOf = (node) => {
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (Array.isArray(node)) return node.map(textOf).join("");
      if (!node || typeof node !== "object") return "";
      if (typeof node.type === "function") return textOf(node.type(node.props));
      return textOf(node.props?.children);
    };
    return { fetchMock, renderNodes, textOf };
  }

  it("renders exposed bottom metrics for fingerprint, legacy, and protocol cards and toggles technical details", async () => {
    const data = {
      fingerprintBank: { available: true, modelCount: 90, builtAt: "2026-12-01" },
      defaultModel: "gpt-6.3-astra",
      models: [{ id: "gpt-6.3-astra", name: "gpt-6.3-astra", efforts: ["low", "medium", "high"] }],
      accounts: [
        {
          id: "acc-fp",
          name: "Pro Verified",
          email: "pro@example.com",
          enabled: true,
          provider: "codex",
          result: {
            connectionId: "acc-fp",
            probeMode: "fingerprint",
            requestedModel: "gpt-6.3-astra",
            expectedModel: "gpt-6.3-astra",
            actualModel: "gpt-6.3-astra",
            effort: "low",
            status: 200,
            ttfbMs: 620,
            elapsedMs: 4200,
            generationMs: 10500,
            outputTokPerSec: 98.4,
            okSamples: 3,
            totalSamples: 3,
            checkedAt: "2026-12-30T01:20:00.000Z",
            headerModel: "gpt-6.3-astra",
            sseModels: ["gpt-6.3-astra"],
            safetyBufferingEnabled: "true",
            turnState: { present: true, length: 780, decodedBytes: 585, looksBase64: true, prefix: "gAAA" },
            requestId: "req-fp-99",
            cfRay: "abc123-KIX",
            cfPop: "KIX",
            planType: "prolite",
            activeLimit: "premium",
            serviceTier: "auto",
            usage: { input_tokens: 630, output_tokens: 1032, reasoning_tokens: 104 },
            rawHeaders: { "openai-model": "gpt-6.3-astra", "cf-ray": "abc123-KIX" },
            fingerprint: {
              decision: "scored",
              prediction: "gpt-6.3-astra",
              probability: 0.996,
              probabilityStatus: "reference_calibrated",
              usedOutputs: 3,
              expectedOutputs: 3,
              candidates: [
                { model: "gpt-6.3-astra", displayName: "gpt-6.3-astra", probability: 0.996, score: 4.5 },
                { model: "gpt-6.2-sol", displayName: "gpt-6.2-sol", probability: 0.003, score: 1.2 },
              ],
            },
            verdict: "matched",
          },
        },
        {
          id: "acc-legacy",
          name: "Legacy Account",
          email: "legacy@example.com",
          enabled: true,
          provider: "codex",
          result: {
            connectionId: "acc-legacy",
            probeMode: "fingerprint",
            requestedModel: "gpt-6.3-astra",
            expectedModel: "gpt-6.3-astra",
            actualModel: "gpt-6.3-astra",
            effort: "low",
            status: 200,
            ttfbMs: 500,
            elapsedMs: 5500,
            checkedAt: "2026-12-29T23:10:00.000Z",
            usage: { input_tokens: 500, output_tokens: 1200, reasoning_tokens: 0 },
            fingerprint: {
              decision: "scored",
              prediction: "gpt-6.3-astra",
              probability: 0.91,
              probabilityStatus: "reference_calibrated",
              usedOutputs: 3,
              expectedOutputs: 3,
              candidates: [],
            },
            sampleErrors: [],
            verdict: "matched",
          },
        },
        {
          id: "acc-proto",
          name: "Protocol Account",
          email: "proto@example.com",
          enabled: true,
          provider: "codex",
          result: {
            connectionId: "acc-proto",
            probeMode: "protocol",
            requestedModel: "gpt-6.3-astra",
            expectedModel: "gpt-6.3-astra",
            actualModel: "gpt-6.3-astra",
            effort: "low",
            status: 200,
            ttfbMs: 320,
            elapsedMs: 410,
            outputTokPerSec: null,
            checkedAt: "2026-12-30T01:22:00.000Z",
            verdict: "no_safety_buffering",
          },
        },
      ],
    };

    const ui = mountPanel(data, "zh-CN");
    const initialNodes = ui.renderNodes();
    const fpCard = initialNodes.find((n) => n.props?.["data-connection-id"] === "acc-fp");
    const fpText = ui.textOf(fpCard);
    expect(fpText).toContain("输出 tok/s");
    expect(fpText).toContain("98.4");
    expect(fpText).toContain("输出 tokens");
    expect(fpText).toContain("1,032");
    expect(fpText).toContain("总耗时");
    expect(fpText).toContain("4.2 秒");
    expect(fpText).toContain("TTFB 620 ms");
    expect(fpText).toContain("有效样本");
    expect(fpText).toContain("3/3");
    expect(fpText).toContain("检测时间");
    expect(initialNodes.find((n) => n.props?.["data-routing-tech-details"])).toBeUndefined();

    // Legacy card missing outputTokPerSec computes 1200 / ((5.5-0.5)*3) = 80.0
    const legacyCard = initialNodes.find((n) => n.props?.["data-connection-id"] === "acc-legacy");
    expect(ui.textOf(legacyCard)).toContain("80.0");
    expect(ui.textOf(legacyCard)).toContain("回算");

    // Protocol card shows HTTP 200 for effective samples and — for tok/s
    const protoCard = initialNodes.find((n) => n.props?.["data-connection-id"] === "acc-proto");
    const protoText = ui.textOf(protoCard);
    expect(protoText).toContain("HTTP 200");
    expect(protoText).toContain("协议");

    // Toggle technical details on fingerprint card directly
    const fpToggle = fpCard.props ? ui.textOf(fpCard) && (() => {
      const findIn = (node) => {
        if (Array.isArray(node)) {
          for (const child of node) {
            const hit = findIn(child);
            if (hit) return hit;
          }
          return null;
        }
        if (!node || typeof node !== "object") return null;
        if (node.type === "button" && node.props?.["aria-expanded"] === false) return node;
        return findIn(node.props?.children);
      };
      return findIn(fpCard);
    })() : null;
    expect(fpToggle).toBeTruthy();
    fpToggle.props.onClick();

    const expandedNodes = ui.renderNodes();
    const techDrawer = expandedNodes.find((n) => n.props?.["data-routing-tech-details"]);
    expect(techDrawer).toBeTruthy();
    const techText = ui.textOf(techDrawer);
    expect(techText).toContain("openai-model");
    expect(techText).toContain("SSE / 响应体 model");
    expect(techText).toContain("x-codex-turn-state");
    expect(techText).toContain("req-fp-99");
    expect(techText).toContain("abc123-KIX");
    expect(techText).toContain("prolite / premium");
    expect(techText).toContain("auto");
    expect(techText).toContain("原始响应头（2）");

    // Single-card delete calls DELETE /api/codex-routing-check with { id }
    const deleteBtn = expandedNodes.find((n) => n.type === "button" && n.props?.["aria-label"] === "删除 codex Pro Verified 的 gpt-6.3-astra 检测结果");
    expect(deleteBtn).toBeTruthy();
    await deleteBtn.props.onClick();
    const deleteCall = ui.fetchMock.mock.calls.find(([, opts]) => opts?.method === "DELETE");
    expect(deleteCall).toBeTruthy();
    expect(deleteCall[0]).toBe("/api/codex-routing-check");
    expect(JSON.parse(deleteCall[1].body)).toEqual({ id: "acc-fp" });

    // Check English labels render correctly
    const enUi = mountPanel(data, "en");
    const enText = enUi.textOf(enUi.renderNodes().find((n) => n.props?.["data-connection-id"] === "acc-fp"));
    expect(enText).toContain("Output tok/s");
    expect(enText).toContain("Output tokens");
    expect(enText).toContain("Total time");
    expect(enText).toContain("Samples");
    expect(enText).toContain("Checked");
    expect(enText).toContain("Technical Details");
    expect(enText).toContain("Delete");
  });

  it("supports multi-provider filtering, non-Codex card rendering without false safety warnings, and batch delete", async () => {
    const data = {
      fingerprintBank: { available: true, modelCount: 90, builtAt: "2026-12-20T00:00:00Z" },
      defaultProvider: "codex",
      providers: [
        { id: "codex", name: "OpenAI Codex", defaultModel: "gpt-6.3-astra", models: [{ id: "gpt-6.3-astra", name: "GPT-6.3 Astra", efforts: ["low", "high"] }] },
        { id: "deepseek", name: "DeepSeek", defaultModel: "deepseek-chat", models: [{ id: "deepseek-chat", name: "DeepSeek Chat", efforts: [] }] },
        { id: "claude", name: "Claude Code", defaultModel: "claude-sonnet-4-5", models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", efforts: ["low", "high"] }] },
      ],
      accounts: [
        {
          id: "cx-1",
          name: "Codex Account",
          email: "cx@example.com",
          enabled: true,
          provider: "codex",
          providerName: "OpenAI Codex",
          result: {
            connectionId: "cx-1",
            provider: "codex",
            probeMode: "protocol",
            requestedModel: "gpt-6.3-astra",
            expectedModel: "gpt-6.3-astra",
            actualModel: "gpt-6.3-astra",
            effort: "low",
            status: 200,
            ttfbMs: 300,
            elapsedMs: 420,
            checkedAt: "2026-12-30T01:22:00.000Z",
            verdict: "no_safety_buffering",
          },
        },
        {
          id: "ds-1",
          name: "DeepSeek Main",
          email: "",
          enabled: true,
          provider: "deepseek",
          providerName: "DeepSeek",
          result: {
            connectionId: "ds-1",
            provider: "deepseek",
            providerName: "DeepSeek",
            probeMode: "protocol",
            requestedModel: "deepseek-chat",
            expectedModel: "deepseek-chat",
            actualModel: "deepseek-chat",
            effort: "",
            status: 200,
            ttfbMs: 210,
            elapsedMs: 380,
            requestId: "req-ds-42",
            checkedAt: "2026-12-30T01:23:00.000Z",
            verdict: "matched",
            rawHeaders: { "x-request-id": "req-ds-42" },
          },
        },
        {
          id: "cl-1",
          name: "Claude Key",
          email: "",
          enabled: false,
          provider: "claude",
          providerName: "Claude Code",
          result: {
            connectionId: "cl-1",
            provider: "claude",
            providerName: "Claude Code",
            probeMode: "fingerprint",
            requestedModel: "claude-sonnet-4-5",
            expectedModel: "claude-sonnet-4-5",
            actualModel: "claude-sonnet-4-5",
            effort: "low",
            status: 200,
            ttfbMs: 400,
            elapsedMs: 2100,
            outputTokPerSec: 65.2,
            usage: { input_tokens: 90, output_tokens: 240, reasoning_tokens: 0 },
            fingerprint: {
              decision: "scored",
              prediction: "claude-sonnet-4-5",
              probability: 0.912,
              probabilityStatus: "reference_calibrated",
              usedOutputs: 3,
              expectedOutputs: 3,
              candidates: [{ model: "claude-sonnet-4-5", displayName: "Claude Sonnet 4.5", probability: 0.912 }],
            },
            checkedAt: "2026-12-30T01:24:00.000Z",
            verdict: "matched",
            rawHeaders: { "anthropic-request-id": "req-cl-77" },
          },
        },
      ],
    };

    const ui = mountPanel(data, "zh-CN");
    const nodes = ui.renderNodes();
    const providerSelect = nodes.find((n) => n.type === "select" && n.props?.["aria-label"] === "供应商");
    expect(providerSelect).toBeTruthy();
    expect(ui.textOf(providerSelect)).toContain("OpenAI Codex");
    expect(ui.textOf(providerSelect)).toContain("DeepSeek");
    expect(ui.textOf(providerSelect)).toContain("Claude Code");

    // Non-Codex protocol card must NOT display "无安全缓冲" or amber warning text
    const dsCard = nodes.find((n) => n.props?.["data-connection-id"] === "ds-1");
    expect(dsCard.props["data-provider"]).toBe("deepseek");
    expect(dsCard.props["data-verdict"]).toBe("matched");
    const dsText = ui.textOf(dsCard);
    expect(dsText).toContain("DeepSeek");
    expect(dsText).toContain("已核验上游返回模型");
    expect(dsText).toContain("非 Codex 供应商不检测安全缓冲头");
    expect(dsText).not.toContain("未返回安全缓冲信号");
    expect(dsText).not.toContain("无安全缓冲");

    // Technical details for non-Codex shows non-Codex protocol note instead of turn-state (cl-1 is 01:24, ds-1 is 01:23, cx-1 is 01:22)
    const dsToggle = nodes
      .filter((n) => n.type === "button" && n.props?.["aria-expanded"] === false)[1];
    dsToggle.props.onClick();
    const expandedDs = ui.renderNodes().find((n) => n.props?.["data-routing-tech-details"]);
    expect(ui.textOf(expandedDs)).toContain("非 Codex 供应商，不检查 x-codex-safety-buffering / turn-state");
    expect(ui.textOf(expandedDs)).not.toContain("x-codex-turn-state");

    // Filter results to deepseek only and verify visible cards + batch delete button count
    const filterProviderSelect = ui.renderNodes().find((n) => n.type === "select" && n.props?.["aria-label"] === "筛选供应商");
    filterProviderSelect.props.onChange({ target: { value: "deepseek" } });
    const filteredNodes = ui.renderNodes();
    const visibleCards = filteredNodes.filter((n) => n.props?.["data-routing-card"]);
    expect(visibleCards.map((c) => c.props["data-connection-id"])).toEqual(["ds-1"]);

    const batchDeleteBtn = filteredNodes.find((n) => n.type === "button" && ui.textOf(n).includes("删除筛选结果（1）"));
    expect(batchDeleteBtn).toBeTruthy();
    batchDeleteBtn.props.onClick();
    const confirmModal = ui.renderNodes().find((n) => n.type === "confirm-modal" && n.props?.isOpen === true);
    expect(confirmModal).toBeTruthy();
    await confirmModal.props.onConfirm();
    const batchDeleteCall = ui.fetchMock.mock.calls.find(([, opts]) => opts?.method === "DELETE");
    expect(batchDeleteCall).toBeTruthy();
    expect(JSON.parse(batchDeleteCall[1].body)).toEqual({ ids: ["ds-1"] });
  });

  it("hides untested accounts, excludes them from counts, renders multiple models per account, and shows empty state", async () => {
    const data = {
      fingerprintBank: { available: true, modelCount: 90, builtAt: "2026-12-20T00:00:00Z" },
      defaultProvider: "codex",
      providers: [
        { id: "codex", name: "OpenAI Codex", defaultModel: "gpt-6.3-astra", models: [{ id: "gpt-6.3-astra" }, { id: "gpt-6.2-sol" }] },
        { id: "deepseek", name: "DeepSeek", defaultModel: "deepseek-chat", models: [{ id: "deepseek-chat" }] },
      ],
      accounts: [
        {
          id: "cx-multi",
          name: "Codex Multi",
          email: "multi@example.com",
          enabled: true,
          provider: "codex",
          providerName: "OpenAI Codex",
          results: [
            {
              id: "hash-astra-low",
              connectionId: "cx-multi",
              provider: "codex",
              requestedModel: "gpt-6.3-astra",
              expectedModel: "gpt-6.3-astra",
              actualModel: "gpt-6.3-astra",
              effort: "low",
              probeMode: "protocol",
              status: 200,
              checkedAt: "2026-12-30T02:00:00.000Z",
              verdict: "matched",
            },
            {
              id: "hash-sol-low",
              connectionId: "cx-multi",
              provider: "codex",
              requestedModel: "gpt-6.2-sol",
              expectedModel: "gpt-6.2-sol",
              actualModel: "gpt-6.2-sol",
              effort: "low",
              probeMode: "protocol",
              status: 200,
              checkedAt: "2026-12-30T01:55:00.000Z",
              verdict: "matched",
            },
          ],
          result: {
            id: "hash-astra-low",
            connectionId: "cx-multi",
            requestedModel: "gpt-6.3-astra",
            verdict: "matched",
          },
        },
        { id: "cx-untested-1", name: "Untested 1", enabled: true, provider: "codex", providerName: "OpenAI Codex", results: [], result: null },
        { id: "ds-untested-2", name: "Untested 2", enabled: true, provider: "deepseek", providerName: "DeepSeek", results: [], result: null },
        { id: "ds-untested-3", name: "Untested 3", enabled: false, provider: "deepseek", providerName: "DeepSeek", results: [], result: null },
      ],
    };

    const ui = mountPanel(data, "zh-CN");
    const nodes = ui.renderNodes();
    const renderedCards = nodes.filter((n) => n.props?.["data-routing-card"]);
    // Only 2 real result cards render; 0 untested cards render
    expect(renderedCards.map((c) => c.props["data-routing-card"])).toEqual(["hash-astra-low", "hash-sol-low"]);

    const summary = nodes.find((n) => n.type === "p" && n.props?.["aria-live"] === "polite");
    expect(ui.textOf(summary)).toContain("全部结果 2");
    expect(ui.textOf(summary)).not.toContain("未检测");

    // Top account selector still includes all matching accounts
    const accountSelect = nodes.find((n) => n.type === "select" && n.props?.["aria-label"] === "测试账号");
    expect(ui.textOf(accountSelect)).toContain("Codex Multi");
    expect(ui.textOf(accountSelect)).toContain("Untested 1");

    // Deleting the gpt-6.2-sol card sends its exact composite result id, not connectionId
    const delSolBtn = nodes.find((n) => n.type === "button" && n.props?.["aria-label"] === "删除 OpenAI Codex Codex Multi 的 gpt-6.2-sol 检测结果");
    expect(delSolBtn).toBeTruthy();
    await delSolBtn.props.onClick();
    const delCall = ui.fetchMock.mock.calls.find(([, opts]) => opts?.method === "DELETE");
    expect(JSON.parse(delCall[1].body)).toEqual({ id: "hash-sol-low" });

    // Empty state when pool has accounts but zero results
    const emptyUi = mountPanel({
      ...data,
      accounts: data.accounts.map((a) => ({ ...a, results: [], result: null })),
    }, "zh-CN");
    const emptyNodes = emptyUi.renderNodes();
    expect(emptyNodes.filter((n) => n.props?.["data-routing-card"])).toHaveLength(0);
    expect(emptyUi.textOf(emptyNodes)).toContain("暂无检测结果。可在上方选择账号和模型开始检测。");
  });

  it("renders normalized percentages for 1/3 and legacy score-only partial cards with zero 评分 text", () => {
    const data = {
      fingerprintBank: { available: true, modelCount: 90, builtAt: "2026-12-20T00:00:00Z" },
      defaultProvider: "codex",
      providers: [{ id: "codex", name: "OpenAI Codex", defaultModel: "gpt-6.3-astra", models: [{ id: "gpt-6.3-astra" }] }],
      accounts: [
        {
          id: "cx-part",
          name: "Codex Partial",
          enabled: true,
          provider: "codex",
          providerName: "OpenAI Codex",
          results: [
            {
              id: "hash-part-1",
              connectionId: "cx-part",
              provider: "codex",
              requestedModel: "gpt-6.3-astra",
              expectedModel: "gpt-6.3-astra",
              actualModel: "gpt-6-luna",
              effort: "low",
              probeMode: "fingerprint",
              status: 200,
              checkedAt: "2026-12-30T02:40:00.000Z",
              verdict: "model_mismatch",
              fingerprint: {
                decision: "partial",
                prediction: "gpt-6-luna",
                rankingScore: 3.79,
                probability: null,
                probabilityStatus: "unavailable",
                usedOutputs: 1,
                expectedOutputs: 3,
                candidates: [
                  { model: "gpt-6-luna", displayName: "gpt-6-luna", score: 3.79, probability: null },
                  { model: "gpt-6.3-astra", displayName: "gpt-6.3-astra", score: 3.12, probability: null },
                  { model: "gpt-6.2-sol", displayName: "gpt-6.2-sol", score: 2.55, probability: null },
                ],
              },
            },
          ],
        },
      ],
    };

    const ui = mountPanel(data, "zh-CN");
    const card = ui.renderNodes().find((n) => n.props?.["data-routing-card"] === "hash-part-1");
    const text = ui.textOf(card);
    expect(text).toMatch(/\d+\.\d{2}%/);
    expect(text).toContain("1/3");
    expect(text).not.toContain("评分");
    expect(text).not.toContain("校准");
    expect(text).not.toContain("3.79");
  });
});

describe("multi-provider routing utilities and store", () => {
  it("normalizes partial 1/3 and 2/3 fingerprint scores to probabilities summing to ~1.0", () => {
    const partial = ensureFingerprintProbabilities({
      decision: "partial",
      prediction: "gpt-6-luna",
      rankingScore: 3.79,
      probability: null,
      probabilityStatus: "unavailable",
      usedOutputs: 1,
      expectedOutputs: 3,
      candidates: [
        { model: "gpt-6-luna", score: 3.79, probability: null },
        { model: "gpt-6.3-astra", score: 3.12, probability: null },
        { model: "gpt-6.2-sol", score: 2.55, probability: null },
      ],
    });
    expect(partial.calibrationTau).toBe(DEFAULT_FINGERPRINT_TAU);
    expect(partial.probability).toBeCloseTo(partial.candidates[0].probability, 6);
    const sum = partial.candidates.reduce((acc, item) => acc + item.probability, 0);
    expect(sum).toBeCloseTo(1, 5);
    expect(partial.candidates[0].probability).toBeGreaterThan(partial.candidates[1].probability);
    expect(partial.candidates[1].probability).toBeGreaterThan(partial.candidates[2].probability);
  });

  it("runs the 3 fingerprint challenges sequentially per account and stops immediately on abort", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-seq-fp-"));
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = tmpDir;
    delete globalThis.__ninerouterCodexRoutingChecks;

    try {
      vi.resetModules();
      const db = await import("@/lib/localDb");
      const conn = await db.createProviderConnection({
        provider: "deepseek",
        authType: "apikey",
        name: "DS Seq",
        apiKey: "sk-seq-test",
        isActive: true,
      });
      const store = await import("@/lib/codexRoutingCheck/store");

      let inFlight = 0;
      let maxInFlight = 0;
      const order = [];
      const seqFetch = vi.fn(async (_url, init) => {
        const body = JSON.parse(init.body);
        const label = body.messages[0].content;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push(`start:${label}`);
        await new Promise((r) => setTimeout(r, 15));
        order.push(`end:${label}`);
        inFlight -= 1;
        return new Response(
          'data: {"object":"chat.completion.chunk","model":"deepseek-chat","choices":[{"delta":{"content":"1 2 3"}}]}\n\n' +
          'data: [DONE]\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } }
        );
      });

      await store.probeCodexAccountRouting({
        connectionId: conn.id,
        model: "deepseek-chat",
        effort: "",
        fingerprint: true,
        fetchImpl: seqFetch,
        challengeGenerator: async () => [
          { prompt: "c1", expected_count: 3 },
          { prompt: "c2", expected_count: 3 },
          { prompt: "c3", expected_count: 3 },
        ],
        fingerprintScorer: async () => ({
          decision: "scored",
          prediction: "deepseek-chat",
          probability: 0.9,
          probabilityStatus: "reference_calibrated",
          usedOutputs: 3,
          expectedOutputs: 3,
          candidates: [{ model: "deepseek-chat", probability: 0.9 }],
        }),
      });

      expect(maxInFlight).toBe(1);
      expect(order).toEqual(["start:c1", "end:c1", "start:c2", "end:c2", "start:c3", "end:c3"]);

      // Verify abort stops before starting challenge 2 or 3
      const abortController = new AbortController();
      const abortFetch = vi.fn(async () => {
        abortController.abort();
        throw new DOMException("aborted", "AbortError");
      });
      const abortedRes = await store.probeCodexAccountRouting({
        connectionId: conn.id,
        model: "deepseek-chat",
        effort: "",
        fingerprint: true,
        signal: abortController.signal,
        fetchImpl: abortFetch,
        challengeGenerator: async () => [
          { prompt: "c1", expected_count: 3 },
          { prompt: "c2", expected_count: 3 },
          { prompt: "c3", expected_count: 3 },
        ],
      });
      expect(abortFetch).toHaveBeenCalledTimes(1);
      expect(abortedRes.sampleErrors).toContain("检测已取消。");
    } finally {
      process.env.DATA_DIR = prevDataDir;
      delete globalThis.__ninerouterCodexRoutingChecks;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("completely overwrites the previous result on re-check without mixing old samples or scores", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-fresh-recheck-"));
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = tmpDir;
    delete globalThis.__ninerouterCodexRoutingChecks;

    try {
      vi.resetModules();
      const db = await import("@/lib/localDb");
      const conn = await db.createProviderConnection({
        provider: "deepseek",
        authType: "apikey",
        name: "DS Recheck",
        apiKey: "sk-recheck-test",
        isActive: true,
      });
      const store = await import("@/lib/codexRoutingCheck/store");

      // Run 1: returns gpt-6-luna / 95% / 3/3 / usage 900
      let runNumber = 1;
      const runFetch = vi.fn(async () => new Response(
        runNumber === 1
          ? 'data: {"object":"chat.completion.chunk","model":"deepseek-chat","choices":[{"delta":{"content":"run1"}}]}\n\ndata: {"object":"chat.completion.chunk","model":"deepseek-chat","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":300}}\n\ndata: [DONE]\n\n'
          : 'data: {"object":"chat.completion.chunk","model":"deepseek-chat","choices":[{"delta":{"content":"run2"}}]}\n\ndata: {"object":"chat.completion.chunk","model":"deepseek-chat","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":20}}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream", "x-request-id": `req-run-${runNumber}` } }
      ));
      const seenOutputs = [];
      const scorer = vi.fn(async (outputs) => {
        seenOutputs.push(outputs);
        return runNumber === 1
          ? {
              decision: "scored",
              prediction: "gpt-6-luna",
              probability: 0.95,
              probabilityStatus: "reference_calibrated",
              usedOutputs: 3,
              expectedOutputs: 3,
              candidates: [{ model: "gpt-6-luna", score: 4.1, probability: 0.95 }],
            }
          : {
              decision: "scored",
              prediction: "deepseek-chat",
              probability: 0.82,
              probabilityStatus: "reference_calibrated",
              usedOutputs: 3,
              expectedOutputs: 3,
              candidates: [{ model: "deepseek-chat", score: 3.4, probability: 0.82 }],
            };
      });

      const probe = (opts) => store.probeCodexAccountRouting({
        ...opts,
        fetchImpl: runFetch,
        challengeGenerator: async () => [
          { prompt: `r${runNumber}-1`, expected_count: 3 },
          { prompt: `r${runNumber}-2`, expected_count: 3 },
          { prompt: `r${runNumber}-3`, expected_count: 3 },
        ],
        fingerprintScorer: scorer,
      });

      await store.runCodexRoutingChecks(
        { provider: "deepseek", model: "deepseek-chat", effort: "", fingerprint: true, ids: [conn.id] },
        { probeFn: probe }
      );

      // Run 2: same key, brand new outputs and score
      runNumber = 2;
      await store.runCodexRoutingChecks(
        { provider: "deepseek", model: "deepseek-chat", effort: "", fingerprint: true, ids: [conn.id] },
        { probeFn: probe }
      );

      const listed = await store.listCodexRoutingChecks();
      const results = listed.accounts.find((a) => a.id === conn.id).results;
      expect(results).toHaveLength(1);
      expect(seenOutputs[1].map((o) => o.text)).toEqual(["run2", "run2", "run2"]);
      expect(results[0].requestId).toBe("req-run-2");
      expect(results[0].actualModel).toBe("deepseek-chat");
      expect(results[0].verdict).toBe("matched");
      expect(results[0].usage).toEqual({ input_tokens: 30, output_tokens: 60, reasoning_tokens: 0 });
      expect(results[0].fingerprint.prediction).toBe("deepseek-chat");
      expect(results[0].fingerprint.probability).toBe(0.82);
      expect(results[0].fingerprint.candidates).toEqual([{ model: "deepseek-chat", score: 3.4, probability: 0.82 }]);
    } finally {
      process.env.DATA_DIR = prevDataDir;
      delete globalThis.__ninerouterCodexRoutingChecks;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
  it("stores independent results per provider + connectionId + model + effort and deletes only the targeted key", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-composite-key-"));
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = tmpDir;
    delete globalThis.__ninerouterCodexRoutingChecks;

    try {
      vi.resetModules();
      const db = await import("@/lib/localDb");
      const cxConn = await db.createProviderConnection({
        provider: "codex",
        authType: "oauth",
        name: "CX Multi",
        accessToken: "cx-tok",
        isActive: true,
      });
      const legacyConn = await db.createProviderConnection({
        provider: "codex",
        authType: "oauth",
        name: "CX Legacy",
        accessToken: "cx-legacy-tok",
        isActive: true,
      });
      await db.createProviderConnection({
        provider: "deepseek",
        authType: "apikey",
        name: "DS Untested",
        apiKey: "ds-tok",
        isActive: true,
      });

      // Seed legacy single-connectionId keyed record without `provider` or `id`
      fs.writeFileSync(path.join(tmpDir, "codex-routing-checks.json"), JSON.stringify({
        [legacyConn.id]: {
          connectionId: legacyConn.id,
          requestedModel: "gpt-6.1-sol",
          expectedModel: "gpt-6.1-sol",
          actualModel: "gpt-6.1-sol",
          status: 200,
          verdict: "matched",
          checkedAt: "2026-12-29T00:00:00.000Z",
        },
      }));

      const store = await import("@/lib/codexRoutingCheck/store");
      await store.runCodexRoutingChecks(
        { provider: "codex", model: "gpt-6.3-astra", effort: "low", fingerprint: false, ids: [cxConn.id] },
        { probeFn: async ({ connectionId, model, effort }) => ({ connectionId, provider: "codex", requestedModel: model, expectedModel: model, actualModel: model, effort, status: 200, verdict: "matched", checkedAt: "2026-12-30T02:00:00.000Z" }) }
      );
      await store.runCodexRoutingChecks(
        { provider: "codex", model: "gpt-6.2-sol", effort: "low", fingerprint: false, ids: [cxConn.id] },
        { probeFn: async ({ connectionId, model, effort }) => ({ connectionId, provider: "codex", requestedModel: model, expectedModel: model, actualModel: model, effort, status: 200, verdict: "matched", checkedAt: "2026-12-30T02:01:00.000Z" }) }
      );
      await store.runCodexRoutingChecks(
        { provider: "codex", model: "gpt-6.3-astra", effort: "high", fingerprint: false, ids: [cxConn.id] },
        { probeFn: async ({ connectionId, model, effort }) => ({ connectionId, provider: "codex", requestedModel: model, expectedModel: model, actualModel: model, effort, status: 200, verdict: "matched", checkedAt: "2026-12-30T02:02:00.000Z" }) }
      );

      const listed = await store.listCodexRoutingChecks();
      const multiAcc = listed.accounts.find((a) => a.id === cxConn.id);
      expect(multiAcc.results).toHaveLength(3);
      expect(new Set(multiAcc.results.map((r) => r.id)).size).toBe(3);

      // Legacy migrated record is intact and has composite id
      const legacyAcc = listed.accounts.find((a) => a.id === legacyConn.id);
      expect(legacyAcc.results).toHaveLength(1);
      expect(legacyAcc.results[0].provider).toBe("codex");
      expect(legacyAcc.results[0].id).toBe(store.buildRoutingCheckResultId({
        provider: "codex",
        connectionId: legacyConn.id,
        model: "gpt-6.1-sol",
        effort: "",
      }));

      // Delete only gpt-6.2-sol (low); both gpt-6.3-astra records remain untouched
      const solId = multiAcc.results.find((r) => r.requestedModel === "gpt-6.2-sol").id;
      expect(store.deleteCodexRoutingChecks({ id: solId })).toEqual({ deleted: 1 });
      const afterSingleDelete = await store.listCodexRoutingChecks();
      const remaining = afterSingleDelete.accounts.find((a) => a.id === cxConn.id).results;
      expect(remaining).toHaveLength(2);
      expect(remaining.every((r) => r.requestedModel === "gpt-6.3-astra")).toBe(true);

      // Legacy delete by bare connectionId still clears that account's migrated record
      expect(store.deleteCodexRoutingChecks({ id: legacyConn.id })).toEqual({ deleted: 1 });
      const afterLegacyDelete = await store.listCodexRoutingChecks();
      expect(afterLegacyDelete.accounts.find((a) => a.id === legacyConn.id).results).toHaveLength(0);
    } finally {
      process.env.DATA_DIR = prevDataDir;
      delete globalThis.__ninerouterCodexRoutingChecks;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
  it("normalizes non-codex model ids without stripping effort-like model suffixes", () => {
    expect(normalizeRoutingModelId("codex", "cx/gpt-6.2-sol-xhigh")).toBe("gpt-6.2-sol");
    expect(normalizeRoutingModelId("qwen", "qwen/qwen3-max")).toBe("qwen3-max");
    expect(normalizeRoutingModelId("deepseek", "deepseek/deepseek-chat")).toBe("deepseek-chat");
    expect(normalizeRoutingModelId("openai", "openai/gpt-4o[1m]")).toBe("gpt-4o");
  });

  it("extracts non-codex diagnostic headers while dropping secrets", () => {
    const headers = new Headers({
      "Authorization": "Bearer secret-1",
      "X-Api-Key": "sk-secret-2",
      "Anthropic-Auth-Token": "tok-secret-3",
      "Anthropic-Request-Id": "req_ant_01",
      "Anthropic-Ratelimit-Requests-Remaining": "99",
      "X-Upstream-Model": "deepseek-chat",
      "X-Deepseek-Trace": "tr-123",
      "X-Codex-Turn-State": FAKE_TURN_STATE,
    });
    const extracted = extractCodexRoutingHeaders(headers);
    expect(extracted.requestId).toBe("req_ant_01");
    expect(extracted.headerModel).toBe("deepseek-chat");
    expect(extracted.rawHeaders["anthropic-ratelimit-requests-remaining"]).toBe("99");
    expect(extracted.rawHeaders["x-deepseek-trace"]).toBe("tr-123");
    const serialized = JSON.stringify(extracted);
    expect(serialized).not.toContain("secret-1");
    expect(serialized).not.toContain("sk-secret-2");
    expect(serialized).not.toContain("tok-secret-3");
    expect(serialized).not.toContain(FAKE_TURN_STATE);
  });

  it("never flags non-codex providers as no_safety_buffering", () => {
    const nonCodex = evaluateCodexRoutingCheck({
      provider: "deepseek",
      requestedModel: "deepseek-chat",
      status: 200,
      sseModels: ["deepseek-chat"],
      safetyBufferingEnabled: null,
      safetyBufferingFasterModel: null,
      sseSafetyBuffering: undefined,
    });
    expect(nonCodex.verdict).toBe("matched");
    expect(nonCodex.reasons).toContain("non_codex_protocol");

    const codex = evaluateCodexRoutingCheck({
      provider: "codex",
      requestedModel: "gpt-6.3-astra",
      status: 200,
      sseModels: ["gpt-6.3-astra"],
      safetyBufferingEnabled: null,
      safetyBufferingFasterModel: null,
      sseSafetyBuffering: undefined,
    });
    expect(codex.verdict).toBe("no_safety_buffering");
  });

  it("parses SSE routing snapshots and normalizes usage across OpenAI Chat, Anthropic, and Gemini", () => {
    expect(parseSseRoutingSnapshot({
      object: "chat.completion.chunk",
      model: "deepseek-chat",
      choices: [{ delta: { content: "12" } }],
    })).toMatchObject({ model: "deepseek-chat" });

    expect(parseSseRoutingSnapshot({
      type: "message_start",
      message: { model: "claude-sonnet-4-5-20250929" },
    })).toMatchObject({ model: "claude-sonnet-4-5-20250929" });

    expect(parseSseRoutingSnapshot({
      modelVersion: "gemini-2.5-pro",
      candidates: [{ content: { parts: [{ text: "1 2 3" }] } }],
    })).toMatchObject({ model: "gemini-2.5-pro" });

    expect(normalizeProbeUsage({ prompt_tokens: 10, completion_tokens: 25, completion_tokens_details: { reasoning_tokens: 5 } }))
      .toEqual({ input_tokens: 10, output_tokens: 25, reasoning_tokens: 5 });
    expect(normalizeProbeUsage({ promptTokenCount: 11, candidatesTokenCount: 22, thoughtsTokenCount: 7 }))
      .toEqual({ input_tokens: 11, output_tokens: 22, reasoning_tokens: 7 });
    expect(normalizeProbeUsage({ input_tokens: 12, output_tokens: 30 }))
      .toEqual({ input_tokens: 12, output_tokens: 30, reasoning_tokens: 0 });
  });

  it("probes non-codex API-key providers with fingerprint scoring, reads legacy codex records, and supports batch delete by ids", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-multi-routing-"));
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = tmpDir;
    delete globalThis.__ninerouterCodexRoutingChecks;

    try {
      vi.resetModules();
      const db = await import("@/lib/localDb");
      const dsConn = await db.createProviderConnection({
        provider: "deepseek",
        authType: "apikey",
        name: "DS Key",
        apiKey: "sk-ds-test-secret",
        isActive: true,
      });
      const cxConn = await db.createProviderConnection({
        provider: "codex",
        authType: "oauth",
        name: "CX Legacy",
        accessToken: "cx-tok-secret",
        isActive: true,
      });
      const clConn = await db.createProviderConnection({
        provider: "claude",
        authType: "apikey",
        name: "Claude Key",
        apiKey: "sk-ant-test-secret",
        isActive: true,
      });

      // Seed a legacy persisted result without `provider` field
      fs.writeFileSync(path.join(tmpDir, "codex-routing-checks.json"), JSON.stringify({
        [cxConn.id]: {
          connectionId: cxConn.id,
          requestedModel: "gpt-6.3-astra",
          expectedModel: "gpt-6.3-astra",
          actualModel: "gpt-6.3-astra",
          status: 200,
          ttfbMs: 300,
          elapsedMs: 1200,
          verdict: "matched",
          checkedAt: "2026-12-29T00:00:00.000Z",
        },
      }));

      const store = await import("@/lib/codexRoutingCheck/store");

      // 1. DeepSeek fingerprint check via OpenAI Chat SSE
      const dsFetch = vi.fn(async () => new Response(
        'data: {"object":"chat.completion.chunk","model":"deepseek-chat","choices":[{"delta":{"content":"1 2 3"}}]}\n\n' +
        'data: {"object":"chat.completion.chunk","model":"deepseek-chat","choices":[],"usage":{"prompt_tokens":15,"completion_tokens":30}}\n\n' +
        'data: [DONE]\n\n',
        {
          status: 200,
          headers: { "content-type": "text/event-stream", "x-request-id": "ds-req-1" },
        }
      ));

      const dsResult = await store.probeCodexAccountRouting({
        connectionId: dsConn.id,
        model: "deepseek-chat",
        effort: "",
        fingerprint: true,
        fetchImpl: dsFetch,
        challengeGenerator: async () => [{ prompt: "pick 3", expected_count: 3 }],
        fingerprintScorer: async () => ({
          decision: "scored",
          prediction: "deepseek-chat",
          probability: 0.94,
          probabilityStatus: "reference_calibrated",
          usedOutputs: 1,
          expectedOutputs: 1,
          candidates: [{ model: "deepseek-chat", displayName: "DeepSeek Chat", probability: 0.94 }],
        }),
      });

      expect(dsResult.provider).toBe("deepseek");
      expect(dsResult.verdict).toBe("matched");
      expect(dsResult.actualModel).toBe("deepseek-chat");
      expect(dsResult.requestId).toBe("ds-req-1");
      expect(dsResult.usage).toEqual({ input_tokens: 15, output_tokens: 30, reasoning_tokens: 0 });
      expect(dsResult.reasons).toContain("non_codex_protocol");
      expect(JSON.stringify(dsResult)).not.toContain("sk-ds-test-secret");

      // 2. Claude protocol check via Anthropic Messages SSE
      const clFetch = vi.fn(async () => new Response(
        'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":12}}}\n\n' +
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        {
          status: 200,
          headers: { "content-type": "text/event-stream", "anthropic-request-id": "ant-req-9" },
        }
      ));

      const clResult = await store.probeCodexAccountRouting({
        connectionId: clConn.id,
        model: "claude-sonnet-4-5",
        effort: "low",
        fingerprint: false,
        fetchImpl: clFetch,
      });

      expect(clResult.provider).toBe("claude");
      expect(clResult.verdict).toBe("matched");
      expect(clResult.actualModel).toBe("claude-sonnet-4-5");
      expect(clResult.requestId).toBe("ant-req-9");
      expect(JSON.stringify(clResult)).not.toContain("sk-ant-test-secret");

      // 3. listCodexRoutingChecks exposes all providers and normalizes legacy record
      const listed = await store.listCodexRoutingChecks();
      expect(listed.providers.map((p) => p.id).sort()).toEqual(["claude", "codex", "deepseek"]);
      const legacyEntry = listed.accounts.find((a) => a.id === cxConn.id);
      expect(legacyEntry.result.provider).toBe("codex");

      // 4. runCodexRoutingChecks scopes by provider and batch delete by ids deletes only targeted records
      await store.runCodexRoutingChecks(
        { provider: "deepseek", model: "deepseek-chat", fingerprint: false, all: true },
        { probeFn: async () => dsResult }
      );
      await store.runCodexRoutingChecks(
        { provider: "claude", model: "claude-sonnet-4-5", fingerprint: false, all: true },
        { probeFn: async () => clResult }
      );

      const deletedBatch = store.deleteCodexRoutingChecks({ ids: [dsConn.id] });
      expect(deletedBatch).toEqual({ deleted: 1 });

      const afterDelete = await store.listCodexRoutingChecks();
      expect(afterDelete.accounts.find((a) => a.id === dsConn.id).result).toBeNull();
      expect(afterDelete.accounts.find((a) => a.id === cxConn.id).result).not.toBeNull();
      expect(afterDelete.accounts.find((a) => a.id === clConn.id).result).not.toBeNull();
    } finally {
      process.env.DATA_DIR = prevDataDir;
      delete globalThis.__ninerouterCodexRoutingChecks;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("forwards discoverModels accurately and preserves non-codex -max suffixes in resolveActualCodexModel", async () => {
    expect(resolveActualCodexModel({
      provider: "qwen",
      requestedModel: "qwen3-max",
      sseModel: "qwen3-max",
    })).toEqual({
      actualModel: "qwen3-max",
      mismatch: false,
      mismatchSource: null,
    });
    expect(resolveActualCodexModel({
      provider: "codex",
      requestedModel: "gpt-6.2-sol-high",
      sseModel: "gpt-6.2-sol",
    })).toEqual({
      actualModel: "gpt-6.2-sol",
      mismatch: false,
      mismatchSource: null,
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-p1-fixes-"));
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = tmpDir;
    delete globalThis.__ninerouterCodexRoutingChecks;

    try {
      vi.resetModules();
      const catalogMod = await import("@/lib/codexTrials/catalog");
      const spy = vi.spyOn(catalogMod, "getTrialProviders").mockResolvedValue([]);
      const store = await import("@/lib/codexRoutingCheck/store");

      await store.listCodexRoutingChecks({ discoverModels: true });
      expect(spy).toHaveBeenLastCalledWith(expect.any(Array), { discoverModels: true });

      await store.listCodexRoutingChecks({ discoverModels: false });
      expect(spy).toHaveBeenLastCalledWith(expect.any(Array), { discoverModels: false });
      spy.mockRestore();
    } finally {
      process.env.DATA_DIR = prevDataDir;
      delete globalThis.__ninerouterCodexRoutingChecks;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles protocol SSE errors, stream_options include_usage, Bedrock profile auth, Copilot token, and Vertex SA refresh", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-p1-auth-"));
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = tmpDir;
    delete globalThis.__ninerouterCodexRoutingChecks;

    try {
      vi.resetModules();
      const db = await import("@/lib/localDb");
      const store = await import("@/lib/codexRoutingCheck/store");

      // 1. OpenAI fingerprint probe sends stream_options.include_usage = true
      const oaiConn = await db.createProviderConnection({
        provider: "openai",
        authType: "apikey",
        name: "OpenAI Key",
        apiKey: "sk-oai-test",
        isActive: true,
      });
      const oaiBodies = [];
      const oaiFetch = vi.fn(async (_url, init) => {
        oaiBodies.push(JSON.parse(init.body));
        return new Response(
          'data: {"object":"chat.completion.chunk","model":"gpt-4o","choices":[{"delta":{"content":"1 2 3"}}]}\n\n' +
          'data: {"object":"chat.completion.chunk","model":"gpt-4o","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":20}}\n\n' +
          'data: [DONE]\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } }
        );
      });
      const oaiRes = await store.probeCodexAccountRouting({
        connectionId: oaiConn.id,
        model: "gpt-4o",
        effort: "ultra",
        fingerprint: true,
        fetchImpl: oaiFetch,
        challengeGenerator: async () => [{ prompt: "pick 3", expected_count: 3 }],
        fingerprintScorer: async () => ({
          decision: "scored",
          prediction: "gpt-4o",
          probability: 0.9,
          probabilityStatus: "reference_calibrated",
          usedOutputs: 1,
          expectedOutputs: 1,
          candidates: [{ model: "gpt-4o", probability: 0.9 }],
        }),
      });
      expect(oaiRes.verdict).toBe("matched");
      expect(oaiBodies[0].stream_options).toEqual({ include_usage: true });

      // 2. Protocol-only SSE error is surfaced instead of dropped
      const errFetch = vi.fn(async () => new Response(
        'data: {"error":{"message":"upstream overloaded"}}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } }
      ));
      const errRes = await store.probeCodexAccountRouting({
        connectionId: oaiConn.id,
        model: "gpt-4o",
        fingerprint: false,
        fetchImpl: errFetch,
      });
      expect(errRes.verdict).toBe("error");
      expect(errRes.okSamples).toBe(0);
      expect(errRes.error).toContain("upstream overloaded");

      // 3. Multi-endpoint model targetFormat (opencode-zen gpt-6.3-astra -> Responses)
      const ozConn = await db.createProviderConnection({
        provider: "opencode-zen",
        authType: "apikey",
        name: "OpenCode Zen",
        apiKey: "oc-key-test",
        isActive: true,
      });
      const ozUrls = [];
      const ozBodies = [];
      const ozFetch = vi.fn(async (url, init) => {
        ozUrls.push(String(url));
        ozBodies.push(JSON.parse(init.body));
        return new Response(
          'data: {"type":"response.created","response":{"model":"gpt-6.3-astra"}}\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } }
        );
      });
      const ozRes = await store.probeCodexAccountRouting({
        connectionId: ozConn.id,
        model: "gpt-6.3-astra",
        effort: "persistent",
        fingerprint: false,
        fetchImpl: ozFetch,
      });
      expect(ozRes.verdict).toBe("matched");
      expect(ozUrls[0]).toContain("/responses");
      expect(ozBodies[0].input).toBeDefined();

      // 4. Bedrock profile auth passes credential gate without apiKey
      const brConn = await db.createProviderConnection({
        provider: "bedrock",
        authType: "apikey",
        name: "Bedrock SSO",
        providerSpecificData: { profile: "dev-sso", region: "us-east-1" },
        isActive: true,
      });
      const brFetch = vi.fn(async () => new Response(
        'data: {"type":"message_start","message":{"model":"anthropic.claude-3-5-sonnet-20241022-v2:0"}}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } }
      ));
      const brRes = await store.probeCodexAccountRouting({
        connectionId: brConn.id,
        model: "anthropic.claude-3-5-sonnet-20241022-v2:0",
        fingerprint: false,
        fetchImpl: brFetch,
      });
      expect(brRes.reasons).not.toContain("missing_credentials");
      expect(brRes.verdict).toBe("matched");

      // 5. GitHub Copilot promotes copilotToken and preserves providerSpecificData on refresh
      const ghConn = await db.createProviderConnection({
        provider: "github",
        authType: "oauth",
        name: "Copilot Account",
        accessToken: "",
        refreshToken: "gh-ref-1",
        providerSpecificData: { copilotToken: "old-copilot-tok", customTag: "keep-me" },
        isActive: true,
      });
      const ghHeadersSeen = [];
      const ghRefresh = vi.fn(async () => ({
        accessToken: "gh-acc-new",
        copilotToken: "new-copilot-tok",
        copilotTokenExpiresAt: 1900000000,
        lastRefreshAt: "2026-12-30T01:00:00.000Z",
      }));
      const ghFetch = vi.fn(async (_url, init) => {
        ghHeadersSeen.push(init.headers);
        return new Response(
          'data: {"object":"chat.completion.chunk","model":"gpt-4o","choices":[{"delta":{"content":"OK"}}]}\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } }
        );
      });
      const ghRes = await store.probeCodexAccountRouting({
        connectionId: ghConn.id,
        model: "gpt-4o",
        fingerprint: false,
        refreshImpl: ghRefresh,
        fetchImpl: ghFetch,
      });
      expect(ghRes.verdict).toBe("matched");
      expect(ghHeadersSeen[0].Authorization || ghHeadersSeen[0].authorization).toBe("Bearer new-copilot-tok");
      const persistedGh = await db.getProviderConnectionById(ghConn.id);
      expect(persistedGh.providerSpecificData.customTag).toBe("keep-me");
      expect(persistedGh.providerSpecificData.copilotToken).toBe("new-copilot-tok");

      // 6. Vertex Service Account JSON refreshes without refreshToken
      const fakeSa = JSON.stringify({
        type: "service_account",
        client_email: "qa@test.iam.gserviceaccount.com",
        private_key: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n",
        project_id: "test-proj",
      });
      const vxConn = await db.createProviderConnection({
        provider: "vertex",
        authType: "apikey",
        name: "Vertex SA",
        apiKey: fakeSa,
        isActive: true,
      });
      const vxRefresh = vi.fn(async () => ({
        accessToken: "vx-minted-tok",
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        lastRefreshAt: "2026-12-30T01:00:00.000Z",
      }));
      const vxFetch = vi.fn(async () => new Response(
        JSON.stringify({ modelVersion: "gemini-2.5-pro", candidates: [{ content: { parts: [{ text: "OK" }] } }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      ));
      const vxRes = await store.probeCodexAccountRouting({
        connectionId: vxConn.id,
        model: "gemini-2.5-pro",
        fingerprint: false,
        refreshImpl: vxRefresh,
        fetchImpl: vxFetch,
      });
      expect(vxRefresh).toHaveBeenCalledTimes(1);
      expect(vxRes.verdict).toBe("matched");
    } finally {
      process.env.DATA_DIR = prevDataDir;
      delete globalThis.__ninerouterCodexRoutingChecks;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("codexRouting live progress, async start, and stop convergence", () => {
  it("starts asynchronously with queued/running cards, streams bounded round output without secrets, and lands completed cards immediately", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-live-progress-"));
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = tmpDir;
    delete globalThis.__ninerouterCodexRoutingChecks;

    try {
      vi.resetModules();
      const db = await import("@/lib/localDb");
      const acc1 = await db.createProviderConnection({
        provider: "codex",
        authType: "oauth",
        name: "Live-1",
        email: "live1@example.com",
        accessToken: "sk-live-secret-1",
        expiresAt: new Date(Date.now() + 86400_000).toISOString(),
        lastRefreshAt: new Date().toISOString(),
      });
      const acc2 = await db.createProviderConnection({
        provider: "codex",
        authType: "oauth",
        name: "Live-2",
        email: "live2@example.com",
        accessToken: "sk-live-secret-2",
        expiresAt: new Date(Date.now() + 86400_000).toISOString(),
        lastRefreshAt: new Date().toISOString(),
      });
      const acc3 = await db.createProviderConnection({
        provider: "codex",
        authType: "oauth",
        name: "Live-3",
        email: "live3@example.com",
        accessToken: "sk-live-secret-3",
        expiresAt: new Date(Date.now() + 86400_000).toISOString(),
        lastRefreshAt: new Date().toISOString(),
      });
      const accUntested = await db.createProviderConnection({
        provider: "codex",
        authType: "oauth",
        name: "Untested-Idle",
        email: "idle@example.com",
        accessToken: "sk-idle-secret",
        expiresAt: new Date(Date.now() + 86400_000).toISOString(),
        lastRefreshAt: new Date().toISOString(),
      });

      const store = await import("@/lib/codexRoutingCheck/store");

      let releaseAcc1;
      const acc1Gate = new Promise((resolve) => { releaseAcc1 = resolve; });
      let releaseAcc2Stream;
      const acc2Gate = new Promise((resolve) => { releaseAcc2Stream = resolve; });
      let acc2FirstChunkSeen;
      const acc2ChunkReady = new Promise((resolve) => { acc2FirstChunkSeen = resolve; });

      const started = await store.startCodexRoutingChecks(
        { provider: "codex", model: "gpt-6.3-astra", effort: "low", fingerprint: true, parallel: 2, ids: [acc1.id, acc2.id, acc3.id] },
        {
          probeFn: (opts) => store.probeCodexAccountRouting({
            ...opts,
            challengeGenerator: async () => [
              { prompt: "c1", expected_count: 3 },
              { prompt: "c2", expected_count: 3 },
              { prompt: "c3", expected_count: 3 },
            ],
            fingerprintScorer: async () => ({
              decision: "scored",
              prediction: "gpt-6.3-astra",
              probability: 0.985,
              probabilityStatus: "reference_calibrated",
              usedOutputs: 3,
              expectedOutputs: 3,
              candidates: [{ model: "gpt-6.3-astra", displayName: "gpt-6.3-astra", probability: 0.985 }],
            }),
            fetchImpl: async () => {
              const encoder = new TextEncoder();
              if (opts.connectionId === acc1.id) {
                await acc1Gate;
                const sse = [
                  `data: ${JSON.stringify({ type: "response.created", response: { model: "gpt-6.3-astra" } })}\n\n`,
                  `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "7, 14, 21" })}\n\n`,
                  `data: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 40, output_tokens: 80 } } })}\n\n`,
                ].join("");
                return new Response(sse, {
                  status: 200,
                  headers: {
                    "Content-Type": "text/event-stream",
                    "Set-Cookie": "sid=never-leak-cookie",
                    "X-Codex-Turn-State": FAKE_TURN_STATE,
                    "X-Codex-Safety-Buffering-Enabled": "true",
                  },
                });
              }
              const body = new ReadableStream({
                async start(controller) {
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "response.created", response: { model: "gpt-6.3-astra" } })}\n\n`));
                  const hugeText = `11, 22, 33, ${"99, ".repeat(1500)}STREAM_TAIL_END`;
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: hugeText })}\n\n`));
                  acc2FirstChunkSeen();
                  await acc2Gate;
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 50, output_tokens: 120 } } })}\n\n`));
                  controller.close();
                },
              });
              return new Response(body, {
                status: 200,
                headers: {
                  "Content-Type": "text/event-stream",
                  "Set-Cookie": "sid=never-leak-cookie-2",
                  "X-Codex-Turn-State": FAKE_TURN_STATE,
                  "X-Codex-Safety-Buffering-Enabled": "true",
                },
              });
            },
          }),
        }
      );

      expect(started.accepted).toBe(true);
      expect(started.count).toBe(3);
      expect(started.parallel).toBe(2);
      expect(started.jobIds).toHaveLength(3);

      // Immediately visible: 2 running, 1 queued, untested account stays empty
      await acc2ChunkReady;
      await new Promise((r) => setTimeout(r, 20));
      const midList = await store.listCodexRoutingChecks();
      expect(midList.running).toBe(true);
      expect(midList.activeBatch).toMatchObject({ total: 3, running: 2, queued: 1, completed: 0 });
      const midJson = JSON.stringify(midList);
      expect(midJson).not.toContain("sk-live-secret");
      expect(midJson).not.toContain("never-leak-cookie");
      expect(midJson).not.toContain(FAKE_TURN_STATE);

      const live1Mid = midList.accounts.find((a) => a.id === acc1.id).result;
      const live2Mid = midList.accounts.find((a) => a.id === acc2.id).result;
      const live3Mid = midList.accounts.find((a) => a.id === acc3.id).result;
      const untestedMid = midList.accounts.find((a) => a.id === accUntested.id).results;
      expect(live1Mid.status).toBe("running");
      expect(live2Mid.status).toBe("running");
      expect(live2Mid.currentRound).toBe(1);
      expect(live2Mid.totalRounds).toBe(3);
      expect(live2Mid.outputTail).toContain("STREAM_TAIL_END");
      expect(live2Mid.outputTail.length).toBeLessThanOrEqual(4000);
      expect(live2Mid.liveOutputTokens).toBeGreaterThan(0);
      expect(live2Mid.liveTokensPerSec).toBeGreaterThan(0);
      expect(live3Mid.status).toBe("queued");
      expect(untestedMid).toHaveLength(0);

      // Let acc1 finish while acc2 is still blocked on stream -> acc1 lands immediately on disk!
      releaseAcc1();
      await new Promise((resolve) => {
        const timer = setInterval(async () => {
          const snap = await store.listCodexRoutingChecks();
          const r1 = snap.accounts.find((a) => a.id === acc1.id).result;
          if (r1 && !["queued", "running"].includes(r1.status)) {
            clearInterval(timer);
            resolve();
          }
        }, 15);
      });

      const partialDone = await store.listCodexRoutingChecks();
      expect(partialDone.running).toBe(true);
      const r1Done = partialDone.accounts.find((a) => a.id === acc1.id).result;
      const r2StillRunning = partialDone.accounts.find((a) => a.id === acc2.id).result;
      const r3NowRunning = partialDone.accounts.find((a) => a.id === acc3.id).result;
      expect(r1Done.verdict).toBe("matched");
      expect(r1Done.fingerprint.probability).toBeCloseTo(0.985, 3);
      expect(r1Done.inCurrentBatch).toBe(true);
      expect(r2StillRunning.status).toBe("running");
      expect(r3NowRunning.status).toBe("running");

      const persistedMid = JSON.parse(fs.readFileSync(path.join(tmpDir, "codex-routing-checks.json"), "utf8"));
      expect(Object.keys(persistedMid)).toContain(r1Done.id);

      // Finish remaining accounts cleanly
      releaseAcc2Stream();
      await globalThis.__ninerouterCodexRoutingChecks.batchPromise;
      const finalList = await store.listCodexRoutingChecks();
      expect(finalList.running).toBe(false);
      expect(finalList.activeBatch).toBeNull();
      expect(finalList.lastBatch).toMatchObject({ total: 3, completed: 3, failed: 0, cancelled: 0, aborted: false });
      expect(finalList.accounts.find((a) => a.id === acc2.id).result.verdict).toBe("matched");
      expect(finalList.accounts.find((a) => a.id === acc3.id).result.verdict).toBe("matched");
    } finally {
      process.env.DATA_DIR = prevDataDir;
      delete globalThis.__ninerouterCodexRoutingChecks;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("converges cleanly on stop without zombie cards and preserves old and newly completed results", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-stop-converge-"));
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = tmpDir;
    delete globalThis.__ninerouterCodexRoutingChecks;

    try {
      vi.resetModules();
      const db = await import("@/lib/localDb");
      const accOld = await db.createProviderConnection({
        provider: "codex",
        authType: "oauth",
        name: "Old-History",
        accessToken: "tok-old",
        expiresAt: new Date(Date.now() + 86400_000).toISOString(),
      });
      const accNewDone = await db.createProviderConnection({
        provider: "codex",
        authType: "oauth",
        name: "New-Done",
        accessToken: "tok-done",
        expiresAt: new Date(Date.now() + 86400_000).toISOString(),
      });
      const accNewCancel = await db.createProviderConnection({
        provider: "codex",
        authType: "oauth",
        name: "New-Cancel",
        accessToken: "tok-cancel",
        expiresAt: new Date(Date.now() + 86400_000).toISOString(),
      });
      const accQueued = await db.createProviderConnection({
        provider: "codex",
        authType: "oauth",
        name: "Queued-Drop",
        accessToken: "tok-queue",
        expiresAt: new Date(Date.now() + 86400_000).toISOString(),
      });

      const store = await import("@/lib/codexRoutingCheck/store");

      // Seed accOld with a previous completed result
      await store.runCodexRoutingChecks(
        { provider: "codex", model: "gpt-6.3-astra", effort: "low", fingerprint: false, ids: [accOld.id] },
        {
          probeFn: async ({ connectionId, model, effort }) => ({
            connectionId,
            provider: "codex",
            requestedModel: model,
            expectedModel: model,
            actualModel: model,
            effort,
            probeMode: "protocol",
            status: 200,
            verdict: "matched",
            requestId: "old-req-preserved",
            checkedAt: "2026-12-30T00:00:00.000Z",
          }),
        }
      );

      let oldStarted;
      const oldStartedPromise = new Promise((r) => { oldStarted = r; });
      let cancelStarted;
      const cancelStartedPromise = new Promise((r) => { cancelStarted = r; });

      await store.startCodexRoutingChecks(
        { provider: "codex", model: "gpt-6.3-astra", effort: "low", fingerprint: true, parallel: 3, ids: [accNewDone.id, accOld.id, accNewCancel.id, accQueued.id] },
        {
          probeFn: async ({ connectionId, model, effort, signal, onProgress }) => {
            if (connectionId === accNewDone.id) {
              return {
                connectionId,
                provider: "codex",
                requestedModel: model,
                expectedModel: model,
                actualModel: model,
                effort,
                probeMode: "fingerprint",
                status: 200,
                verdict: "matched",
                requestId: "new-req-done",
                checkedAt: "2026-12-31T01:00:00.000Z",
              };
            }
            onProgress?.({ currentRound: 2, totalRounds: 3, completedRounds: 1, outputTail: "partial..." });
            if (connectionId === accOld.id) oldStarted();
            if (connectionId === accNewCancel.id) cancelStarted();
            return new Promise((resolve) => {
              const onAbort = () => resolve({
                connectionId,
                provider: "codex",
                requestedModel: model,
                expectedModel: model,
                effort,
                verdict: "error",
                reasons: ["cancelled"],
                error: "检测已取消。",
              });
              if (signal.aborted) return onAbort();
              signal.addEventListener("abort", onAbort, { once: true });
            });
          },
        }
      );

      await Promise.all([oldStartedPromise, cancelStartedPromise]);
      // Verify accNewDone persisted before stop
      await new Promise((r) => setTimeout(r, 20));
      const stopRes = store.stopCodexRoutingChecks();
      expect(stopRes.stopping).toBe(true);

      // Queued card drops immediately before the in-flight promise even resolves
      const stoppingSnap = await store.listCodexRoutingChecks();
      expect(stoppingSnap.accounts.find((a) => a.id === accQueued.id).results).toHaveLength(0);

      await globalThis.__ninerouterCodexRoutingChecks.batchPromise;

      const after = await store.listCodexRoutingChecks();
      expect(after.running).toBe(false);
      expect(after.stopping).toBe(false);
      expect(after.activeBatch).toBeNull();
      expect(after.lastBatch).toMatchObject({ total: 4, completed: 1, failed: 0, cancelled: 3, aborted: true });
      // No zombie active cards anywhere
      for (const acc of after.accounts) {
        expect(acc.results.every((r) => !["queued", "running"].includes(r.status))).toBe(true);
      }
      // accOld preserved its previous completed result
      expect(after.accounts.find((a) => a.id === accOld.id).result.requestId).toBe("old-req-preserved");
      expect(after.accounts.find((a) => a.id === accOld.id).result.verdict).toBe("matched");
      // accNewDone kept its newly completed result
      expect(after.accounts.find((a) => a.id === accNewDone.id).result.requestId).toBe("new-req-done");
      // accNewCancel and accQueued have no zombie/error cards
      expect(after.accounts.find((a) => a.id === accNewCancel.id).results).toHaveLength(0);
      expect(after.accounts.find((a) => a.id === accQueued.id).results).toHaveLength(0);
    } finally {
      process.env.DATA_DIR = prevDataDir;
      delete globalThis.__ninerouterCodexRoutingChecks;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("POST /api/codex-routing-check returns HTTP 202 immediately without blocking on completion", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-route-202-"));
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = tmpDir;
    delete globalThis.__ninerouterCodexRoutingChecks;

    try {
      vi.resetModules();
      const db = await import("@/lib/localDb");
      const conn = await db.createProviderConnection({
        provider: "codex",
        authType: "oauth",
        name: "Async-API",
        accessToken: "tok-api",
        expiresAt: new Date(Date.now() + 86400_000).toISOString(),
      });
      const route = await import("@/app/api/codex-routing-check/route.js");
      const store = await import("@/lib/codexRoutingCheck/store.js");
      const res = await route.POST(new Request("http://localhost/api/codex-routing-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "codex", model: "gpt-6.3-astra", effort: "low", ids: [conn.id] }),
      }));
      expect(res.status).toBe(202);
      const body = await res.json();
      expect(body.accepted).toBe(true);
      expect(body.count).toBe(1);
      store.stopCodexRoutingChecks();
      await globalThis.__ninerouterCodexRoutingChecks.batchPromise;
    } finally {
      process.env.DATA_DIR = prevDataDir;
      delete globalThis.__ninerouterCodexRoutingChecks;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("renders live running output, queued card, completed card, and live counters in CodexRoutingCheckPanel (zh-CN and en)", async () => {
    const req = createRequire(import.meta.url);
    const swc = req("next/dist/build/swc");
    await swc.loadBindings();
    const source = fs.readFileSync(
      new URL("../../src/app/(dashboard)/dashboard/diagnostics/CodexRoutingCheckPanel.js", import.meta.url),
      "utf8"
    );
    const { code } = await swc.transform(source, {
      filename: "CodexRoutingCheckPanel.js",
      jsc: { parser: { syntax: "ecmascript", jsx: true }, transform: { react: { runtime: "automatic" } } },
      module: { type: "commonjs" },
    });

    const mount = (data, locale = "zh-CN") => {
      const states = [];
      let cursor = 0;
      const mod = { exports: {} };
      const scopedRequire = (name) => {
        if (name === "react") {
          return {
            ...req("react"),
            useEffect: () => {},
            useCallback: (fn) => fn,
            useMemo: (fn) => fn(),
            useRef: (value) => ({ current: value }),
            useState: (initial) => {
              const index = cursor++;
              if (!Object.hasOwn(states, index)) {
                states[index] = index === 0 ? locale : index === 1 ? data : (typeof initial === "function" ? initial() : initial);
              }
              return [states[index], (value) => { states[index] = typeof value === "function" ? value(states[index]) : value; }];
            },
          };
        }
        if (name === "react/jsx-runtime") return req(name);
        if (name === "next/link") return "a";
        if (name === "@/shared/components/Button") return "button";
        if (name === "@/shared/components/Modal") return { ConfirmModal: "confirm-modal" };
        if (name === "@/shared/components/AccountQualityBadge") return "quality-badge";
        if (name === "@/shared/components/AccountPlanBadge") return "plan-badge";
        if (name === "@/shared/utils/codexRouting.js") return { ensureFingerprintProbabilities, resolveCodexOutputTokPerSec };
        if (name === "open-sse/providers/thinkingLevels.js") return { getThinkingLevels: () => ["low", "medium", "high"] };
        if (name === "@/i18n/preference") return { getPreferredLocale: () => locale };
        if (name === "@/i18n/runtime") return { onLocaleChange: () => () => {} };
        return name;
      };
      new Function("require", "module", "exports", code)(scopedRequire, mod, mod.exports);
      const walk = (node) => {
        if (Array.isArray(node)) return node.flatMap(walk);
        if (!node || typeof node !== "object") return [];
        if (typeof node.type === "function") return walk(node.type(node.props));
        return [node, ...walk(node.props?.children)];
      };
      const textOf = (node) => {
        if (typeof node === "string" || typeof node === "number") return String(node);
        if (Array.isArray(node)) return node.map(textOf).join("");
        if (!node || typeof node !== "object") return "";
        if (typeof node.type === "function") return textOf(node.type(node.props));
        return textOf(node.props?.children);
      };
      cursor = 0;
      const nodes = walk(mod.exports.default());
      return { nodes, textOf };
    };

    const liveData = {
      serverNow: Date.parse("2026-12-31T01:40:20.000Z"),
      running: true,
      stopping: false,
      activeBatch: { total: 4, completed: 1, failed: 0, cancelled: 0, running: 1, queued: 1, parallel: 2 },
      defaultProvider: "codex",
      providers: [{ id: "codex", name: "OpenAI Codex", defaultModel: "gpt-6.3-astra", models: [{ id: "gpt-6.3-astra", efforts: ["low"] }] }],
      accounts: [
        {
          id: "acc-q",
          name: "Queued Account",
          enabled: true,
          provider: "codex",
          providerName: "OpenAI Codex",
          results: [{
            id: "id-q",
            connectionId: "acc-q",
            provider: "codex",
            requestedModel: "gpt-6.3-astra",
            expectedModel: "gpt-6.3-astra",
            effort: "low",
            status: "queued",
            queueIndex: 2,
            currentRound: 0,
            totalRounds: 3,
            completedRounds: 0,
            queuedAt: "2026-12-31T01:40:00.000Z",
            inCurrentBatch: true,
          }],
        },
        {
          id: "acc-run",
          name: "Running Account",
          enabled: true,
          provider: "codex",
          providerName: "OpenAI Codex",
          results: [{
            id: "id-run",
            connectionId: "acc-run",
            provider: "codex",
            requestedModel: "gpt-6.3-astra",
            expectedModel: "gpt-6.3-astra",
            effort: "low",
            status: "running",
            phase: "streaming",
            currentRound: 2,
            totalRounds: 3,
            completedRounds: 1,
            startedAt: "2026-12-31T01:40:05.000Z",
            lastOutputAt: "2026-12-31T01:40:19.000Z",
            activity: "第 2/3 轮 · 正在接收流式输出…",
            outputTail: "--- 第 1/3 轮 ---\n12, 34, 56\n\n--- 第 2/3 轮 ---\n78, 90, 11",
            streamChars: 52,
            liveOutputTokens: 24,
            liveOutputTokensEstimated: true,
            liveTokensPerSec: 42.5,
            ttfbMs: 520,
            hasPreviousResult: true,
            inCurrentBatch: true,
          }],
        },
        {
          id: "acc-done",
          name: "Done Account",
          enabled: true,
          provider: "codex",
          providerName: "OpenAI Codex",
          results: [{
            id: "id-done",
            connectionId: "acc-done",
            provider: "codex",
            probeMode: "fingerprint",
            requestedModel: "gpt-6.3-astra",
            expectedModel: "gpt-6.3-astra",
            actualModel: "gpt-6.3-astra",
            effort: "low",
            status: 200,
            verdict: "matched",
            inCurrentBatch: true,
            checkedAt: "2026-12-31T01:40:12.000Z",
            fingerprint: {
              decision: "scored",
              prediction: "gpt-6.3-astra",
              probability: 0.992,
              usedOutputs: 3,
              expectedOutputs: 3,
              candidates: [{ model: "gpt-6.3-astra", displayName: "gpt-6.3-astra", probability: 0.992 }],
            },
          }],
        },
      ],
    };

    const zh = mount(liveData, "zh-CN");
    const zhCards = zh.nodes.filter((n) => n.props?.["data-routing-card"]);
    // Sorted: running -> just completed -> queued
    expect(zhCards.map((c) => c.props["data-routing-card"])).toEqual(["id-run", "id-done", "id-q"]);
    const runText = zh.textOf(zhCards[0]);
    expect(runText).toContain("第 2/3 轮");
    expect(runText).toContain("实时流式输出");
    expect(runText).toContain("78, 90, 11");
    expect(runText).toContain("≈ 42.5");
    expect(runText).toContain("≈ 24");
    expect(runText).toContain("停止将保留上次结果");
    expect(zh.textOf(zhCards[1])).toContain("99.20%");
    expect(zh.textOf(zhCards[2])).toContain("等待可用检测位置");
    const summaryZh = zh.textOf(zh.nodes.find((n) => n.type === "p" && n.props?.["aria-live"] === "polite"));
    expect(summaryZh).toContain("检测中 1");
    expect(summaryZh).toContain("排队中 1");

    const en = mount(liveData, "en");
    const enRunText = en.textOf(en.nodes.find((n) => n.props?.["data-routing-card"] === "id-run"));
    expect(enRunText).toContain("Round 2/3");
    expect(enRunText).toContain("Live stream");
    expect(enRunText).toContain("Stop");
  });
});
