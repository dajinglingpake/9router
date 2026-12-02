import {
  getCodexQuotaEstimateStatus,
  setCodexQuotaEstimateInterval,
  startCodexQuotaEstimateUpdate,
} from "@/lib/local/loadCodexQuotaEstimates.js";
import { CODEX_QUOTA_ESTIMATE_INTERVALS } from "@/shared/utils/quotaRequests.js";

const headers = { "Cache-Control": "no-store" };

export async function GET() {
  try {
    return Response.json(await getCodexQuotaEstimateStatus(), { headers });
  } catch {
    return Response.json({ error: "读取额度估算状态失败，请重试。" }, { status: 500, headers });
  }
}

export async function PATCH(request) {
  const { intervalHours } = (await request.json().catch(() => null)) || {};
  if (!CODEX_QUOTA_ESTIMATE_INTERVALS.includes(intervalHours)) {
    return Response.json({ error: "请选择有效的估算更新间隔。" }, { status: 400, headers });
  }
  try {
    await setCodexQuotaEstimateInterval(intervalHours);
    return Response.json(await getCodexQuotaEstimateStatus(), { headers });
  } catch {
    return Response.json({ error: "保存估算更新设置失败，请重试。" }, { status: 500, headers });
  }
}

export async function POST(request) {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") {
    return Response.json({ error: "请通过配额页发起估算更新。" }, { status: 415, headers });
  }
  try {
    void startCodexQuotaEstimateUpdate();
    return Response.json(await getCodexQuotaEstimateStatus(), { status: 202, headers });
  } catch {
    return Response.json({ error: "启动额度估算失败，请重试。" }, { status: 500, headers });
  }
}
