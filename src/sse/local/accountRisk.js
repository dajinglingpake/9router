import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { normalizeRiskConfig, RISK_RULES, isProtectRiskMode, isAlertRiskMode } from "@/shared/utils/accountRiskConfig.js";
import { getDataDir } from "@/lib/dataDir.js";
import { getRiskClientIp } from "../utils/clientIp.js";
import { ALERT_DEFAULTS } from "@/lib/alerts/config.js";
import { queueAlert } from "@/lib/alerts/wecom.js";

const labels = {
  frequency: "高频请求", upstream: "上游连续限流", multiIp: "多 IP 并行访问", drift: "Codex 会话跨账号",
};
const scopes = { account: "账号", apiKey: "API Key", session: "会话" };
const HOUR = 3600000;
// Isolate each rule so a session burst cannot displace account or Key protections.
const MAX_GUARDS_PER_RULE = 256;
// Persist only SHA-256 session digests and Codex connectionIds for strict reopen mode.
const DRIFT_OWNER_FILENAME = "drift-session-owners.json";
export const DRIFT_OWNER_MAX_ENTRIES = 4096;
export const DRIFT_OWNER_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DRIFT_OWNER_TOUCH_INTERVAL_MS = 5 * 60 * 1000;
export const DRIFT_OWNER_RETRY_BACKOFF_MS = 60 * 1000;
const DIGEST_RE = /^[a-f0-9]{64}$/i;
// Like the account queue, live windows are process-local. Never store raw keys,
// session IDs, request bodies or credentials. Keep a hard bound on idle subjects.
const state = globalThis.__ninerouterAccountRisk ||= {
  rules: new Map(), seen: new WeakMap(), sweepAt: 0,
  driftOwners: new Map(), driftOwnersLoaded: false, driftOwnersFile: null,
  driftOwnersDirty: false, driftOwnersSavedAt: 0, driftOwnersRetryAt: 0,
  driftOwnersVersion: 0, driftOwnersWritePromise: null, driftOwnersWritePending: false,
};

function getDriftOwnerFile() {
  return path.join(getDataDir(), DRIFT_OWNER_FILENAME);
}

function normalizeSessionDigest(session) {
  if (!session || typeof session !== "string") return null;
  if (DIGEST_RE.test(session)) return session.toLowerCase();
  return createHash("sha256").update(session).digest("hex");
}

function markDriftOwnersDirty() {
  state.driftOwnersDirty = true;
  state.driftOwnersVersion = (state.driftOwnersVersion || 0) + 1;
}

function deleteDriftOwnerAndGuard(digest, guards = state.rules.get("drift")?.guards) {
  state.driftOwners.delete(digest);
  if (!guards) return;
  const guardKey = `session:${digest}`;
  const guard = guards.get(guardKey);
  if (guard && guard.info.action === "reopen") {
    clearGuard(guards, guardKey, guard);
  }
}

function pruneDriftOwners(now, guards = state.rules.get("drift")?.guards) {
  let removed = 0;
  for (const [digest, entry] of state.driftOwners) {
    if (now - entry.u > DRIFT_OWNER_TTL_MS) {
      deleteDriftOwnerAndGuard(digest, guards);
      removed++;
    }
  }
  while (state.driftOwners.size > DRIFT_OWNER_MAX_ENTRIES) {
    deleteDriftOwnerAndGuard(state.driftOwners.keys().next().value, guards);
    removed++;
  }
  return removed;
}

function ensureDriftOwnersLoaded(now = Date.now()) {
  try {
    const file = getDriftOwnerFile();
    if (state.driftOwnersLoaded && state.driftOwnersFile === file) return;
    state.driftOwners = new Map();
    state.driftOwnersFile = file;
    state.driftOwnersLoaded = true;
    state.driftOwnersDirty = false;
    state.driftOwnersSavedAt = now;
    state.driftOwnersRetryAt = 0;
    state.driftOwnersVersion = 0;
    state.driftOwnersWritePending = false;
    if (!fs.existsSync(file)) return;
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || raw.version !== 1
      || !raw.entries || typeof raw.entries !== "object" || Array.isArray(raw.entries)) {
      return;
    }
    const items = [];
    for (const [digest, item] of Object.entries(raw.entries)) {
      if (!DIGEST_RE.test(digest) || !item || typeof item !== "object") continue;
      const c = typeof item.c === "string" ? item.c.trim() : "";
      const u = Number(item.u);
      const b = Number(item.b);
      if (!c || !Number.isFinite(u) || now - u > DRIFT_OWNER_TTL_MS) continue;
      items.push([digest.toLowerCase(), { c, b: Number.isFinite(b) ? b : u, u, savedU: u }]);
    }
    items.sort((a, b) => a[1].u - b[1].u);
    const keep = items.length > DRIFT_OWNER_MAX_ENTRIES ? items.slice(-DRIFT_OWNER_MAX_ENTRIES) : items;
    for (const [digest, entry] of keep) state.driftOwners.set(digest, entry);
  } catch { /* Fail open on unreadable or corrupt drift owner store. */ }
}

