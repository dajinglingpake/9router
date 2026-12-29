import { getDisplayAccountPlan } from "@/shared/utils/accountPlan.js";

const SOURCE_LABELS = {
  "zh-CN": { usage: "配额接口记录", credentials: "登录凭证记录", account: "已保存的授权资料", subscription: "手动同步的订阅记录" },
  en: { usage: "Quota API record", credentials: "Credential claim", account: "Saved account metadata", subscription: "Synced subscription snapshot" },
};

const PLAN_LABELS_EN = {
  free: "Free",
  unknown: "Plan unknown",
};

export default function AccountPlanBadge({ connection, usage, locale = "zh-CN" }) {
  const plan = getDisplayAccountPlan(connection, usage);
  if (!plan) return null;
  const isEn = locale === "en";
  const source = (isEn ? SOURCE_LABELS.en : SOURCE_LABELS["zh-CN"])[plan.source];
  const checkedStr = plan.checkedAt ? new Date(plan.checkedAt).toLocaleString(isEn ? "en-US" : "zh-CN", { hour12: false }) : "";
  const description = source
    ? `${source}${checkedStr ? ` · ${checkedStr}` : ""}`
    : isEn ? "No recognized plan information available" : "未获取到可识别的套餐信息";
  const planLabel = isEn && PLAN_LABELS_EN[plan.type] ? PLAN_LABELS_EN[plan.type] : plan.label;
  const label = plan.type === "unknown"
    ? planLabel
    : isEn ? `Plan: ${planLabel}` : `套餐：${planLabel}`;
  const aria = isEn ? `${label}, ${description}` : `${label}，${description}`;
  return <span data-i18n-skip data-account-plan={plan.type} title={description} aria-label={aria} className="my-1 inline-flex max-w-full items-center rounded-md border border-border bg-surface-2 px-2 py-1 text-xs font-medium leading-5 text-text-main">{label}</span>;
}
