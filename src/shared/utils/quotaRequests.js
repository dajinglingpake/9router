const QUOTA_REQUEST_CONCURRENCY = 4;
export const QUOTA_REQUEST_TIMEOUT_MS = 20_000;
export const CODEX_QUOTA_ESTIMATE_INTERVALS = [0, 1, 6, 12, 24];

export async function runQuotaRequests(accounts, loadQuota, signal) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(QUOTA_REQUEST_CONCURRENCY, accounts.length) }, async () => {
    while (!signal?.aborted && next < accounts.length) {
      await loadQuota(accounts[next++]);
    }
  }));
}