export function flushDriftOwners(now = Date.now(), { force = false } = {}) {
  if (state.driftOwnersWritePromise) {
    if (force || state.driftOwnersDirty) state.driftOwnersWritePending = true;
    return state.driftOwnersWritePromise;
  }
  if (!state.driftOwnersLoaded) return Promise.resolve(false);
  if (now < (state.driftOwnersRetryAt || 0)) return Promise.resolve(false);
  if (!force && !state.driftOwnersDirty) return Promise.resolve(false);
  const targetFile = state.driftOwnersFile || (() => {
    try { return getDriftOwnerFile(); } catch { return null; }
  })();
  if (!targetFile) return Promise.resolve(false);
  const run = async () => {
    let ok = false;
    do {
      state.driftOwnersWritePending = false;
      const writeNow = Date.now();
      if (writeNow < (state.driftOwnersRetryAt || 0)) break;
      const versionAtStart = state.driftOwnersVersion || 0;
      const removed = pruneDriftOwners(writeNow);
      if (removed) markDriftOwnersDirty();
      const snapshot = [];
      const entries = {};
      for (const [digest, entry] of state.driftOwners) {
        const u = entry.u;
        entries[digest] = { c: entry.c, b: entry.b, u };
        snapshot.push([entry, u]);
      }
      let tmp = null;
      try {
        await fs.promises.mkdir(path.dirname(targetFile), { recursive: true });
        tmp = `${targetFile}.${process.pid}.${randomUUID()}.tmp`;
        await fs.promises.writeFile(tmp, JSON.stringify({ version: 1, entries }), { encoding: "utf8", mode: 0o600 });
        await fs.promises.rename(tmp, targetFile);
        tmp = null;
        for (const [entry, u] of snapshot) {
          if ((entry.savedU || 0) < u) entry.savedU = u;
        }
        state.driftOwnersSavedAt = writeNow;
        state.driftOwnersRetryAt = 0;
        if ((state.driftOwnersVersion || 0) === versionAtStart && !removed) {
          state.driftOwnersDirty = false;
        } else if (removed && (state.driftOwnersVersion || 0) === versionAtStart + 1) {
          state.driftOwnersDirty = false;
        }
        ok = true;
      } catch {
        if (tmp) {
          try { await fs.promises.unlink(tmp); } catch { /* ignore cleanup error */ }
        }
        state.driftOwnersDirty = true;
        state.driftOwnersRetryAt = Date.now() + DRIFT_OWNER_RETRY_BACKOFF_MS;
        ok = false;
        break;
      }
    } while (state.driftOwnersWritePending || state.driftOwnersDirty);
    return ok;
  };
  const promise = run().finally(() => {
    if (state.driftOwnersWritePromise === promise) state.driftOwnersWritePromise = null;
  });
  state.driftOwnersWritePromise = promise;
  return promise;
}

function clearGuard(guards, key, guard) {
  guards.delete(key);
  guard.stop.abort();
}

export function configureAccountRisk(input) {
  try {
    if (!input && !state.rules.size) return false;
    const config = normalizeRiskConfig(input);
    return applyConfig(config);
  } catch { return false; }
}

function applyConfig(config) {
  for (const rule of RISK_RULES) {
    const policy = config[rule];
    const signature = JSON.stringify(policy);
    const previous = state.rules.get(rule);
    if (previous?.signature === signature) continue;
    if (previous) {
      for (const guard of previous.guards.values()) guard.stop.abort();
    }
    state.rules.set(rule, { policy, signature, windows: new Map(), guards: new Map() });
  }
  if (isProtectRiskMode(config.drift.mode) && config.drift.action === "reopen") {
    ensureDriftOwnersLoaded(Date.now());
  }
  return RISK_RULES.some(rule => config[rule].mode !== "off");
}

