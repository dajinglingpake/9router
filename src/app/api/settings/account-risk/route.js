import { getSettings, updateSettings } from "@/lib/db/repos/settingsRepo.js";
import { normalizeRiskConfig } from "@/shared/utils/accountRiskConfig.js";
import { configureAccountRisk, releaseRiskGuard, getRiskGuards } from "@/sse/local/accountRisk.js";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

export async function GET() {
  const settings = await getSettings();
  return Response.json({
    config: normalizeRiskConfig(settings.accountRisk),
    notificationsEnabled: !!(settings.wecomAlerts?.enabled && settings.wecomAlerts.webhookUrl),
  }, { headers });
}

export async function PATCH(request) {
  const settings = await getSettings();
  let config;
  try {
    config = normalizeRiskConfig(await request.json(), normalizeRiskConfig(settings.accountRisk));
  } catch {
    return Response.json({ error: "Invalid risk settings" }, { status: 400, headers });
  }
  await updateSettings({ accountRisk: config });
  configureAccountRisk(config);
  return Response.json({ config }, { headers });
}

export async function DELETE(request) {
  const id = new URL(request.url).searchParams.get("id");
  if (!id) return Response.json({ error: "Missing guard ID" }, { status: 400, headers });
  releaseRiskGuard(id);
  return Response.json({ riskGuards: getRiskGuards() }, { headers });
}
