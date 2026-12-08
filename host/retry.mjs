/**
 * 带重试的云端请求：主站偶尔抽风/慢，一次失败就判定"没模型"体验太差。
 *
 * 策略：
 *   - 超时 25s（原来 15s，主站高峰期不够）
 *   - 最多 3 次，指数退避 0.8s / 2s
 *   - 4xx 不重试（鉴权失败重试也没用）
 *   - 网络错误 / 5xx / 超时 都重试
 */
const DEFAULT_TIMEOUT_MS = 25_000;
const DEFAULT_ATTEMPTS = 3;
const BACKOFF_MS = [800, 2000];

/**
 * 跑一次带重试的 fetch。
 *
 * @param {string} url
 * @param {RequestInit} [init]
 * @param {{ timeoutMs?: number, attempts?: number, label?: string }} [opts]
 * @returns {Promise<{ ok: true, value: Response } | { ok: false, error: string, attempts: number }>}
 */
export async function fetchWithRetry(url, init = {}, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const attempts = Math.max(1, opts.attempts ?? DEFAULT_ATTEMPTS);
  const label = opts.label ?? "请求";

  let lastError = "";

  for (let i = 0; i < attempts; i += 1) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });

      // 4xx 是调用方的问题（未登录 / 无权限），重试无意义
      if (res.status >= 400 && res.status < 500) {
        return { ok: false, error: `HTTP ${res.status}`, attempts: i + 1 };
      }
      // 5xx 继续重试
      if (res.status >= 500) {
        lastError = `HTTP ${res.status}`;
      } else {
        return { ok: true, value: res };
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }

    // 还有下次就等一下再试
    if (i < attempts - 1) {
      const wait = BACKOFF_MS[i] ?? 2000;
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  return { ok: false, error: `${label}失败（已重试 ${attempts} 次）：${lastError}`, attempts };
}

/**
 * 拉 JSON 且带重试。
 *
 * @param {string} url
 * @param {RequestInit} [init]
 * @param {{ timeoutMs?: number, attempts?: number, label?: string }} [opts]
 * @returns {Promise<{ ok: true, data: any } | { ok: false, error: string, status?: number }>}
 */
export async function fetchJsonWithRetry(url, init = {}, opts = {}) {
  const res = await fetchWithRetry(url, init, opts);
  if (!res.ok) {
    const status = /HTTP (\d+)/.exec(res.error)?.[1];
    return { ok: false, error: res.error, status: status ? Number(status) : undefined };
  }
  try {
    const data = await res.value.json();
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: "返回了非 JSON：" + (err instanceof Error ? err.message : String(err)) };
  }
}