// Guards of a rule have the same duration and never renew, so the earliest
// deadline is first. Permanent reopen guards carry expiresAt: null.
// Configuration changes discard that rule's old guards.
function expireGuards(guards, now) {
  for (const [key, guard] of guards) {
    if (guard.info.expiresAt === null) continue;
    if (guard.info.expiresAt > now) break;
    clearGuard(guards, key, guard);
  }
}

export function getRiskGuards() {
  const now = Date.now();
  if (state.driftOwnersLoaded) {
    const removed = pruneDriftOwners(now, state.rules.get("drift")?.guards);
    if (removed) {
      markDriftOwnersDirty();
      void flushDriftOwners(now, { force: true });
    }
  }
  const result = [];
  for (const { guards } of state.rules.values()) {
    expireGuards(guards, now);
    for (const guard of guards.values()) result.push(guard.info);
  }
  return result;
}

export function isDriftReopenActive() {
  const drift = state.rules.get("drift");
  return !!(drift && isProtectRiskMode(drift.policy.mode) && drift.policy.action === "reopen");
}

export function getDriftOwner(sessionKey) {
  try {
    if (!sessionKey || !isDriftReopenActive()) return null;
    const digest = normalizeSessionDigest(sessionKey);
    if (!digest) return null;
    const now = Date.now();
    ensureDriftOwnersLoaded(now);
    const owner = state.driftOwners.get(digest);
    if (!owner) return null;
    if (now - owner.u > DRIFT_OWNER_TTL_MS) {
      deleteDriftOwnerAndGuard(digest, state.rules.get("drift")?.guards);
      markDriftOwnersDirty();
      void flushDriftOwners(now, { force: true });
      return null;
    }
    return owner.c;
  } catch { return null; }
}

export function getDriftOwnerCount() {
  if (!isDriftReopenActive()) return 0;
  const now = Date.now();
  ensureDriftOwnersLoaded(now);
  const removed = pruneDriftOwners(now, state.rules.get("drift")?.guards);
  if (removed) {
    markDriftOwnersDirty();
    void flushDriftOwners(now, { force: true });
  }
  return state.driftOwners.size;
}

export function releaseRiskGuard(id) {
  for (const { guards } of state.rules.values()) {
    for (const [key, guard] of guards) {
      if (guard.info.id === id) {
        if (guard.digest && state.driftOwners.has(guard.digest)) {
          state.driftOwners.delete(guard.digest);
          markDriftOwnersDirty();
          void flushDriftOwners(Date.now(), { force: true });
        }
        return clearGuard(guards, key, guard);
      }
    }
  }
}

function sweep(now) {
  if (state.sweepAt > now) return;
  state.sweepAt = now + 60000;
  for (const { windows, guards } of state.rules.values()) {
    expireGuards(guards, now);
    for (const [key, entry] of windows) if (entry.until <= now) windows.delete(key);
  }
  if (state.driftOwnersLoaded && (state.driftOwners.size || state.driftOwnersDirty)) {
    const removed = pruneDriftOwners(now, state.rules.get("drift")?.guards);
    if (removed) {
      markDriftOwnersDirty();
      void flushDriftOwners(now, { force: true });
    } else if (state.driftOwnersDirty) {
      void flushDriftOwners(now);
    }
  }
}

function liveGuard(rule, key, now) {
  const { guards } = state.rules.get(rule);
  const guard = guards.get(key);
  if (!guard || guard.info.expiresAt === null || guard.info.expiresAt > now) return guard;
  clearGuard(guards, key, guard);
}

function windowFor(rule, key, now) {
  const { windows, policy } = state.rules.get(rule);
  let entry = windows.get(key);
  if (!entry || entry.until <= now) entry = { times: [], low: [], sources: new Map() };
  windows.delete(key);
  if (windows.size >= 10000) windows.delete(windows.keys().next().value);
  entry.until = now + (rule === "frequency" ? HOUR : policy.windowSeconds * 1000);
  windows.set(key, entry);
  return entry;
}

