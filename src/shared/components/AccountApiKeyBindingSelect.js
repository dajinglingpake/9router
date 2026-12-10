"use client";

import { formatBoundAccount, getApiKeyBindingOptions } from "@/shared/utils/accountApiKeyBindingOptions.js";

export default function AccountApiKeyBindingSelect({ connection, data, value, onChange, disabled, error }) {
  const options = data ? getApiKeyBindingOptions(data, connection, value) : [];

  return (
    <fieldset disabled={disabled || !data} className="flex flex-col gap-2">
      <legend className="mb-2 text-sm font-medium text-text-main">专用 API Key（可多选）</legend>
      <div className="max-h-48 overflow-y-auto rounded-lg border border-border">
        <table className="w-full table-fixed text-left text-sm">
          <thead className="sticky top-0 z-10 bg-surface-2 text-xs text-text-muted">
            <tr>
              <th scope="col" className="w-1/2 px-3 py-2 font-medium">API Key</th>
              <th scope="col" className="px-3 py-2 font-medium">已绑定账号</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {options.map(option => (
              <tr key={option.id} className={option.disabled ? "cursor-not-allowed opacity-70" : undefined}>
                <td className="align-top">
                  <label className={`flex items-start gap-2 px-3 py-2 ${option.disabled ? "cursor-not-allowed" : "cursor-pointer"}`}>
                    <input type="checkbox" checked={option.selected} className="mt-1 shrink-0 accent-primary"
                      disabled={option.disabled}
                      onChange={event => onChange(event.target.checked
                        ? [...value, option.id] : value.filter(id => id !== option.id))} />
                    <span className="min-w-0 break-words">{option.label}</span>
                  </label>
                </td>
                <td className="break-words px-3 py-2 align-top">
                  {option.accounts.length === 0 && <span className="text-text-muted">未绑定</span>}
                  {option.accounts.map(account => (
                    <div key={account.id}>
                      <span className={`block font-medium ${account.id === connection.id ? "text-primary" : "text-amber-800 dark:text-amber-300"}`}>
                        {formatBoundAccount(account)}{account.id === connection.id && " · 当前"}
                      </span>
                      {account.email && (
                        <span className="block text-xs text-text-muted">{account.email}</span>
                      )}
                    </div>
                  ))}
                </td>
              </tr>
            ))}
            {!error && !options.length && (
              <tr>
                <td colSpan={2} className="px-3 py-2 text-xs text-text-muted">
                  {data ? "暂无 API Key" : "正在加载 API Key 绑定…"}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {data && value.length > 0 && <button type="button" className="self-start text-xs text-primary disabled:opacity-50" onClick={() => onChange([])}>清空绑定（恢复共享）</button>}
      {error && <p role="alert" className="text-xs text-red-500">{error}</p>}
      <p className="text-xs text-text-muted">选中的 Key 在此提供商下始终使用此账号，其他 Key 无法使用。过载或停用时不换号；不选择则为共享账号。</p>
      <p className="text-xs text-text-muted">账号禁用时也可配置，保持禁用直到手动开启。</p>
    </fieldset>
  );
}
