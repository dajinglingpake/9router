import { CodexSubscriptionError, syncCodexSubscription } from "@/lib/codexSubscription.js";

export const runtime = "nodejs";
const headers = { "Cache-Control": "no-store" };

export async function POST(request, { params }) {
  let origin;
  try { origin = new URL(request.headers.get("origin")); } catch { /* reject missing or invalid origins */ }
  if (!origin || !["http:", "https:"].includes(origin.protocol) || origin.host !== (request.headers.get("host") || new URL(request.url).host)) {
    return Response.json({ error: "请求来源无效。" }, { status: 403, headers });
  }
  try {
    const { id } = await params;
    return Response.json(await syncCodexSubscription(id), { headers });
  } catch (error) {
    if (error instanceof CodexSubscriptionError) return Response.json({ error: error.message }, { status: error.status, headers });
    return Response.json({ error: "订阅同步失败，请稍后重试。" }, { status: 500, headers });
  }
}
