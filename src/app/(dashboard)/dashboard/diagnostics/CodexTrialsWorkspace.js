"use client";

import { useEffect, useState } from "react";
import SegmentedControl from "@/shared/components/SegmentedControl";
import CodexTrialsPanel from "./CodexTrialsPanel";
import CodexRoutingCheckPanel from "./CodexRoutingCheckPanel";
import { getPreferredLocale } from "@/i18n/preference";
import { onLocaleChange } from "@/i18n/runtime";
import AppealBatchPanel from "./AppealBatchPanel";

export default function CodexTrialsWorkspace({ initialMode = "pelican" }) {
  const [mode, setMode] = useState(initialMode === "routing" ? "routing" : "pelican");
  const [locale, setLocale] = useState("zh-CN");

  useEffect(() => {
    setLocale(getPreferredLocale());
    return onLocaleChange(() => setLocale(getPreferredLocale()));
  }, []);

  const changeMode = (next) => {
    setMode(next);
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      url.searchParams.set("tab", "trials");
      if (next === "routing") url.searchParams.set("mode", "routing");
      else url.searchParams.delete("mode");
      window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}`);
    }
  };

  const isEn = locale === "en";
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div data-i18n-skip className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl
          value={mode}
          onChange={changeMode}
          options={[
            { value: "routing", label: isEn ? "Routing Check" : "路由检测", icon: "query_stats" },
            { value: "pelican", label: isEn ? "Pelican Test" : "鹈鹕测试", icon: "code" },
          ]}
        />
      </div>
      <AppealBatchPanel locale={locale} />
      {mode === "routing" ? <CodexRoutingCheckPanel /> : <CodexTrialsPanel />}
    </div>
  );
}
