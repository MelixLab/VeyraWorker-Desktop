/**
 * 云端模型积分计算（与平台计费口径一致）。
 *
 *   积分 = (非缓存输入 + 输出) ÷ 1000 × 倍率 + 缓存命中 ÷ 1000 × 倍率 × 0.1
 *
 * 倍率来自模型列表的 multiplier 字段（0 = 免费）。网关不返回每轮 credit，
 * 所以按 token 本地算；倍率未知按 0 处理，不虚报。
 */

/** 缓存命中 token 的计价折扣 */
export const CACHE_TOKEN_DISCOUNT = 0.1;

export type CreditInput = {
  /** 非缓存输入 token */
  prompt: number;
  /** 输出 token */
  output: number;
  /** 命中前缀缓存的输入 token */
  cached: number;
  /** 模型计费倍率；缺省按 0 */
  multiplier?: number;
};

/** 按计费口径算这一轮的积分 */
export function computeCredits(usage: CreditInput): number {
  const rate = usage.multiplier ?? 0;
  if (!rate) return 0;
  const fresh = Math.max(0, usage.prompt);
  const cached = Math.max(0, usage.cached);
  const output = Math.max(0, usage.output);
  return ((fresh + output) / 1000) * rate + (cached / 1000) * rate * CACHE_TOKEN_DISCOUNT;
}