// Retaining the latest threshold samples is sufficient for an exact rolling test.
function count(times, now, windowMs, threshold) {
  let expired = 0;
  while (expired < times.length && times[expired] <= now - windowMs) expired++;
  if (expired || times.length === threshold) times.splice(0, expired || 1);
  times.push(now);
  return times.length >= threshold;
}

function trigger(ctx, rule, key, scope, entry, detail, now, allowed = null) {
  const { policy, windows, guards } = state.rules.get(rule);
  const protect = isProtectRiskMode(policy.mode);
  const notify = isAlertRiskMode(policy.mode) && ctx.notify && !(entry.silencedUntil > now);
  if (policy.mode === "alert" && !notify) return;
  const action = rule === "multiIp" ? "block" : policy.action || "cooldown";
  const { account, keyName, ip, session, provider } = ctx;
  const sessionLabel = scope === "session" ? session.slice(0, 12) : null;
  if (guards.size >= MAX_GUARDS_PER_RULE) expireGuards(guards, now);
  const atCapacity = guards.size >= MAX_GUARDS_PER_RULE;
  if (protect && !atCapacity) {
    const info = {
      id: randomUUID(), rule, scope, action, account, keyName, ip, provider, session: sessionLabel,
      intervalMs: action === "cooldown" ? policy.intervalMs : null,
      startedAt: now, expiresAt: now + policy.durationMinutes * 60000,
    };
    // Stop collecting while protected. Expiry and manual release both start
    // a fresh window and cannot be undone by a burst of rejected retries.
    windows.delete(key);
    guards.set(key, {
      info, allowed, stop: new AbortController(), nextAt: now + (info.intervalMs || 0),
    });
  }
  if (!notify) return;
  const outcome = atCapacity ? "仅告警（该规则的保护数量已达上限，本次放行）"
    : policy.mode === "alert" ? "仅告警"
    : action === "block" ? `已限时拦截冲突请求 ${policy.durationMinutes} 分钟`
      : `已限时降温 ${policy.durationMinutes} 分钟，请求间隔至少 ${policy.intervalMs} 毫秒`;
  const content = [
    `9router 告警｜${labels[rule]}`,
    `API Key：${keyName ? "@" + keyName : "未使用"}`,
    `账号：${account}（${provider}）`,
    `监测对象：${scopes[scope]}${sessionLabel ? " " + sessionLabel : ""} · 来源 IP：${ip || "未知"}`,
    `处理：${outcome}`,
    detail,
  ].join("\n");
  // Keep the guard session-specific, but never persist a cooldown per session.
  const subject = rule === "drift" ? (ctx.keyId ? "apiKey:" + ctx.keyId : "anonymous") : key;
  void notifyRisk({ key: `risk:${rule}:${subject}`, type: "risk", riskRule: rule, content }, entry, ctx.cooldownMs);
}

async function notifyRisk(alert, entry, cooldownMs) {
  try {
    // The sender owns in-flight deduplication and the short failure backoff.
    if (await queueAlert(alert)) entry.silencedUntil = Date.now() + cooldownMs;
  } catch { /* Notification failures must not affect inference. */ }
}

function subjects(ctx, scope) {
  const result = [];
  if (scope !== "apiKey" && ctx.accountId) result.push(["account", ctx.accountId]);
  if (scope !== "account" && ctx.keyId) result.push(["apiKey", ctx.keyId]);
  return result;
}

function checkDistinct(ctx, rule, scope, id, source, name, now) {
  const key = `${scope}:${id}`;
  const { policy } = state.rules.get(rule);
  if (!source || policy.mode === "off") return;
  let guard = liveGuard(rule, key, now);
  if (!guard) {
    const entry = windowFor(rule, key, now);
    const sources = entry.sources;
    for (const [value, item] of sources) {
      if (item.time <= now - policy.windowSeconds * 1000) sources.delete(value);
    }
    sources.delete(source);
    sources.set(source, { time: now, name });
    if (sources.size >= policy.threshold) {
      const allowed = new Set(sources.keys());
      allowed.delete(source);
      const names = [...sources.values()].slice(-6).map(item => item.name);
      const unit = rule === "multiIp" ? "个不同 IP" : "个 Codex 账号";
      trigger(ctx, rule, key, scope, entry,
        `${policy.windowSeconds} 秒内达到 ${sources.size} ${unit}：${names.join("、")}`, now, allowed);
      sources.delete(sources.keys().next().value);
      guard = liveGuard(rule, key, now);
    }
  }
  if (guard?.info.action === "block" && !guard.allowed.has(source)) return guard.info;
}

