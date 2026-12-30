"use client";

import { useState } from "react";
import Link from "next/link";
import { Button, Card } from "@/shared/components";
import { RISK_TITLES } from "@/shared/utils/accountRiskConfig.js";

const scopeNames = { account: "Account protection", apiKey: "API Key protection", session: "Session protection" };

export default function RiskGuards({ guards, driftOwnerCount = 0, onRelease }) {
  const [releasing, setReleasing] = useState(null);
  const [error, setError] = useState(false);
  async function release(id) {
    setReleasing(id); setError(false);
    try {
      const response = await fetch(`/api/settings/account-risk?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!response.ok) throw new Error();
      onRelease((await response.json()).riskGuards);
    } catch { setError(true); }
    finally { setReleasing(null); }
  }

  return <Card id="risk-guards" aria-labelledby="risk-guards-title" className="scroll-mt-24 p-4 sm:p-5">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 id="risk-guards-title" className="text-sm font-semibold">Active account protections</h2>
      <Link className="text-sm font-medium text-primary hover:underline" href="/dashboard/profile#account-risk">Configure risk rules</Link>
    </div>
    {!guards ? <p className="mt-2 text-sm text-text-muted">Loading protections…</p>
      : !guards.length && <p className="mt-2 text-sm text-text-muted">No active slowdowns or blocks.</p>}
    {driftOwnerCount > 0 && <p className="mt-2 text-xs text-text-muted">
      <span>Tracked session bindings</span>{" "}
      <span data-i18n-skip>{driftOwnerCount}</span>{" · "}
      <span>retained up to 7 days idle</span>
    </p>}
    {guards?.map(guard => <div key={guard.id} className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle pt-3">
      <div className="min-w-0 space-y-1 break-words">
        <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
          <span className={`rounded-full px-2 py-1 text-xs ${guard.action === "block" || guard.action === "reopen" ? "bg-red-500/10 text-red-600" : "bg-amber-500/10 text-amber-700 dark:text-amber-400"}`}>
            {guard.action === "reopen" ? "Require new chat" : guard.action === "block" ? "Temporary block" : "Temporary slowdown"}
          </span>
          <span>{RISK_TITLES[guard.rule]}</span>
          <span className="text-xs text-text-muted">{scopeNames[guard.scope]}</span>
        </div>
        <p className="text-sm">
          <span data-i18n-skip>{[guard.account, guard.provider, guard.keyName && `@${guard.keyName}`].filter(Boolean).join(" · ")}</span>
          {guard.ip && <> · <span>Trigger IP</span> <span data-i18n-skip>{guard.ip}</span></>}
          {guard.session && <> · <span>Session digest</span> <span data-i18n-skip>{guard.session}</span></>}
        </p>
        <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-text-muted">
          {guard.intervalMs && <span><span>Minimum interval</span> {guard.intervalMs} <span>ms</span></span>}
          {guard.expiresAt == null
            ? <span>Stays active until released or expired (7 days idle)</span>
            : <span><span>Automatic release</span> <time dateTime={new Date(guard.expiresAt).toISOString()}>{new Date(guard.expiresAt).toLocaleString()}</time></span>}
        </p>
      </div>
      <Button variant="outline" size="sm" disabled={!!releasing} loading={releasing === guard.id} onClick={() => release(guard.id)}>Release now</Button>
    </div>)}
    {error && <p role="alert" className="mt-2 text-sm text-red-600">Could not release protection. Try again.</p>}
  </Card>;
}
