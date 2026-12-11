/**
 * 从 IPC 回来的 provider 列表清洗。
 *
 * 为什么会需要：设置来自磁盘 JSON（`settings.json`），字段是历史的、可能不全。
 * 前端类型把 `id` / `name` / `baseUrl` / `model` 标成必填，但运行时并不保证 ——
 * 一旦某条记录缺 `model`，模型图标那条链路 `model.trim()` 会直接抛
 * `Cannot read properties of undefined (reading 'trim')`，整个界面白屏。
 *
 * 这里只做一件事：把必填字符串字段兜成空串，其它字段原样带过去。
 * 不做过滤也不做丢弃 —— 少一条模型比整套 UI 挂掉更糟。
 */
export type RequireProviderStrings<T> = T & {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
};

export function sanitizeProviders<T extends Record<string, unknown>>(
  providers: readonly T[],
): Array<RequireProviderStrings<T>> {
  const required = ["id", "name", "baseUrl", "model"] as const;

  return providers.map((provider) => {
    if (!provider || typeof provider !== "object") {
      return { id: "", name: "", baseUrl: "", model: "" } as RequireProviderStrings<T>;
    }
    const next: Record<string, unknown> = { ...provider };
    for (const field of required) {
      if (typeof next[field] !== "string") next[field] = "";
    }
    // displayName 是可选的，但显式给了非字符串（null / 数字）也别让它流到下游
    if (next.displayName != null && typeof next.displayName !== "string") {
      next.displayName = String(next.displayName);
    }
    return next as RequireProviderStrings<T>;
  });
}
