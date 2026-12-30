// No migration or account changes. An absent policy never enables monitoring.
export const RISK_DEFAULTS = {
  frequency: {
    mode: "off", scope: "account", hourlyRequests: 1200, lowRequests: 30,
    windowSeconds: 60, maxGapSeconds: 3, durationMinutes: 10, intervalMs: 3000,
  },
  upstream: { mode: "off", threshold: 5, windowSeconds: 300, durationMinutes: 10, intervalMs: 5000 },
  multiIp: { mode: "off", scope: "account", threshold: 3, windowSeconds: 60, durationMinutes: 10 },
  drift: { mode: "off", threshold: 2, windowSeconds: 300, durationMinutes: 10, action: "block", intervalMs: 3000 },
};

export const RISK_RULES = Object.keys(RISK_DEFAULTS);

export function riskBounds(rule, field) {
  switch (field) {
    case "hourlyRequests": return [2, 100000];
    case "lowRequests": return [2, 10000];
    case "windowSeconds": return [1, 3600];
    case "maxGapSeconds": return [1, 60];
    case "durationMinutes": return [1, 1440];
    case "intervalMs": return [100, 60000];
    case "threshold": return rule === "upstream" ? [1, 1000] : [2, 100];
  }
}

const choices = {
  mode: ["off", "alert", "protect", "protectOnly"],
  scope: ["account", "apiKey", "both"],
  action: ["block", "cooldown", "reopen"],
};

export const isProtectRiskMode = mode => mode === "protect" || mode === "protectOnly";
export const isAlertRiskMode = mode => mode === "alert" || mode === "protect";

export function normalizeRiskConfig(input = {}, previous = RISK_DEFAULTS) {
  const isRecord = value => value && typeof value === "object" && !Array.isArray(value);
  if (!isRecord(input) || Object.keys(input).some(rule => !RISK_RULES.includes(rule))) throw new Error("Invalid rule");
  const config = {};
  for (const rule of RISK_RULES) {
    const defaults = RISK_DEFAULTS[rule];
    const patch = Object.hasOwn(input, rule) ? input[rule] : {};
    if (!isRecord(patch) || Object.keys(patch).some(key => !Object.hasOwn(defaults, key))) throw new Error("Invalid setting");
    config[rule] = {};
    for (const key of Object.keys(defaults)) {
      const value = Object.hasOwn(patch, key) ? patch[key] : previous[rule][key];
      if (choices[key]) {
        if (!choices[key].includes(value)) throw new Error("Invalid option");
      } else {
        const [min, max] = riskBounds(rule, key);
        if (!Number.isInteger(value) || value < min || value > max) throw new Error("Invalid threshold");
      }
      config[rule][key] = value;
    }
  }
  return config;
}

export const RISK_TITLES = {
  frequency: "Frequent requests",
  upstream: "Consecutive upstream rate limits",
  multiIp: "Access from multiple IPs",
  drift: "Multiple Codex accounts in one session",
};
