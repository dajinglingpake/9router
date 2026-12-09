import { NextResponse } from "next/server";
import { createProviderConnection } from "@/models";
import { decodeJwtPayload, extractCodexAccountInfo } from "@/lib/oauth/providerHelpers";
import { codexSessionSavedMessage, importCodexWebSession, normalizeCodexSession } from "@/lib/oauth/codexSessionImport";
import { reloginCodexConnection } from "@/lib/oauth/reloginCodex";

/**
 * POST /api/oauth/codex/import-token
 * Import Codex credentials or attach a ChatGPT web session to an existing OAuth connection.
 *
 * Body: { accessToken: string, name?: string }, a Session object, or { session, name?, connectionId? }.
 */
export async function POST(request) {
  try {
    let body;
    try { body = await request.json(); } catch { return NextResponse.json({ error: "Invalid JSON" }, { status: 400 }); }
    let input = body?.session ?? body;
    if (typeof input?.accessToken === "string" && input.accessToken.trim().startsWith("{")) input = input.accessToken;
    const { account: normalized, oauth, webSession, expiresAt } = normalizeCodexSession(input);
    if (webSession) {
      const connection = await importCodexWebSession(webSession, body?.connectionId);
      return NextResponse.json({ success: true, connection, message: codexSessionSavedMessage });
    }
    const accessToken = normalized?.accessToken;
    const name = typeof body?.name === "string" ? body.name.trim() : "";

    if (typeof accessToken !== "string" || !accessToken.trim()) {
      return NextResponse.json(
        { error: "Access token is required" },
        { status: 400 }
      );
    }

    const token = accessToken.trim();

    const claims = decodeJwtPayload(token);
    const info = extractCodexAccountInfo(token);
    const identity = extractCodexAccountInfo(normalized.idToken);
    const email = normalized.email || claims?.["https://api.openai.com/profile"]?.email
      || info.email || claims?.preferred_username || identity.email || null;
    const providerSpecificData = { authMethod: oauth ? "oauth" : "access_token" };
    if (claims?.exp) providerSpecificData.jwtExp = claims.exp;
    for (const key of ["chatgptAccountId", "chatgptPlanType"]) {
      const value = normalized.providerSpecificData?.[key] || info[key] || identity[key];
      if (typeof value === "string") providerSpecificData[key] = value;
    }
    const connectionName = name || email || "ChatGPT Access Token";
    const credentialExpiry = normalized.expiresAt || (oauth ? expiresAt : undefined);

    const connectionData = {
      provider: "codex",
      authType: oauth ? "oauth" : "access_token",
      accessToken: token,
      name: connectionName,
      email: email,
      providerSpecificData,
      ...(oauth ? { refreshToken: normalized.refreshToken, idToken: normalized.idToken } : {}),
      ...(credentialExpiry ? { expiresAt: credentialExpiry } : {}),
      testStatus: "active",
    };
    const connection = body?.connectionId !== undefined
      ? await reloginCodexConnection(body.connectionId, connectionData)
      : await createProviderConnection(connectionData);

    return NextResponse.json({
      success: true,
      connection: {
        id: connection.id,
        provider: connection.provider,
        email: connection.email,
        name: connection.name,
        workspace: providerSpecificData.chatgptAccountId || null,
        plan: providerSpecificData.chatgptPlanType || null,
      },
    });
  } catch (error) {
    return NextResponse.json({ error: error.status ? error.message : "Codex 导入失败，请检查输入后重试。" }, { status: error.status || 500 });
  }
}
