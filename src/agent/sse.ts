import { ProviderTimeoutError } from "./provider-error.js";

/**
 * 三层预算：
 * - 首帧预算：响应头已到、但第一个 data 帧还没来的阶段。加密思考 / 长 prefill
 *   可以几分钟没有任何帧（Codex 这条路径在 Claude Code 里默认 300s）。
 * - 流中空闲预算：首个内容帧之后，只用来发现半死连接，90s 没有新帧就报错。
 *   metadata / usage / ping 帧不结束首帧阶段——有些网关很早就发 bookkeeping，
 *   之后才是长时间静默的思考/prefill。
 * - 无进展上限：每产出一帧新内容就重置；只有连续 10 分钟没有任何新输出才停。
 *   慢模型、超长输出只要还在出字就永远不会被这条截断；它只抓「一直有帧、
 *   但没有新内容、也永远不结束」的滴漏流（Claude Code 用墙钟总时长抓，
 *   会把 10 tok/s 的本地模型和超大输出误杀，这里改为按进展计）。
 */
const DEFAULT_FIRST_TOKEN_TIMEOUT_MS = 300_000;
const DEFAULT_IDLE_TIMEOUT_MS = 90_000;
const DEFAULT_NO_PROGRESS_TIMEOUT_MS = 600_000;

// 按 UTF-8 字节计：单行限制暂存，单响应限制交给 provider 累积的 data。
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

/**
 * SSE 帧读取。三种协议都是 `data: {...}` 一行一帧、`data: [DONE]` 或事件类型收尾，
 * 所以解析逻辑可以共用。
 */
export async function readSseFrames(
  body: ReadableStream<Uint8Array>,
  /** 返回 true 表示这一帧产出了新内容（文本 / 思考 / 工具参数增量） */
  onFrame: (data: string) => boolean | void,
  signal?: AbortSignal,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  firstTokenTimeoutMs = DEFAULT_FIRST_TOKEN_TIMEOUT_MS,
  noProgressTimeoutMs = DEFAULT_NO_PROGRESS_TIMEOUT_MS,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = new Uint8Array(0);
  let length = 0;
  let responseBytes = 0;
  let eof = false;
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  let dataTimedOut = false;
  let dataTimer: ReturnType<typeof setTimeout> | undefined;
  // 首个内容帧到达前用首帧预算，之后切回流中空闲预算
  let budgetMs = firstTokenTimeoutMs;
  let hasContent = false;
  let timedOutBudgetMs = budgetMs;
  const progressCapMs =
    Number.isFinite(noProgressTimeoutMs) && noProgressTimeoutMs > 0
      ? Math.min(Math.floor(noProgressTimeoutMs), 2_147_483_647)
      : 0;
  let progressTimedOut = false;
  let progressTimer: ReturnType<typeof setTimeout> | undefined;

  // 首帧之前不靠注释续期；首帧之后允许注释心跳证明连接存活。
  const armDataTimer = () => {
    if (dataTimer) clearTimeout(dataTimer);
    const armedMs = budgetMs;
    dataTimer = setTimeout(() => {
      dataTimedOut = true;
      timedOutBudgetMs = armedMs;
      cancel();
    }, armedMs);
  };
  const timeoutError = () =>
    new ProviderTimeoutError(
      `Model stream stalled for ${Math.round(timedOutBudgetMs / 1000)}s without data.`,
    );
  const progressError = () =>
    new ProviderTimeoutError(
      `Model stream produced no new output for ${Math.round(progressCapMs / 1000)}s and was stopped.`,
    );
  // 只要还在产出新内容就重置；usage / ping 这类帧不续命，稳定滴漏骗不过它
  const armProgressTimer = () => {
    if (progressTimer) clearTimeout(progressTimer);
    if (progressCapMs <= 0) return;
    progressTimer = setTimeout(() => {
      progressTimedOut = true;
      cancel();
    }, progressCapMs);
  };
  const checkStopped = () => {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (progressTimedOut) throw progressError();
    if (dataTimedOut) throw timeoutError();
  };
  const dispatch = (line: Uint8Array) => {
    const trimmed = decoder.decode(line).trim();
    if (!trimmed.startsWith("data:")) {
      if (hasContent && trimmed.startsWith(":")) armDataTimer();
      return false;
    }
    const data = trimmed.slice(5).trim();
    if (data && data !== "[DONE]") {
      responseBytes += line.length;
      if (responseBytes > MAX_RESPONSE_BYTES) throw new Error("Model SSE response exceeds byte limit.");
    }
    if (onFrame(data) === true) {
      hasContent = true;
      budgetMs = idleTimeoutMs;
      armProgressTimer();
    }
    checkStopped();
    armDataTimer();
    return data === "[DONE]";
  };

  try {
    signal?.addEventListener("abort", cancel, { once: true });
    armDataTimer();
    armProgressTimer();
    checkStopped();
    while (true) {
      const chunk = await reader.read();
      checkStopped(); // cancel() 也会让挂起的 read 返回 done，不得当作正常 EOF
      if (chunk.done) {
        eof = true;
        if (length) dispatch(pending.subarray(0, length));
        return;
      }
      const bytes = chunk.value;
      let start = 0;
      while (start < bytes.length) {
        // 仅扫描新字节；CRLF 的 LF 相当于一个空行，不会派发帧。
        let end = start;
        while (end < bytes.length && bytes[end] !== 10 && bytes[end] !== 13) {
          end++;
          if (end - start + length > MAX_LINE_BYTES) {
            throw new Error("Model SSE line exceeds byte limit.");
          }
        }
        const part = bytes.subarray(start, end);
        if (end < bytes.length && length === 0) {
          if (part.length && dispatch(part)) return;
        } else {
          const needed = length + part.length;
          if (needed > pending.length) {
            const next = new Uint8Array(Math.min(MAX_LINE_BYTES, Math.max(needed, 256, pending.length * 2)));
            next.set(pending.subarray(0, length));
            pending = next;
          }
          pending.set(part, length);
          length = needed;
          if (end < bytes.length) {
            if (dispatch(pending.subarray(0, length))) return;
            length = 0;
          }
        }
        start = end + 1;
      }
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (!eof) cancel();
    reader.releaseLock();
    if (dataTimer) clearTimeout(dataTimer);
    if (progressTimer) clearTimeout(progressTimer);
  }
}

export function parseJson<T>(data: string): T | undefined {
  if (!data || data === "[DONE]") return undefined;
  try {
    return JSON.parse(data) as T;
  } catch {
    return undefined;
  }
}