function wouldReachDistinct(rule, key, source, now) {
  const { policy, windows } = state.rules.get(rule);
  const entry = windows.get(key);
  if (!entry || entry.until <= now) return policy.threshold <= 1;
  const cutoff = now - policy.windowSeconds * 1000;
  let distinct = entry.sources.has(source) && entry.sources.get(source).time > cutoff ? 0 : 1;
  for (const item of entry.sources.values()) {
    if (item.time > cutoff) distinct++;
  }
  return distinct >= policy.threshold;
}

export function commitDriftOwner(ctx) {
  try {
    if (!ctx?.accountId || !ctx?.session || !isDriftReopenActive()) return false;
    const digest = normalizeSessionDigest(ctx.session);
    if (!digest) return false;
    const drift = state.rules.get("drift");
    const now = Date.now();
    ensureDriftOwnersLoaded(now);
    let owner = state.driftOwners.get(digest);
    if (owner && now - owner.u > DRIFT_OWNER_TTL_MS) {
      deleteDriftOwnerAndGuard(digest, drift.guards);
      markDriftOwnersDirty();
      owner = null;
    }
    if (!owner) {
      pruneDriftOwners(now, drift.guards);
      while (state.driftOwners.size >= DRIFT_OWNER_MAX_ENTRIES) {
        deleteDriftOwnerAndGuard(state.driftOwners.keys().next().value, drift.guards);
      }
      state.driftOwners.set(digest, { c: ctx.accountId, b: now, u: now, savedU: 0 });
      markDriftOwnersDirty();
      void flushDriftOwners(now, { force: true });
      return true;
    }
    if (owner.c === ctx.accountId) {
      owner.u = now;
      state.driftOwners.delete(digest);
      state.driftOwners.set(digest, owner);
      if (state.driftOwnersDirty || now - (owner.savedU || 0) >= DRIFT_OWNER_TOUCH_INTERVAL_MS) {
        markDriftOwnersDirty();
        void flushDriftOwners(now);
      }
      return true;
    }
    return false;
  } catch { return false; }
}

function checkDriftReopen(ctx, now) {
  const { policy, windows, guards } = state.rules.get("drift");
  if (!ctx.accountId || !ctx.session) return null;
  const digest = normalizeSessionDigest(ctx.session);
  if (!digest) return null;
  ensureDriftOwnersLoaded(now);
  const key = `session:${digest}`;
  let owner = state.driftOwners.get(digest);
  if (owner && now - owner.u > DRIFT_OWNER_TTL_MS) {
    deleteDriftOwnerAndGuard(digest, guards);
    markDriftOwnersDirty();
    void flushDriftOwners(now, { force: true });
    owner = null;
  }
  // Keep new/expired sessions read-only until upstream confirms success so
  // first-turn retries across accounts never self-block with HTTP 400.
  if (!owner) return null;
  if (owner.c === ctx.accountId) {
    owner.u = now;
    state.driftOwners.delete(digest);
    state.driftOwners.set(digest, owner);
    if (state.driftOwnersDirty || now - (owner.savedU || 0) >= DRIFT_OWNER_TOUCH_INTERVAL_MS) {
      markDriftOwnersDirty();
      void flushDriftOwners(now);
    }
    return null;
  }
  const existing = guards.get(key);
  if (existing && existing.info.action === "reopen" && !existing.allowed?.has(ctx.accountId)) {
    return existing.info;
  }
  const entry = windowFor("drift", key, now);
  const sessionLabel = digest.slice(0, 12);
  const allowed = new Set([owner.c]);
  const info = {
    id: randomUUID(), rule: "drift", scope: "session", action: "reopen",
    account: ctx.account, keyName: ctx.keyName, ip: ctx.ip, provider: ctx.provider, session: sessionLabel,
    intervalMs: null, startedAt: now, expiresAt: null,
  };
  if (guards.size < MAX_GUARDS_PER_RULE) {
    windows.delete(key);
    guards.set(key, { info, allowed, digest, stop: new AbortController(), nextAt: now });
  }
  const notify = isAlertRiskMode(policy.mode) && ctx.notify && !(entry.silencedUntil > now);
  if (notify) {
    const content = [
      `9router 告警｜${labels.drift}`,
      `API Key：${ctx.keyName ? "@" + ctx.keyName : "未使用"}`,
      `账号：${ctx.account}（${ctx.provider}）`,
      `监测对象：${scopes.session} ${sessionLabel} · 来源 IP：${ctx.ip || "未知"}`,
      "处理：已拒绝旧会话跨账号续聊（强制重开新对话）",
      `该会话首次绑定账号已变更（原账号 ${owner.c.slice(0, 8)} → 现账号 ${ctx.account}），已拦截本次请求`,
    ].join("\n");
    const subject = ctx.keyId ? "apiKey:" + ctx.keyId : "anonymous";
    void notifyRisk({ key: `risk:drift:${subject}`, type: "risk", riskRule: "drift", content }, entry, ctx.cooldownMs);
  }
  return info;
}

