import {
  deleteCodexRoutingChecks,
  listCodexRoutingChecks,
  runCodexRoutingChecks,
  stopCodexRoutingChecks,
} from "@/lib/codexRoutingCheck/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request) {
  try {
    const discoverModels = new URL(request.url).searchParams.get("refreshModels") === "1";
    return Response.json(await listCodexRoutingChecks({ discoverModels }), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return Response.json({ error: error.message }, { status: error.status || 500 });
  }
}

export async function POST(request) {
  try {
    if (!request.headers.get("content-type")?.includes("application/json")) {
      return Response.json({ error: "请求必须使用 JSON。" }, { status: 415 });
    }
    const input = await request.json();
    if (input?.action === "stop") {
      return Response.json(stopCodexRoutingChecks(), { headers: { "Cache-Control": "no-store" } });
    }
    return Response.json(await runCodexRoutingChecks(input, { signal: request.signal }), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return Response.json({ error: error.message }, { status: error.status || 400 });
  }
}

export async function DELETE(request) {
  try {
    if (!request.headers.get("content-type")?.includes("application/json")) {
      return Response.json({ error: "请求必须使用 JSON。" }, { status: 415 });
    }
    const input = await request.json();
    return Response.json(deleteCodexRoutingChecks({
      id: input?.id || null,
      ids: Array.isArray(input?.ids) ? input.ids : null,
      all: input?.all === true,
    }), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return Response.json({ error: error.message }, { status: error.status || 400 });
  }
}
