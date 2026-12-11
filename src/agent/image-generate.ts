/**
 * 文生图调用：POST {baseUrl}/images/generations（与旧版 host-core.ts 一致）。
 *
 * 这里刻意不复用对话的 provider 请求栈：图像端点返回 b64_json，按张计费，
 * 而且要把上游的 x-lx-cost / x-lx-balance 头原样带回，走独立链路更清楚。
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import type { ImageGenerateResult } from "./image-models.js";

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export type ImageGenerateOptions = {
  signal?: AbortSignal;
  workspace: string;
  /** 进度回调：0-100，前端据此画粉色光晕百分比 */
  onProgress?: (percent: number) => void;
  /**
   * provider 上配的额外请求头，原样带上。
   *
   * 这不是可选项：走凌汐节点时网关要求 `x-client-ip` 声明访问来源，
   * 不带就**直接在节点本地被拒**（HTTP 200 + code 40301「无法识别访问来源」），
   * 请求根本不会往上游转 —— 表现就是「瞬间失败、后台查不到任何调用记录」。
   * 对话链路一直带着它，生图链路以前漏了。
   */
  extraHeaders?: Record<string, string>;
};

/**
 * 尺寸：多长一边由模型决定，客户端只表达「比例」。
 * 上游 OpenAI 兼容端点收的是 `size: "1024x1024"` 这类字符串，
 * 所以这里把比例换算成常用像素档位；不认识的比例就不带 size，交上游默认。
 */
export function sizeForAspect(aspect: string | undefined): string | undefined {
  if (!aspect) return undefined;
  const map: Record<string, string> = {
    "1:1": "1024x1024",
    "16:9": "1536x864",
    "9:16": "864x1536",
    "4:3": "1152x864",
    "3:4": "864x1152",
    "3:2": "1248x832",
    "2:3": "832x1248",
    "21:9": "1680x720",
  };
  return map[aspect.trim()];
}

