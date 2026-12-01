import { NextResponse } from "next/server";
import { getModelAliases, setModelAlias, getCustomModels, getProviderConnections } from "@/models";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { AI_MODELS } from "@/shared/constants/config";
import { getModelsByProviderId } from "@/shared/constants/models";
import { getProviderAlias, ALIAS_TO_ID } from "@/shared/constants/providers";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { resolveCodebuddyModels } from "@/lib/codebuddyModels";
import { resolveKimiModels } from "@/lib/kimiModels";
import { resolveKiloCatalog } from "@/lib/kiloModels";
import { resolveOpenAIModels } from "@/lib/openaiModels";
import { resolveCodexCatalog } from "@/lib/codexModels";
import { resolveGeminiChatCatalog, withGeminiMediaModels } from "@/lib/geminiModels";
import { resolveOpenCodeCatalog, withOpenCodeChatModels } from "@/lib/opencodeModels";
import { getHiddenModelIds } from "@/lib/modelTests";

// GET /api/models - Get models with aliases
export async function GET() {
  try {
    const modelAliases = await getModelAliases();
    const disabled = await getDisabledModels();

    const codexAlias = getProviderAlias("codex");
    const codexConnections = (await getProviderConnections({ provider: "codex", isActive: true }))
      .filter(connection => connection.provider === "codex" && connection.isActive !== false);
    const codex = await resolveCodexCatalog(codexConnections, { respectEnabledModels: true });
    const gemini = await resolveGeminiChatCatalog(await getProviderConnections({ provider: "gemini", isActive: true }), { visibleOnly: true });
    const [openCode, hiddenOpenCodeIds] = await Promise.all([
      resolveOpenCodeCatalog(),
      getHiddenModelIds("opencode").catch(() => []),
    ]);
    const openCodeAlias = getProviderAlias("opencode");
    const openCodeAliases = [openCodeAlias, "opencode"];
    const hiddenOpenCode = new Set([...hiddenOpenCodeIds, ...(disabled[openCodeAlias] || []), ...(disabled.opencode || [])]);
    let catalog = [
      ...AI_MODELS.filter(model => !["codex", codexAlias, "gemini", ...openCodeAliases].includes(model.provider)),
      ...withGeminiMediaModels(gemini.models, gemini.freeOnly).map(model => ({ provider: "gemini", model: model.id, name: model.name, capabilities: model.capabilities })),
      ...codex.models.map(model => ({ provider: codexAlias, model: model.id, name: model.name, capabilities: model.capabilities })),
      ...withOpenCodeChatModels(getModelsByProviderId("opencode"), openCode.models)
        .filter(model => !hiddenOpenCode.has(model.id))
        .map(model => ({ provider: openCodeAlias, model: model.id, name: model.name, capabilities: model.capabilities })),
    ];
    for (const [providerId, resolveModels] of Object.entries({
      "codebuddy-cn": ([connection]) => resolveCodebuddyModels(connection),
      kimi: ([connection]) => resolveKimiModels(connection),
      openai: ([connection]) => resolveOpenAIModels(connection),
      kilocode: connections => resolveKiloCatalog(connections, { respectEnabledModels: true }),
    })) {
      const connections = (await getProviderConnections({ provider: providerId, isActive: true }))
        .filter(connection => connection.provider === providerId && connection.isActive !== false);
      if (!connections.length) continue;
      const live = await resolveModels(connections);
      if (live.models.length || providerId === "kilocode") {
        const providerAlias = getProviderAlias(providerId);
        catalog = [
          ...catalog.filter((model) => model.provider !== providerId && model.provider !== providerAlias),
          ...live.models.map((model) => ({
            provider: providerAlias,
            model: model.id,
            name: model.name,
            capabilities: model.capabilities,
          })),
        ];
      }
    }

    const models = catalog
      .filter((m) => {
        const alias = getProviderAlias(m.provider) || m.provider;
        const list = disabled[alias] || disabled[m.provider] || [];
        return !list.includes(m.model);
      })
      .map((m) => {
        const fullModel = `${m.provider}/${m.model}`;
        const providerAlias = getProviderAlias(m.provider) || m.provider;
        const routedModel = `${providerAlias}/${m.model}`;
        const c = { ...getCapabilitiesForModel(m.provider, m.model), ...m.capabilities };
        const thinkingLevels = getThinkingLevels(ALIAS_TO_ID[m.provider] || m.provider, m.model);
        return {
          ...m,
          fullModel,
          routedModel,
          alias: modelAliases[fullModel] || m.model,
          // Same per-model set /v1/models already publishes, so CLI-tool cards can
          // seed thinking levels instead of guessing them (Pi, opencode).
          ...(Array.isArray(thinkingLevels) && thinkingLevels.length > 0 ? { thinking_levels: thinkingLevels } : {}),
          caps: {
            vision: c.vision,
            search: c.search,
            reasoning: c.reasoning,
            contextWindow: c.contextWindow,
            maxOutput: c.maxOutput,
          },
        };
      });

    // Custom models ride along; their stored caps override the name heuristic.
    // A custom row whose provider alias routes to an already-listed model is a
    // pure shadow: the real entry wins (and is listed first), but this row would
    // land later with the same routedModel key and the client's last-write-wins
    // map then serves its thinner caps (a pre-registry "add custom model" row
    // stores {vision, reasoning} only — no contextWindow). Drop the shadow and
    // resolve the survivors' provider id, not the UI alias: the capability
    // tables are keyed by provider id, and an alias like `ocg` misses the
    // provider-scoped entries and falls back to the generic patterns.
    const seenFull = new Set(models.map((m) => m.fullModel));
    const seenRouted = new Set(models.map((m) => m.routedModel));
    const customModels = (await getCustomModels()).filter((m) => {
      if (!m?.id || (m.kind || m.type || "llm") !== "llm") return false;
      if (["codex", codexAlias].includes(m.providerAlias)) return false;
      if (gemini.freeOnly && m.providerAlias === "gemini") return false;
      if (openCodeAliases.includes(m.providerAlias) && hiddenOpenCode.has(m.id)) return false;
      if (seenRouted.has(`${m.providerAlias}/${m.id}`)) return false;
      return !seenFull.has(`${m.providerAlias}/${m.id}`);
    });
    for (const m of customModels) {
      const fullModel = `${m.providerAlias}/${m.id}`;
      const providerId = ALIAS_TO_ID[m.providerAlias] || m.providerAlias;
      const c = getCapabilitiesForModel(providerId, m.id);
      const thinkingLevels = getThinkingLevels(providerId, m.id);
      models.push({
        provider: m.providerAlias,
        model: m.id,
        name: m.name || m.id,
        fullModel,
        routedModel: fullModel,
        alias: modelAliases[fullModel] || m.id,
        ...(Array.isArray(thinkingLevels) && thinkingLevels.length > 0 ? { thinking_levels: thinkingLevels } : {}),
        caps: {
          vision: c.vision,
          search: c.search,
          reasoning: c.reasoning,
          contextWindow: c.contextWindow,
          maxOutput: c.maxOutput,
          ...(m.caps || {}),
        },
      });
    }

    return NextResponse.json({ models });
  } catch (error) {
    console.log("Error fetching models:", error);
    return NextResponse.json({ error: "Failed to fetch models" }, { status: 500 });
  }
}

// PUT /api/models - Update model alias
export async function PUT(request) {
  try {
    const body = await request.json();
    const { model, alias } = body;

    if (!model || !alias) {
      return NextResponse.json({ error: "Model and alias required" }, { status: 400 });
    }

    const modelAliases = await getModelAliases();

    // Check if alias already exists for different model
    const existingModel = Object.entries(modelAliases).find(
      ([key, val]) => val === alias && key !== model
    );

    if (existingModel) {
      return NextResponse.json({ error: "Alias already in use" }, { status: 400 });
    }

    // Update alias
    await setModelAlias(model, alias);

    return NextResponse.json({ success: true, model, alias });
  } catch (error) {
    console.log("Error updating alias:", error);
    return NextResponse.json({ error: "Failed to update alias" }, { status: 500 });
  }
}
