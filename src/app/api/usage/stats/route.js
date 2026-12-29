import { getUsageStats } from "@/lib/usageDb";
import { parseUsageQuery } from "../usageQuery";

export const dynamic = "force-dynamic";

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const { period, keyId, error } = parseUsageQuery(request);
    if (error) return Response.json({ error }, { status: 400 });
    const apiKey = searchParams.get("apiKey")?.trim();

    const result = await getUsageStats(period, { apiKey, keyId });
    if (result === null) {
      return Response.json({ error: "Unknown keyId" }, { status: 404 });
    }
    return Response.json(result);
  } catch (error) {
    console.error("[API] Failed to get usage stats:", error);
    return Response.json({ error: "Failed to fetch usage stats" }, { status: 500 });
  }
}
