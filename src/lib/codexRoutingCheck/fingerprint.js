import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import { DATA_DIR } from "@/lib/dataDir";
import { ensureFingerprintProbabilities } from "@/shared/utils/codexRouting.js";

const require = createRequire(import.meta.url);
const state = globalThis.__ninerouterLmfpdState ||= {
  detector: null,
  bankInfo: null,
  loading: null,
};

function resolveDataPackageDir() {
  const cwdCandidate = path.join(process.cwd(), "node_modules", "lmfpd-data");
  if (fs.existsSync(path.join(cwdCandidate, "bundle.json"))) {
    return cwdCandidate;
  }
  const appCandidate = path.join("/app", "node_modules", "lmfpd-data");
  if (fs.existsSync(path.join(appCandidate, "bundle.json"))) {
    return appCandidate;
  }
  return path.dirname(require.resolve("lmfpd-data/package.json"));
}

export function getFingerprintBankInfo() {
  if (state.bankInfo) return state.bankInfo;
  try {
    const dir = resolveDataPackageDir();
    const bundle = JSON.parse(fs.readFileSync(path.join(dir, "bundle.json"), "utf8"));
    state.bankInfo = {
      available: true,
      builtAt: bundle.built_at || null,
      modelCount: Array.isArray(bundle.models) ? bundle.models.length : 0,
      schema: bundle.schema || null,
    };
  } catch (error) {
    state.bankInfo = {
      available: false,
      builtAt: null,
      modelCount: 0,
      error: error.message,
    };
  }
  return state.bankInfo;
}

function ensureOfflineCacheFile() {
  const pkgDir = resolveDataPackageDir();
  const bundlePath = path.join(pkgDir, "bundle.json");
  const bundleBytes = fs.readFileSync(bundlePath);
  const bundle = JSON.parse(bundleBytes.toString("utf8"));
  const fileMeta = bundle?.files?.["shared_detector.bin"];
  if (!fileMeta || !Array.isArray(fileMeta.parts) || !fileMeta.parts.length) {
    throw new Error("Invalid lmfpd-data bundle metadata.");
  }

  const versionTag = String(fileMeta.sha256 || bundle.built_at || "v1").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16);
  const cacheDir = path.join(DATA_DIR, "lmfpd");
  const cachePath = path.join(cacheDir, `data-${versionTag}.bin`);

  if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 1024) {
    return { cachePath, bundle };
  }

  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const compressedParts = fileMeta.parts.map((part) => fs.readFileSync(path.join(pkgDir, "chunks", part)));
  const detectorBytes = zlib.zstdDecompressSync(Buffer.concat(compressedParts));
  const lengthHeader = Buffer.alloc(4);
  lengthHeader.writeUInt32LE(bundleBytes.length, 0);

  const tmpPath = `${cachePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, Buffer.concat([lengthHeader, bundleBytes, detectorBytes]), { mode: 0o600 });
  fs.renameSync(tmpPath, cachePath);
  return { cachePath, bundle };
}

export async function getLmfpdDetector() {
  if (state.detector) return state.detector;
  if (state.loading) return state.loading;

  state.loading = (async () => {
    const { loadDetector } = await import("lmfpd-sdk");
    const { cachePath, bundle } = ensureOfflineCacheFile();
    // Pass a huge TTL + local cache written from bundled lmfpd-data so zero network calls ever run.
    const detector = await loadDetector({
      source: [],
      cache: cachePath,
      ttl: 100 * 365 * 86400,
    });
    state.detector = detector;
    state.bankInfo = {
      available: true,
      builtAt: detector.builtAt || bundle.built_at || null,
      modelCount: Array.isArray(bundle.models) ? bundle.models.length : 0,
      schema: bundle.schema || null,
    };
    return detector;
  })().finally(() => {
    state.loading = null;
  });

  return state.loading;
}

export async function generateFingerprintChallenges(count = 3) {
  const { generateChallenges } = await import("lmfpd-sdk");
  return generateChallenges(count);
}

export function normalizeFingerprintAnalysis(analysis, { expectedOutputs = 3, builtAt = null } = {}) {
  if (!analysis || typeof analysis !== "object") return null;
  const candidates = Array.isArray(analysis.results)
    ? analysis.results.map((item) => ({
        model: item.model,
        displayName: item.display_name || item.model,
        family: item.family || null,
        familyName: item.family_name || null,
        score: typeof item.score === "number" && Number.isFinite(item.score) ? Number(item.score.toFixed(4)) : null,
        probability: typeof item.probability === "number" && Number.isFinite(item.probability) ? Number(item.probability.toFixed(6)) : null,
      }))
    : [];
  const calibrationTau = typeof analysis.calibration?.tau === "number" && Number.isFinite(analysis.calibration.tau)
    ? analysis.calibration.tau
    : null;

  return ensureFingerprintProbabilities({
    decision: analysis.decision || "unscorable",
    prediction: analysis.prediction || null,
    predictionName: analysis.prediction_name || analysis.prediction || null,
    familyPrediction: analysis.family_prediction || null,
    familyPredictionName: analysis.family_prediction_name || null,
    rankingScore: typeof analysis.ranking_score === "number" && Number.isFinite(analysis.ranking_score) ? Number(analysis.ranking_score.toFixed(4)) : null,
    probability: typeof analysis.probability === "number" && Number.isFinite(analysis.probability) ? Number(analysis.probability.toFixed(6)) : null,
    probabilityStatus: analysis.probability_status || "unavailable",
    ...(calibrationTau !== null ? { calibrationTau } : {}),
    usedOutputs: typeof analysis.used_outputs === "number" ? analysis.used_outputs : 0,
    expectedOutputs,
    builtAt,
    candidates,
  });
}

export async function scoreFingerprintOutputs(outputs, { expectedOutputs = 3 } = {}) {
  const valid = (Array.isArray(outputs) ? outputs : []).filter(
    (item) => item && typeof item.text === "string" && item.text.trim() && Number.isFinite(item.expected_count)
  );
  if (!valid.length) return null;
  const detector = await getLmfpdDetector();
  const analysis = detector.analyze(valid);
  return normalizeFingerprintAnalysis(analysis, { expectedOutputs, builtAt: detector.builtAt });
}
