"use client";

const formatDate = value => new Date(value).toLocaleString("zh-CN", { hour12: false });

function formatSyncDate(value) {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return sameYear
    ? `${date.getMonth() + 1}/${date.getDate()}`
    : `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

export default function AccountExpiry({ connection, syncAction }) {
  const expiry = connection.accountExpiry;
  const token = connection.expiresAt && Number.isFinite(new Date(connection.expiresAt).getTime()) ? connection.expiresAt : null;
  const isSubscription = expiry?.source === "subscription";
  const synced = connection.accountPlan?.source === "subscription";
  const noSubscription = synced && !expiry;
  const isStale = isSubscription && Date.parse(expiry.at) <= Date.now();
  const checkedAt = isSubscription ? expiry.checkedAt : noSubscription ? connection.accountPlan.checkedAt : null;
  const syncDate = formatSyncDate(checkedAt);
  const syncNote = isSubscription || (noSubscription && syncDate)
    ? `（${syncDate ? `${syncDate} 同步` : "上次同步"}${isStale ? "，如已续费请重新同步" : ""}）`
    : null;
  const title = isSubscription || noSubscription
    ? `订阅记录${checkedAt ? `，同步于 ${formatDate(checkedAt)}` : ""}。点击同步订阅可查询最新到期时间。`
    : "可在编辑账号中设置到期时间";
  return (
    <div className="mt-1 text-xs text-text-muted">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <p title={title} aria-live="polite">
          {isSubscription || noSubscription ? "订阅到期" : "账号到期"}：{expiry ? formatDate(expiry.at) : noSubscription ? "无有效订阅" : "未提供"}
          {syncNote && <span className="ml-1">{syncNote}</span>}
        </p>
        {syncAction}
      </div>
      {token && <p title="登录凭证可自动刷新，此时间不代表会员到期">凭证到期：{formatDate(token)}</p>}
    </div>
  );
}