export async function generateImages(
  baseUrl: string,
  apiKey: string,
  body: { model: string; prompt: string; n?: number; aspect?: string },
  options: ImageGenerateOptions,
): Promise<ImageGenerateResult> {
  const n = Math.min(4, Math.max(1, Number.isFinite(body.n) ? Math.floor(body.n!) : 1));
  const controller = new AbortController();
  const forwardAbort = () => controller.abort();
  options.signal?.addEventListener("abort", forwardAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), 290_000);

  /*
   * 进度是**估算**，不是真实进度：图像接口是同步返回一次性结果，
   * 中间没有任何可观测的阶段，所以只能按时间推。
   *
   * 以前写死 5 → 65 → 100，是三个跳点：请求发出去就停 5，收到响应直接跳 65，
   * 失败时连 65 都不动 —— 看起来像卡死。这里改成每 400ms 推进一次的缓动曲线：
   *   - 起手 6%
   *   - 30s 内靠前期爬得快（用户能感觉到在动）
   *   - 越接近上限越慢，封顶 92%（剩下 8% 留给"真的拿到图"那一刻）
   * 真出图 → 直接 100；失败 / 出错 → 停掉计时器，不再往上推。
   */
  const startedAt = Date.now();
  const CEILING = 92;
  const estPercent = (elapsedMs: number): number =>
    Math.min(CEILING, 6 + (CEILING - 6) * (1 - Math.exp(-elapsedMs / 26_000)));
  let ticker: ReturnType<typeof setInterval> | null = setInterval(() => {
    options.onProgress?.(estPercent(Date.now() - startedAt));
  }, 400);

  try {
    options.onProgress?.(6);
    const up = await fetch(`${baseUrl.replace(/\/+$/, "")}/images/generations`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
        "user-agent": BROWSER_UA,
        // provider 的额外头（x-client-ip 等）必须带上，否则节点本地就拒了
        ...(options.extraHeaders ?? {}),
      },
      body: JSON.stringify({
        model: body.model,
        prompt: body.prompt,
        n,
        ...(sizeForAspect(body.aspect) ? { size: sizeForAspect(body.aspect) } : {}),
      }),
      signal: controller.signal,
    });
    const raw = await up.text();
    // 拿到响应了：停掉估算计时器，后面的百分比由真实处理阶段决定
    if (ticker) {
      clearInterval(ticker);
      ticker = null;
    }
    if (!up.ok) {
      let message = `上游返回 ${up.status}`;
      let upstreamCode = "";
      try {
        const parsed = JSON.parse(raw) as {
          error?: { message?: string; code?: string | number };
        };
        if (parsed.error?.message) message = parsed.error.message;
        if (parsed.error?.code !== undefined) upstreamCode = String(parsed.error.code);
      } catch {
        if (raw.trim()) message = raw.slice(0, 300);
      }

      /*
       * 404「图像模型 XXX 不可用」= 凌汐后台没配这个 id；
       * 503 / 5xx + model_not_found = 配了，但它绑定的上游线路当前不通。
       * 这两种给用户的下一步动作完全不同，必须分开说，否则用户只能反复瞎试。
       */
      const modelMissing =
        up.status === 404 && /图像模型.*不可用|not found|不存在/i.test(message);
      const upstreamDown =
        up.status >= 500 ||
        /model_not_found|unavailable|502|503|504|Bad Gateway|上游 \d{3}/i.test(message);

      let hint = "";
      if (modelMissing) {
        hint = "（这个模型 id 在后台没有配置，请确认后台图像模型列表）";
      } else if (upstreamDown) {
        hint =
          "（模型已配置，但它绑定的上游线路当前不可用，通常是临时故障 —— 稍等再试一次；" +
          "如果一直这样，是后台那条上游线路的问题，不是本地配置）";
      }

      return {
        ok: false,
        requested: n,
        images: [],
        error: `${message}${hint}`,
        ...(upstreamCode ? { upstreamCode } : {}),
      };
    }

    /*
     * 上游可能「HTTP 200 但 body 里是错误」——中转站把上游失败包成 200 很常见
     * （例如 {"error":{...}}，或者干脆 {"data":[]}）。以前不看 body 直接往下走，
     * 最后统一报「上游没有返回可用图片」，把真实原因整个吞掉，用户只能猜。
     * 这里先判一次，能拿到 message 就原样透出。
     */
    let json: {
      data?: { url?: string; b64_json?: string; revised_prompt?: string }[];
      error?: { message?: string; code?: string | number; type?: string };
    };
    try {
      json = JSON.parse(raw);
    } catch {
      return {
        ok: false,
        requested: n,
        images: [],
        error: `上游返回了不是 JSON 的内容（${raw.length} 字符）：${raw.slice(0, 300)}`,
      };
    }
    if (json.error) {
      const detail =
        json.error.message ?? json.error.code ?? json.error.type ?? JSON.stringify(json.error);
      return { ok: false, requested: n, images: [], error: `上游报错：${String(detail).slice(0, 500)}` };
    }
    /*
     * 网关的业务错误：HTTP 200 但 body 是 {code, message, data}。
     *
     * 凌汐节点在缺 x-client-ip 时就这么回：code=40301「无法识别访问来源」。
     * 这种响应里 data 是个**对象**（放着 reason / used / quota / ip / home），
     * 不是图片数组。以前只判断 data 是否数组，于是被当成「拿到了 200 但没图」，
     * 报一句「上游没有返回可用图片」—— 把真正的原因（本地就被拒了）完全盖住，
     * 表现就是「瞬间失败、后台零调用记录」。
     */
    const gateway = json as { code?: number | string; message?: string };
    if (gateway.code !== undefined && Number(gateway.code) !== 0) {
      const reason =
        typeof json.data === "object" && json.data !== null
          ? (json.data as { reason?: string }).reason
          : undefined;
      return {
        ok: false,
        requested: n,
        images: [],
        error:
          `请求被网关拒绝（code ${gateway.code}）：${gateway.message ?? "无说明"}` +
          (reason ? `（reason: ${reason}）` : "") +
          (String(gateway.code) === "40301"
            ? "。节点要求带上访问来源（x-client-ip），检查该 provider 的额外请求头是否配了它。"
            : ""),
      };
    }
    if (!Array.isArray(json.data)) {
      return {
        ok: false,
        requested: n,
        images: [],
        error: `上游返回里没有 data 数组：${raw.slice(0, 300)}`,
      };
    }
    if (!json.data.length) {
      return {
        ok: false,
        requested: n,
        images: [],
        error: `上游返回空结果（data 长度为 0）：${raw.slice(0, 300)}`,
      };
    }
    const dir = path.join(options.workspace, ".VeyraWorker", "images");
    await fs.mkdir(dir, { recursive: true });
    const images: ImageGenerateResult["images"] = [];
    const total = json.data?.length ?? 0;
    for (let i = 0; i < total; i += 1) {
      const item = json.data?.[i];
      if (!item) continue;
      let buffer: Buffer | null = null;
      let mime = "image/png";
      if (item.b64_json) {
        buffer = Buffer.from(item.b64_json, "base64");
      } else if (item.url) {
        const response = await fetch(item.url, {
          signal: controller.signal,
          headers: { "user-agent": BROWSER_UA },
        }).catch(() => null);
        if (!response?.ok) continue;
        mime = response.headers.get("content-type") ?? mime;
        buffer = Buffer.from(await response.arrayBuffer());
      }
      if (!buffer?.length) continue;
      // 太大的图不回给模型：base64 会把上下文撑爆
      if (buffer.length > 12 * 1024 * 1024) continue;
      const extension = mime.includes("jpeg") ? "jpg" : mime.includes("webp") ? "webp" : "png";
      const file = path.join(dir, `${Date.now()}_${i}.${extension}`);
      await fs.writeFile(file, buffer);
      images.push({
        path: file,
        rel: `.VeyraWorker/images/${path.basename(file)}`,
        mime,
        b64: buffer.toString("base64"),
        revisedPrompt: item.revised_prompt,
      });
      options.onProgress?.(CEILING + Math.round(((i + 1) / Math.max(1, total)) * 7));
    }
    if (!images.length) {
      /*
       * data 有内容但一张都没落成图（url 下载失败 / 全被体积限制挡掉）。
       * 把上游给的东西摘要出来，别让用户看到一句没有信息量的「没有可用图片」。
       */
      const shape = json.data
        .slice(0, 3)
        .map((item) =>
          item.b64_json
            ? `b64(${item.b64_json.length}字符)`
            : item.url
              ? `url(${item.url.slice(0, 80)})`
              : "空条目",
        )
        .join(" / ");
      return {
        ok: false,
        requested: n,
        images: [],
        error: `上游返回了 ${json.data.length} 条结果，但没有一条能落成图片（${shape}）。可能是图片下载失败或超出体积上限。`,
      };
    }

    const header = (key: string) => up.headers.get(key) ?? undefined;
    options.onProgress?.(100);
    return {
      ok: true,
      requested: n,
      images,
      cost: {
        credits: header("x-lx-cost"),
        count: header("x-lx-images"),
        balance: header("x-lx-balance"),
        model: header("x-lx-model"),
        modelName: header("x-lx-model-name"),
      },
    };
  } catch (error) {
    return {
      ok: false,
      requested: n,
      images: [],
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
    if (ticker) clearInterval(ticker);
    options.signal?.removeEventListener("abort", forwardAbort);
  }
}
