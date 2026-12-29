import { NextResponse } from "next/server";
import { getProviderConnectionById } from "@/models";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider } from "@/shared/constants/providers";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { resolveCodexModels } from "@/lib/codexModels";
import { resolveKimiModels } from "@/lib/kimiModels";
import { resolveOpenAIModels } from "@/lib/openaiModels";
import { resolveKiloCatalog } from "@/lib/kiloModels";
import { resolveNvidiaModels } from "@/lib/nvidiaModels";
import { resolveGeminiModels } from "@/lib/geminiModels";
import { resolveCodebuddyModels } from "@/lib/codebuddyModels";
import { supportsLiveCatalog } from "@/shared/utils/selectableModels";
import { withModelCapabilities, discoverConnectionModels } from "@/lib/modelCatalog/discovery";
import { getProviderCatalog } from "@/lib/modelCatalog/sync";

const getStaticProviderModels = (providerId) =>
  getModelsByProviderId(providerId).map((model) => ({
    ...model,
    id: model.id,
    name: model.name || model.id,
  }));

// Preserve local account-aware catalog resolvers while delegating the rest to
// the shared discovery/sync pipeline.
const LOCAL_PROVIDER_RESOLVERS = {
  kilocode: (connection) => resolveKiloCatalog([connection], { respectEnabledModels: true }),
  "codebuddy-cn": async (connection) => {
    const result = await resolveCodebuddyModels(connection, { forceRefresh: true });
    return result.models.length ? result : { ...result, models: getStaticProviderModels("codebuddy-cn") };
  },
  kimi: async (connection) => {
    const result = await resolveKimiModels(connection, { forceRefresh: true });
    return result.models.length ? result : { ...result, models: getStaticProviderModels("kimi") };
  },
  gemini: (connection, forceRefresh) => resolveGeminiModels(connection, { forceRefresh }),
  codex: (connection, forceRefresh) => (forceRefresh ? resolveCodexModels(connection, { forceRefresh: true }) : resolveCodexModels(connection)),
  openai: async (connection) => {
    const result = await resolveOpenAIModels(connection, { forceRefresh: true });
    return result.models.length ? result : { ...result, models: getStaticProviderModels("openai") };
  },
  nvidia: (connection, forceRefresh) => resolveNvidiaModels(connection, { forceRefresh }),
};

/**
 * GET /api/providers/[id]/models - Get models list from provider
 */
async function listModels(request, { params }, forceRefresh) {
  try {
    const { id } = await params;
    const connection = await getProviderConnectionById(id);

    if (!connection) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    const queryRefresh = request?.url && new URL(request.url).searchParams.get("refresh") === "1";
    const shouldRefresh = Boolean(forceRefresh || queryRefresh);

    if (connection.isActive === false || (forceRefresh && !supportsLiveCatalog(connection))) {
      return NextResponse.json({ error: "No active catalog for this account" }, { status: 400 });
    }

    if (isOpenAICompatibleProvider(connection.provider)) {
      const baseUrl = connection.providerSpecificData?.baseUrl;
      if (!baseUrl) {
        return NextResponse.json({ error: "No base URL configured for OpenAI compatible provider" }, { status: 400 });
      }
      const url = `${baseUrl.replace(/\/$/, "")}/models`;
      const response = await fetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${connection.apiKey}`,
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.log(`Error fetching models from ${connection.provider}:`, errorText);
        return NextResponse.json(
          { error: `Failed to fetch models: ${response.status}` },
          { status: response.status }
        );
      }

      const data = await response.json();
      const models = data.data || data.models || [];

      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models: withModelCapabilities(connection.provider, models)
      });
    }

    if (isAnthropicCompatibleProvider(connection.provider)) {
      let baseUrl = connection.providerSpecificData?.baseUrl;
      if (!baseUrl) {
        return NextResponse.json({ error: "No base URL configured for Anthropic compatible provider" }, { status: 400 });
      }

      baseUrl = baseUrl.replace(/\/$/, "");
      if (baseUrl.endsWith("/messages")) {
        baseUrl = baseUrl.slice(0, -9);
      }

      const url = `${baseUrl}/models`;
      const response = await fetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": connection.apiKey,
          "anthropic-version": "2023-06-01",
          "Authorization": `Bearer ${connection.apiKey}`
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.log(`Error fetching models from ${connection.provider}:`, errorText);
        return NextResponse.json(
          { error: `Failed to fetch models: ${response.status}` },
          { status: response.status }
        );
      }

      const data = await response.json();
      const models = data.data || data.models || [];

      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models: withModelCapabilities(connection.provider, models)
      });
    }

    const { provider } = connection;
    const localResolver = LOCAL_PROVIDER_RESOLVERS[provider];
    if (localResolver) {
      const result = await localResolver(connection, shouldRefresh);
      if (result.error) return NextResponse.json({ error: result.error }, { status: result.status || 502 });
      return NextResponse.json({
        provider,
        connectionId: id,
        models: withModelCapabilities(provider, result.models),
        ...(result.warning ? { warning: result.warning } : {}),
      });
    }

    const result = supportsLiveCatalog(connection)
      ? await getProviderCatalog(provider, shouldRefresh)
      : await discoverConnectionModels(connection);
    if (result.error) return NextResponse.json({ error: result.error }, { status: result.status || 502 });
    const prefix = ["nous", "qoder", "qoder-cn"].includes(provider);
    return NextResponse.json({
      provider,
      connectionId: id,
      models: prefix ? result.models.map((model) => ({ ...model, id: `${provider}/${model.id}` })) : result.models,
      syncedAt: result.syncedAt,
      unsaved: result.unsaved,
      warning: result.warning,
    });
  } catch (error) {
    console.warn("Failed to fetch provider models", error.name);
    return NextResponse.json({ error: "Failed to fetch provider models" }, { status: 500 });
  }
}

export function GET(request, context) {
  return listModels(request, context, false);
}

export function POST(request, context) {
  return listModels(request, context, true);
}
