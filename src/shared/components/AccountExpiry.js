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

export default function AccountExpiry({ connection }) {
  const expiry = connection.accountExpiry;
  const token = connection.expiresAt && Number.isFinite(new Date(connection.expiresAt).getTime()) ? connection.expiresAt : null;
  const isSubscription = expiry?.source === "subscription";
  const isStale = isSubscription && Date.parse(expiry.at) <= Date.now();
  const syncDate = isSubscription ? formatSyncDate(expiry.checkedAt) : null;
  const syncNote = isSubscription
    ? `（${syncDate ? `${syncDate} 同步` : "上次同步"}${isStale ? "，快照已过时，如已续费请编辑手填" : ""}）`
    : null;
  const title = isSubscription
    ? `订阅记录${expiry.checkedAt ? `，同步于 ${formatDate(expiry.checkedAt)}` : ""}；OpenAI 续费或重登不一定更新此快照，准确到期日请在编辑账号中手动设置。`
    : "可在编辑账号中设置到期时间";
  return (
    <div className="mt-1 text-xs text-text-muted">
      <p title={title}>
        {isSubscription ? "订阅到期" : "账号到期"}：{expiry ? formatDate(expiry.at) : "未提供"}
        {syncNote && <span className="ml-1">{syncNote}</span>}
      </p>
      {token && <p title="登录凭证可自动刷新，此时间不代表会员到期">凭证到期：{formatDate(token)}</p>}
    </div>
  );
}
