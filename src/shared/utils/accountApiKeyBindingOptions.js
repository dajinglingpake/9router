export const API_KEYS_WITH_BINDINGS_URL = "/api/keys?includeBindings=true";

export async function fetchAccountApiKeyBindings(signal) {
  const response = await fetch(API_KEYS_WITH_BINDINGS_URL, { cache: "no-store", signal });
  if (!response.ok) throw new Error("无法读取最新的 API Key 绑定，请重试。");
  const { keys, bindings } = await response.json();
  return { keys, bindings };
}

export function getConnectionApiKeyIds(bindings, connectionId) {
  return Object.keys(bindings).filter(id => bindings[id].some(account => account.id === connectionId));
}

export function getApiKeyBindingOptions({ keys, bindings }, { id, provider }, selectedIds) {
  const knownIds = new Set(keys.map(key => key.id));
  const boundIds = getConnectionApiKeyIds(bindings, id);
  const removableIds = new Set(selectedIds.filter(keyId => boundIds.includes(keyId)));
  const visibleKeys = keys.filter(key => key.isActive || removableIds.has(key.id));
  const missingKeys = [...removableIds].filter(keyId => !knownIds.has(keyId)).map(id => ({ id }));

  return [...visibleKeys, ...missingKeys].map(key => {
    const accounts = (Object.hasOwn(bindings, key.id) ? bindings[key.id] : []).filter(account => account.provider === provider);
    const conflict = accounts.find(account => account.id !== id);
    const selected = selectedIds.includes(key.id);
    const label = knownIds.has(key.id)
      ? `${key.name || key.id}${key.isActive ? "" : "（已停用）"}`
      : `已绑定 API Key（${key.id.slice(0, 8)}，已删除）`;
    return { id: key.id, label, accounts, conflict, disabled: !selected && Boolean(conflict), selected };
  });
}

export function formatBoundAccount(account) {
  const details = [account.plan, account.isActive ? null : "已停用"].filter(Boolean);
  return details.length ? `${account.name}（${details.join(" · ")}）` : account.name;
}
