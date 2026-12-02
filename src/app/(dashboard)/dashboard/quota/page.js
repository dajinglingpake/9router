"use client";

import { Suspense, useState } from "react";
import { CardSkeleton } from "@/shared/components/Loading";
import ProviderLimits from "../usage/components/ProviderLimits";
import CodexQuotaSummary from "./local/CodexQuotaSummary";

export default function QuotaPage() {
  const [estimateSnapshot, setEstimateSnapshot] = useState(null);
  return (
    <Suspense fallback={<CardSkeleton />}>
      <CodexQuotaSummary estimateSnapshot={estimateSnapshot} setEstimateSnapshot={setEstimateSnapshot} />
      <ProviderLimits codexEstimateSnapshot={estimateSnapshot} />
    </Suspense>
  );
}
