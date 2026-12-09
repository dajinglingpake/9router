"use client";

import { useState } from "react";

export default function CodexSubscriptionSyncButton({ connection, onSynced, disabled }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  if (connection.provider !== "codex" || !["oauth", "access_token"].includes(connection.authType) || connection.testStatus === "logged_out") return null;

  const sync = async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/providers/${encodeURIComponent(connection.id)}/subscription`, { method: "POST" });
      const data = await response.json();
      if (!response.ok) {
        setError(data.error || "订阅同步失败，请稍后重试。");
        return;
      }
      onSynced(connection.id, { accountExpiry: data.accountExpiry, accountPlan: data.accountPlan });
    } catch {
      setError("订阅同步失败，请稍后重试。");
    } finally {
      setLoading(false);
    }
  };

  return <>
    <button type="button" onClick={sync} disabled={disabled || loading}
      className="inline-flex min-h-7 items-center gap-1 rounded px-1.5 text-text-muted hover:bg-surface-2 hover:text-primary disabled:opacity-50">
      <span aria-hidden="true" className={`material-symbols-outlined text-sm ${loading ? "animate-spin" : ""}`}>sync</span>
      {loading ? "同步中…" : "同步订阅"}
    </button>
    {error && <p role="alert" className="basis-full break-words text-red-500">{error}</p>}
  </>;
}
