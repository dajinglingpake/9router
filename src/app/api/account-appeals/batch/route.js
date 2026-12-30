import { appealOwner, appealResponse, appealFailure } from "@/lib/accountAppeals/request";
import { getAppealBatch, startAppealBatch, stopAppealBatch } from "@/lib/accountAppeals/batch";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request) {
  try {
    const { owner, cookie } = await appealOwner(request, true, true);
    const input = await request.json();
    return appealResponse(startAppealBatch({ owner, connectionIds: input.connectionIds, mode: input.mode, draft: input.draft }), 202, cookie);
  } catch (error) { return appealFailure(error); }
}

export async function GET(request) {
  try {
    const { owner } = await appealOwner(request);
    return appealResponse(getAppealBatch(request.nextUrl.searchParams.get("id"), owner));
  } catch (error) { return appealFailure(error); }
}

export async function DELETE(request) {
  try {
    const { owner } = await appealOwner(request, true);
    return appealResponse(await stopAppealBatch(request.nextUrl.searchParams.get("id"), owner));
  } catch (error) { return appealFailure(error); }
}
