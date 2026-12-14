import { NextResponse } from "next/server";
import { createApiKey, getApiKeyByName, getApiKeys, getProviderConnections } from "@/lib/localDb";
import { getApiKeyPeriodUsage } from "@/lib/db/index.js";
import { getAccountPlan } from "@/lib/accountPlan";
import { getExclusiveApiKeyIds } from "@/shared/utils/accountApiKeyBindings.js";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { keyLimitStatus, validateKeyLimitInput } from "@/shared/utils/keyLimits.js";

export const dynamic = "force-dynamic";

// GET /api/keys - List API keys
export async function GET(request) {
  try {
    const keys = await getApiKeys();
    for (const key of keys) {
      const usage = key.limit ? await getApiKeyPeriodUsage(key.key, key.limit.reset) : null;
      key.limitStatus = keyLimitStatus(key, usage);
    }
    if (!request?.url || new URL(request.url).searchParams.get("includeBindings") !== "true") {
      return NextResponse.json({ keys });
    }

    const bindings = Object.create(null);
    for (const connection of await getProviderConnections()) {
      const ids = getExclusiveApiKeyIds(connection);
      if (!ids.length) continue;
      const plan = getAccountPlan(connection);
      const email = connection.email?.trim() || null;
      const name = connection.name?.trim() || email || connection.displayName?.trim() || "未命名账号";
      const account = {
        id: connection.id,
        provider: connection.provider,
        name,
        email: email && email !== name ? email : null,
        isActive: connection.isActive,
        plan: plan?.type && plan.type !== "unknown" ? plan.label : null,
      };
      for (const id of new Set(ids)) {
        (bindings[id] ??= []).push(account);
      }
    }
    return NextResponse.json({ keys, bindings }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.log("Error fetching keys:", error);
    return NextResponse.json({ error: "Failed to fetch keys" }, { status: 500 });
  }
}

// POST /api/keys - Create new API key
export async function POST(request) {
  try {
    const body = await request.json();
    const name = typeof body.name === "string" ? body.name.trim().replace(/\s+/g, " ") : "";

    if (!name) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    if (name.length > 64) {
      return NextResponse.json({ error: "Name must be 64 characters or fewer" }, { status: 400 });
    }

    const existing = await getApiKeyByName(name);
    if (existing) {
      return NextResponse.json({ error: "Name already has an API key" }, { status: 409 });
    }
    const limits = validateKeyLimitInput(body);
    if (!limits.ok) return NextResponse.json({ error: limits.error }, { status: 400 });

    // Always get machineId from server
    const rawLimit = body.maxConcurrentRequests;
    const maxConcurrentRequests = rawLimit === undefined ? 0 : Number(rawLimit);
    if (!Number.isInteger(maxConcurrentRequests) || maxConcurrentRequests < 0 || maxConcurrentRequests > 1000) {
      return NextResponse.json({ error: "maxConcurrentRequests must be an integer between 0 and 1000" }, { status: 400 });
    }
    const machineId = await getConsistentMachineId();
    const apiKey = await createApiKey(name, machineId, { ...limits.value, maxConcurrentRequests });

    return NextResponse.json({
      key: apiKey.key,
      name: apiKey.name,
      id: apiKey.id,
      machineId: apiKey.machineId,
      created: true,
      maxConcurrentRequests: apiKey.maxConcurrentRequests,
    }, { status: 201 });
  } catch (error) {
    console.log("Error creating key:", error);
    if (error?.message === "api key name already exists") {
      return NextResponse.json({ error: "Name already has an API key" }, { status: 409 });
    }
    return NextResponse.json({ error: "Failed to create key" }, { status: 500 });
  }
}