function inspect(ctx, request, now) {
  const { policy: multiIp } = state.rules.get("multiIp");
  if (ctx.ip && multiIp.mode !== "off") {
    const targets = subjects(ctx, multiIp.scope);
    // Check apiKey before account so a multi-device Key cannot poison a shared account.
    if (multiIp.scope === "both") targets.reverse();
    if (isProtectRiskMode(multiIp.mode)) {
      let blocked;
      for (const [scope, id] of targets) {
        const guard = liveGuard("multiIp", `${scope}:${id}`, now);
        if (guard?.info.action === "block" && !guard.allowed.has(ctx.ip)
          && (!blocked || guard.info.expiresAt > blocked.expiresAt)) {
          blocked = guard.info;
        }
      }
      if (blocked) return blocked;
      const pending = targets.filter(([scope, id]) => !liveGuard("multiIp", `${scope}:${id}`, now));
      const triggered = pending.find(([scope, id]) => wouldReachDistinct("multiIp", `${scope}:${id}`, ctx.ip, now));
      if (triggered) {
        const [scope, id] = triggered;
        const guard = checkDistinct(ctx, "multiIp", scope, id, ctx.ip, ctx.ip, now);
        if (guard) return guard;
        // At MAX_GUARDS_PER_RULE capacity this rule fails open; continue checking other rules.
      } else {
        for (const [scope, id] of pending) {
          checkDistinct(ctx, "multiIp", scope, id, ctx.ip, ctx.ip, now);
        }
      }
    } else {
      for (const [scope, id] of targets) {
        checkDistinct(ctx, "multiIp", scope, id, ctx.ip, ctx.ip, now);
      }
    }
  }
  if (ctx.session) {
    const drift = state.rules.get("drift");
    const blocked = isProtectRiskMode(drift.policy.mode) && drift.policy.action === "reopen"
      ? checkDriftReopen(ctx, now)
      : checkDistinct(ctx, "drift", "session", ctx.session, ctx.accountId, ctx.account, now);
    if (blocked) return blocked;
  }
  const { policy } = state.rules.get("frequency");
  if (policy.mode === "off") return;
  // Combo fallback visits multiple accounts, but counts only once per Key.
  const seen = state.seen.get(request) || new Set();
  if (request) state.seen.set(request, seen);
  for (const [scope, id] of subjects(ctx, policy.scope)) {
    const key = `${scope}:${id}`;
    if (seen.has(key) || liveGuard("frequency", key, now)) continue;
    seen.add(key);
    const entry = windowFor("frequency", key, now);
    if (ctx.level !== "low" || now - entry.low.at(-1) > policy.maxGapSeconds * 1000) entry.low.length = 0;
    const burst = ctx.level === "low" && count(entry.low, now, policy.windowSeconds * 1000, policy.lowRequests);
    const hourly = count(entry.times, now, HOUR, policy.hourlyRequests);
    if (burst || hourly) trigger(ctx, "frequency", key, scope, entry, burst
      ? `${policy.windowSeconds} 秒内连续 ${entry.low.length} 次 low 请求，间隔不超过 ${policy.maxGapSeconds} 秒`
      : `最近 1 小时达到 ${entry.times.length} 次请求`, now);
  }
}

