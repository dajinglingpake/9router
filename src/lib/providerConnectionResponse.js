import { AI_PROVIDERS } from "@/shared/constants/providers";
import { getAccountPlan } from "@/lib/accountPlan.js";
import { getRecordedChatgptSession } from "@/lib/oauth/chatgptSession.js";

export function usesAwsCredentialForm(provider) {
  return AI_PROVIDERS[provider]?.credentialForm === "aws";
}

export function getCodexSessionStatusFields(connection) {
  if (connection.provider !== "codex") return {};
  const recorded = getRecordedChatgptSession(connection);
  return {
    hasChatgptSession: Boolean(recorded),
    chatgptSessionCapturedAt: recorded?.capturedAt || null,
  };
}

export function toProviderConnectionResponse(connection) {
  const { apiKey, openaiAdminKey, accessToken, refreshToken, idToken, chatgptSession, codexSubscription, ...safe } = connection;
  Object.assign(safe, getCodexSessionStatusFields(connection));
  if (connection.provider === "openai") safe.hasOpenaiAdminKey = !!openaiAdminKey;
  const accountPlan = getAccountPlan(connection);
  if (accountPlan) safe.accountPlan = accountPlan;

  if (!connection.providerSpecificData) {
    return safe;
  }

  // Credentials that live inside providerSpecificData must never reach the client.
  const { sessionToken, opendesignControlKey, dpopJwk, ...providerSpecificData } = connection.providerSpecificData;
  if (!usesAwsCredentialForm(connection.provider) && opendesignControlKey === undefined && dpopJwk === undefined) {
    return safe;
  }

  return { ...safe, providerSpecificData };
}
