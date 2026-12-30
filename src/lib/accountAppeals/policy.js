export const MAX_APPEAL_BROWSERS = 2;
export const FORBIDDEN_APPEAL_TERMS = ["AI assistant", "helping the account holder", "gateway", "9router", "proxy", "multi-account", "API key", "script", "中转"];
export const CLEAN_FOLLOWUP = `I'm an individual developer using GPT on my personal desktop for coding. My company office network occasionally switches VPN IPs, and performance and routing are still noticeably degraded. Please have a human specialist review my account and restore normal service.`;

export function hasForbiddenAppealTerm(text) {
  const value = typeof text === "string" ? text.toLowerCase() : "";
  return FORBIDDEN_APPEAL_TERMS.some(term => value.includes(term.toLowerCase()));
}

export function classifySupportState(text) {
  const value = typeof text === "string" ? text : "";
  if (/captcha|verify\s+you\s+are\s+human|验证你是人类|确认你是人类/i.test(value)) return "manual_intervention";
  if (/open\s+existing\s+thread|duplicate|已有工单|重复工单|现有对话/i.test(value)) return "duplicate";
  if (/sign\s*in|log\s*in|重新登录|登录失效/i.test(value)) return "login_expired";
  return "new_thread";
}

export function chooseAppealPlan(text) {
  const state = classifySupportState(text);
  if (state === "manual_intervention" || state === "login_expired") return { state, action: "stop" };
  if (state === "duplicate") return { state, action: "open_existing_and_follow_up" };
  return { state, action: "send_default_wait_follow_up_escalate" };
}
