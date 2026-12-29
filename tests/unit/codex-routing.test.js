import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import {
  buildCodexRoutingMeta,
  describeTurnState,
  evaluateCodexRoutingCheck,
  extractCodexRoutingHeaders,
  hasSafetyBufferingSignal,
  isCodexModelMismatch,
  normalizeCodexModelId,
  parseCodexSseRoutingSnapshot,
  resolveActualCodexModel,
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
    expect(res.usage).toEqual({ input_tokens: 210, output_tokens: 1032, reasoning_tokens: 104 });
    expect(res.turnState.length).toBe(780);
    expect(JSON.stringify(res)).not.toContain(FAKE_TURN_STATE);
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
