import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import {
  buildCodexRoutingMeta,
  computeCodexOutputTokPerSecFromSamples,
  describeTurnState,
  evaluateCodexRoutingCheck,
  extractCodexRoutingHeaders,
  hasSafetyBufferingSignal,
  isCodexModelMismatch,
  normalizeCodexModelId,
  parseCodexSseRoutingSnapshot,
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
      if (name === "@/shared/utils/codexRouting.js") return { resolveCodexOutputTokPerSec };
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
    const fpCard = initialNodes.find((n) => n.props?.["data-routing-card"] === "acc-fp");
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
    const legacyCard = initialNodes.find((n) => n.props?.["data-routing-card"] === "acc-legacy");
    expect(ui.textOf(legacyCard)).toContain("80.0");
    expect(ui.textOf(legacyCard)).toContain("回算");

    // Protocol card shows HTTP 200 for effective samples and — for tok/s
    const protoCard = initialNodes.find((n) => n.props?.["data-routing-card"] === "acc-proto");
    const protoText = ui.textOf(protoCard);
    expect(protoText).toContain("HTTP 200");
    expect(protoText).toContain("协议");

    // Toggle technical details on fingerprint card
    const toggleBtn = initialNodes.find((n) => n.type === "button" && n.props?.["aria-expanded"] === false);
    expect(toggleBtn).toBeTruthy();
    toggleBtn.props.onClick();

    const expandedNodes = ui.renderNodes();
    const techDrawer = expandedNodes.find((n) => n.props?.["data-routing-tech-details"]);
    expect(techDrawer).toBeTruthy();
    const techText = ui.textOf(techDrawer);
    expect(techText).toContain("openai-model");
    expect(techText).toContain("SSE model");
    expect(techText).toContain("x-codex-turn-state");
    expect(techText).toContain("req-fp-99");
    expect(techText).toContain("abc123-KIX");
    expect(techText).toContain("prolite / premium");
    expect(techText).toContain("auto");
    expect(techText).toContain("原始响应头（2）");

    // Single-card delete calls DELETE /api/codex-routing-check with { id }
    const deleteBtn = expandedNodes.find((n) => n.type === "button" && n.props?.["aria-label"] === "删除结果 Pro Verified");
    expect(deleteBtn).toBeTruthy();
    await deleteBtn.props.onClick();
    const deleteCall = ui.fetchMock.mock.calls.find(([, opts]) => opts?.method === "DELETE");
    expect(deleteCall).toBeTruthy();
    expect(deleteCall[0]).toBe("/api/codex-routing-check");
    expect(JSON.parse(deleteCall[1].body)).toEqual({ id: "acc-fp" });

    // Check English labels render correctly
    const enUi = mountPanel(data, "en");
    const enText = enUi.textOf(enUi.renderNodes().find((n) => n.props?.["data-routing-card"] === "acc-fp"));
    expect(enText).toContain("Output tok/s");
    expect(enText).toContain("Output tokens");
    expect(enText).toContain("Total time");
    expect(enText).toContain("Samples");
    expect(enText).toContain("Checked");
    expect(enText).toContain("Technical Details");
    expect(enText).toContain("Delete");
  });
});
