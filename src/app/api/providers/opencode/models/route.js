import { resolveOpenCodeCatalog } from "@/lib/opencodeModels";
import { getHiddenModelIds } from "@/lib/modelTests";

export async function GET(request) {
  const params = new URL(request.url).searchParams;
  const catalog = await resolveOpenCodeCatalog({ forceRefresh: params.get("refresh") === "1" });
  const hiddenModelIds = params.get("visible") === "1" ? await getHiddenModelIds("opencode").catch(() => []) : [];
  const hidden = new Set(hiddenModelIds);
  return Response.json({ ...catalog, models: catalog.models.filter(model => !hidden.has(model.id)), hiddenModelIds },
    { headers: { "Cache-Control": "no-store" } });
}
