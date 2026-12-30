"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Card, Input, Button, Select } from "@/shared/components";
import { RISK_RULES, RISK_TITLES, riskBounds } from "@/shared/utils/accountRiskConfig.js";

const endpoint = "/api/settings/account-risk";
const descriptions = {
  frequency: "Triggers when either the hourly request count or the low-effort burst count reaches its threshold.",
  upstream: "Counts consecutive upstream 429s and route limits per account. A success resets the count.",
  multiIp: "Blocking starts with the IP that reaches the threshold. Earlier IPs can still send requests.",
  drift: "Counts accounts per session or cache key. Alerts for the same API Key share one cooldown.",
};
const fields = {
  hourlyRequests: "Requests in the last hour", lowRequests: "Consecutive low-effort requests",
  windowSeconds: "Rolling window (seconds)", maxGapSeconds: "Max. gap between requests (s)",
  durationMinutes: "Protection duration (minutes)", intervalMs: "Minimum request interval (ms)",
};
const thresholds = { upstream: "Consecutive rate limits", multiIp: "Distinct IPs", drift: "Distinct accounts" };
const scopes = [
  { value: "account", label: "Per account" }, { value: "apiKey", label: "Per API Key" },
  { value: "both", label: "Account and API Key separately" },
];
const actions = [
  { value: "block", label: "Block new accounts for this session" },
  { value: "cooldown", label: "Slow down this session" },
  { value: "reopen", label: "Force old sessions to start a new chat" },
];

function RiskRule({ rule, value, change }) {
  const protect = value.mode === "protect" || value.mode === "protectOnly";
  const action = rule === "multiIp" ? "block" : value.action || "cooldown";
  const strictReopen = rule === "drift" && protect && action === "reopen";
  const protectLabel = rule === "drift"
    ? (action === "reopen" ? "Alert and require new chat" : "Alert and protect")
    : action === "block" ? "Alert and block" : "Alert and slow down";
  const options = [
    { value: "off", label: "Off" },
    { value: "alert", label: "Alert only" },
    { value: "protectOnly", label: "Protect only (no alert)" },
    { value: "protect", label: protectLabel },
  ];
  const number = key => {
    const [min, max] = riskBounds(rule, key);
    return <Input key={key} label={key === "threshold" ? thresholds[rule] : fields[key]} type="number"
      min={min} max={max} step={1} required value={value[key]} placeholder={`${min}–${max}`}
      onChange={event => change(key, event.target.value === "" ? "" : Number(event.target.value))} />;
  };

  return <section aria-labelledby={`risk-${rule}`} className="space-y-3 border-t border-border-subtle py-4">
    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <h3 id={`risk-${rule}`} className="text-sm font-semibold">{RISK_TITLES[rule]}</h3>
        <p className="mt-1 text-xs leading-relaxed text-text-muted">{descriptions[rule]}</p>
      </div>
      <Select aria-labelledby={`risk-${rule}`} options={options} value={value.mode}
        className="shrink-0 sm:w-56" onChange={event => change("mode", event.target.value)} />
    </div>
    {value.mode !== "off" && <div className="grid grid-cols-1 items-end gap-3 rounded-xl bg-surface-2 p-3 sm:grid-cols-2">
      {value.scope && <Select className="sm:col-span-2" label="Monitor by" options={scopes} value={value.scope}
        onChange={event => change("scope", event.target.value)} />}
      {!strictReopen && (rule === "frequency" ? ["hourlyRequests", "lowRequests", "windowSeconds", "maxGapSeconds"].map(number)
        : ["threshold", "windowSeconds"].map(number))}
      {protect && rule === "drift" && <Select className="sm:col-span-2" label="Protection" options={actions} value={value.action}
        onChange={event => change("action", event.target.value)} />}
      {strictReopen && <p className="sm:col-span-2 text-xs leading-relaxed text-text-muted">Each Codex session stays bound to its first account for 7 days (persisted across restarts). Switching accounts blocks old sessions with HTTP 400 and asks the user to start a new chat; new chats work on the new account immediately.</p>}
      {protect && !strictReopen && number("durationMinutes")}
      {protect && action === "cooldown" && number("intervalMs")}
    </div>}
  </section>;
}

export default function AccountRiskSettings({ wecomEnabled }) {
  const [loaded, setLoaded] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    fetch(endpoint, { cache: "no-store", signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (!controller.signal.aborted) setLoaded(data);
    }).catch(() => { if (!controller.signal.aborted) setError("Could not load risk rules."); });
    return () => controller.abort();
  }, [attempt]);

  function change(rule, key, value) {
    setError(""); setSaved(false);
    setLoaded(previous => ({ ...previous, config: {
      ...previous.config, [rule]: { ...previous.config[rule], [key]: value },
    } }));
  }

  async function save(event) {
    event.preventDefault();
    setBusy(true); setError(""); setSaved(false);
    try {
      const response = await fetch(endpoint, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(loaded.config),
      });
      if (!response.ok) throw new Error();
      const { config } = await response.json();
      setLoaded({ ...loaded, config });
      setSaved(true);
    } catch { setError("Could not save risk rules. Check the values and try again."); }
    finally { setBusy(false); }
  }

  return <Card id="account-risk" aria-labelledby="account-risk-title" className="scroll-mt-24">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 id="account-risk-title" className="text-lg font-semibold">Account risk monitoring</h2>
      <Link className="text-sm font-medium text-primary hover:underline" href="/dashboard/system#risk-guards">View active protections</Link>
    </div>
    <p className="mt-2 text-sm leading-relaxed text-text-muted">Protections can be viewed and lifted early on the system status page. Temporary rules use a rolling window and release automatically.</p>
    {!loaded && !error && <p role="status" className="mt-3 text-sm">Loading risk rules…</p>}
    {loaded && <form onSubmit={save}>
      <p className="mb-4 mt-2 text-xs leading-relaxed text-text-muted">{(wecomEnabled ?? loaded.notificationsEnabled)
        ? "Alerts use the WeCom bot and repeat interval above. Each message identifies the caller by @API Key name."
        : "WeCom alerts are off. Enable them above to receive messages. Protections work independently."}</p>
      <fieldset disabled={busy} className="min-w-0">
        {RISK_RULES.map(rule => <RiskRule key={rule} rule={rule} value={loaded.config[rule]}
          change={(key, value) => change(rule, key, value)} />)}
      </fieldset>
      <div className="flex flex-wrap items-center gap-3 pt-1">
        <Button type="submit" loading={busy}>Save risk rules</Button>
        {saved && <span role="status" className="text-sm">Risk rules saved.</span>}
      </div>
    </form>}
    {error && <div className="mt-3 flex items-center gap-3">
      <p role="alert" className="text-sm text-red-600">{error}</p>
      {!loaded && <Button variant="secondary" onClick={() => { setError(""); setAttempt(n => n + 1); }}>Retry</Button>}
    </div>}
  </Card>;
}
