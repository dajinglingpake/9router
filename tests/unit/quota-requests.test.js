import { describe, expect, it } from "vitest";
import { runQuotaRequests } from "@/shared/utils/quotaRequests.js";

describe("quota request queue", () => {
  it("runs all accounts with at most four requests in flight", async () => {
    const accounts = Array.from({ length: 20 }, (_, index) => index);
    const completed = [];
    let active = 0;
    let peak = 0;
    await runQuotaRequests(accounts, async account => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      completed.push(account);
      active--;
    });
    expect(peak).toBe(4);
    expect(completed).toEqual(accounts);
  });

  it("does not start queued requests after the view is cancelled", async () => {
    const controller = new AbortController();
    const started = [];
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const batch = runQuotaRequests(Array.from({ length: 20 }, (_, index) => index), async account => {
      started.push(account);
      await pending;
    }, controller.signal);

    controller.abort();
    finish();
    await batch;
    expect(started).toEqual([0, 1, 2, 3]);
  });
});
