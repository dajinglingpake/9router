import { describe, expect, it } from "vitest";
import { CLEAN_FOLLOWUP, FORBIDDEN_APPEAL_TERMS, MAX_APPEAL_BROWSERS, classifySupportState, chooseAppealPlan, hasForbiddenAppealTerm } from "@/lib/accountAppeals/policy.js";

describe("account appeal automation policy", () => {
  it("routes open existing threads to follow-up and new threads to escalation", () => {
    expect(chooseAppealPlan("Conversation found. Open existing thread")).toEqual({ state: "duplicate", action: "open_existing_and_follow_up" });
    expect(chooseAppealPlan("Start a new conversation")).toEqual({ state: "new_thread", action: "send_default_wait_follow_up_escalate" });
  });
  it.each(["Verify you are human", "Please log in again"]) ("stops safely on security gate: %s", text => {
    expect(["manual_intervention", "login_expired"]).toContain(classifySupportState(text));
    expect(chooseAppealPlan(text).action).toBe("stop");
  });
  it("keeps clean follow-up free of prohibited terms", () => {
    expect(hasForbiddenAppealTerm(CLEAN_FOLLOWUP)).toBe(false);
    for (const term of FORBIDDEN_APPEAL_TERMS) expect(CLEAN_FOLLOWUP.toLowerCase()).not.toContain(term.toLowerCase());
  });
  it("keeps browser concurrency at two", () => expect(MAX_APPEAL_BROWSERS).toBe(2));
});