export function recordRiskResponse(ctx, result) {
  try {
    if (!ctx?.accountId || result.status === 499) return;
    const { policy, windows } = state.rules.get("upstream");
    const now = Date.now();
    const key = "account:" + ctx.accountId;
    if (policy.mode === "off" || liveGuard("upstream", key, now)) return;
    if (result.status !== 429 && !/\broute_rate_limit_exceeded\b/i.test(result.error || "")) {
      windows.delete(key);
      return;
    }
    const entry = windowFor("upstream", key, now);
    if (count(entry.times, now, policy.windowSeconds * 1000, policy.threshold)) {
      trigger(ctx, "upstream", key, "account", entry, `${policy.windowSeconds} 秒内连续 ${entry.times.length} 次上游限流（429）`, now);
    }
  } catch { /* Telemetry must never change the upstream response. */ }
}

export function inspectAccountRisk(settings, input) {
  try {
    const { request, credentials, caller, sessionKey, provider } = input;
    const now = Date.now();
    sweep(now);
    const accountId = credentials.connectionId === "noauth" ? null : credentials.connectionId;
    const ip = getRiskClientIp(request, caller.clientIp);
    const ctx = {
      accountId, account: String(credentials.connectionName || accountId || provider).slice(0, 100),
      provider: String(credentials.providerSpecificData?.nodeName || provider).slice(0, 80),
      keyId: caller.apiKeyRecordId, keyName: caller.apiKeyRecordId ? caller.apiKeyName?.slice(0, 64) : null,
      ip: isIP(ip) ? ip : null,
      level: caller.thinkingLevel === "auto" && provider === "codex" && caller.routingModel?.endsWith("-low")
        ? "low" : caller.thinkingLevel,
      session: provider === "codex" && accountId ? sessionKey : null,
      notify: settings.wecomAlerts?.enabled && !!settings.wecomAlerts.webhookUrl,
      cooldownMs: (settings.wecomAlerts?.cooldownMinutes ?? ALERT_DEFAULTS.cooldownMinutes) * 60000,
    };
    const blocked = inspect(ctx, request, now);
    const upstream = state.rules.get("upstream");
    if (blocked || upstream.policy.mode === "off") return { ctx, blocked };
    // Record 429s on arrival, including retries hidden by the executor.
    // Other statuses wait for a possible error inside the initial 200 SSE.
    let previous;
    return {
      ctx,
      onUpstreamStatus(status, streamError = false) {
        if (upstream !== state.rules.get("upstream")) return;
        if (previous && previous !== 429 && !streamError) recordRiskResponse(ctx, { status: previous });
        if (status === 429) recordRiskResponse(ctx, { status });
        previous = status;
      },
      onResult(result) {
        if (previous !== 429 && upstream === state.rules.get("upstream")) recordRiskResponse(ctx, result);
      },
    };
  } catch { /* Fail open on invalid configuration or input. */ }
}

// Compose concurrent protections by waiting for the latest deadline, then
// reserving all matching subjects together. A release wakes sleepers immediately.
export async function waitForRiskInterval(ctx, signal, deadline, phase = "all") {
  try {
    if (!ctx) return;
    const keys = [];
    if (phase !== "postSlot") {
      if (ctx.keyId) keys.push(["frequency", "apiKey:" + ctx.keyId]);
      if (ctx.session) keys.push(["drift", "session:" + ctx.session]);
    }
    if (phase !== "preSlot" && ctx.accountId) {
      const account = "account:" + ctx.accountId;
      keys.push(["frequency", account], ["upstream", account]);
    }
    if (!keys.length) return false;
    let waited = false;
    while (!signal?.aborted && Date.now() < deadline) {
      const now = Date.now();
      const guards = keys.map(([rule, key]) => liveGuard(rule, key, now)).filter(g => g?.info.action === "cooldown");
      const until = Math.max(now, ...guards.map(g => Math.min(g.nextAt, g.info.expiresAt)));
      if (now >= until) {
        for (const guard of guards) guard.nextAt = now + guard.info.intervalMs;
        return waited;
      }
      waited = true;
      const wake = AbortSignal.any([signal, ...guards.map(g => g.stop.signal)].filter(Boolean));
      await new Promise(resolve => {
        function done() {
          clearTimeout(timer);
          wake.removeEventListener("abort", done);
          resolve();
        }
        const timer = setTimeout(done, Math.min(deadline, until) - now);
        wake.addEventListener("abort", done, { once: true });
      });
    }
    return waited;
  } catch { /* An internal pacing error must not break inference. */ }
}
