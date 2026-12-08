/**
 * 凌汐云端网页工具代理（联网搜索 / 网页抓取）。
 *
 * 为什么必须过宿主：
 *   - 站内 JWT 只存在 %APPDATA%/Veyra/auth.json，界面和 Node 内核都拿不到；
 *   - 选线（主站 or 直连节点）只有宿主在维护 —— 和 /v1/chat/completions 同一套
 *     口径：宿主拿 token、按 lingxiOrigin() 选线、节点先 ensureNodeGrant，
 *     连不上自动回落主站。
 *
 * 端点：/api/v1/deepseek/{search|fetch}
 * 转发一律透传上游的 status / content-type / body。
 * 官方 Key 不出现在任何客户端 —— 它只在主站服务端。
 *
 * 移植自旧版 host/deepseek.mjs，这里只保留 search / fetch 两个工具。
 */
import * as auth from "./auth.mjs";
import {
  LINGXI_MAIN,
  ensureNodeGrant,
  isNodeOrigin,
  lingxiNodeFailure,
  lingxiNodeSuccess,
  lingxiOrigin,
} from "./lingxi-endpoints.mjs";

const BASE = "/api/v1/deepseek";

/** 白名单：只放行这两个工具名，宿主不能被当成任意转发器用 */
const TOOLS = new Set(["search", "fetch"]);

/** 两个工具都给 30 秒：搜索要等上游聚合，抓取要等目标站点 */
const TIMEOUT_MS = {
  fetch: 30_000,
  search: 30_000,
};

function jsonResult(status, obj) {
  return {
    status,
    contentType: "application/json; charset=utf-8",
    body: Buffer.from(JSON.stringify(obj), "utf8"),
  };
}

function envelope(status, code, message) {
  return jsonResult(status, { code, message, data: null });
}

/**
 * 转发一次云端网页工具请求。
 *
 * @param {string} tool       search / fetch
 * @param {object} [opts]
 * @param {string} [opts.method]      默认 POST
 * @param {string} [opts.query]       已编码好的查询串（不带 ?）
 * @param {Buffer|string|null} [opts.body]  请求体原样透传
 * @param {string} [opts.contentType] 原样透传
 * @returns {Promise<{status:number, contentType:string, body:Buffer}>}
 */
export async function callDeepseek(tool, opts = {}) {
  if (!TOOLS.has(tool)) {
    return envelope(404, 404, `未知工具：${tool}`);
  }

  const token = await auth.token();
  if (!token) {
    // 和 /v1/chat/completions 同口径：没登录就 401，别去打上游
    return envelope(401, 401, "未登录凌汐账号");
  }

  const { method = "POST", query = "", body = null, contentType = "" } = opts;
  const path = `${BASE}/${tool}${query ? `?${query}` : ""}`;
  const timeoutMs = TIMEOUT_MS[tool] ?? 30_000;

  const attempt = async (target) => {
    const res = await fetch(`${target}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(contentType ? { "content-type": contentType } : {}),
      },
      ...(body !== null && method !== "GET" ? { body } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const buf = Buffer.from(await res.arrayBuffer());

    return {
      status: res.status,
      contentType: res.headers.get("content-type") || "application/json; charset=utf-8",
      body: buf,
    };
  };

  // 选线口径与发消息一致：当前在节点上就先走节点，网络层失败再回落主站
  const origin = lingxiOrigin();
  const tryNode = origin !== LINGXI_MAIN;
  if (tryNode && isNodeOrigin(origin)) {
    await ensureNodeGrant(token).catch(() => false);
  }

  try {
    const out = await attempt(origin);

    if (tryNode && isNodeOrigin(origin)) {
      if (out.status < 500) lingxiNodeSuccess(origin);
      else lingxiNodeFailure(origin, `HTTP ${out.status}`);
    }

    // 上游 5xx/429 时也给主站一次机会：节点炸了不代表主站不通
    if (tryNode && out.status >= 500) {
      try {
        return await attempt(LINGXI_MAIN);
      } catch {
        return out;
      }
    }

    return out;
  } catch (err) {
    if (tryNode && isNodeOrigin(origin)) {
      lingxiNodeFailure(origin, err instanceof Error ? err.message : String(err));
    }

    // 网络层失败（节点连不上 / 超时）：回落主站再试一次
    if (tryNode) {
      try {
        return await attempt(LINGXI_MAIN);
      } catch {
        /* 落到下面统一回 502 */
      }
    }

    return envelope(502, 502, `上游不通：${err instanceof Error ? err.message : String(err)}`);
  }
}


// ---------------------------------------------------------------- 入口
//
// 供 Rust 侧调用：
//   node host/deepseek.mjs search '{"query":"..."}'
//   node host/deepseek.mjs fetch  '{"url":"https://..."}'
// 输出一行 JSON：ok 表示上游成功，data 是站内信封里的内容。

const invokedAsScript =
  process.argv[1] &&
  import.meta.url
    .replace(/^file:\/\/\//, "")
    .replace(/\//g, "\\")
    .toLowerCase()
    .endsWith(process.argv[1].replace(/\//g, "\\").toLowerCase());

if (invokedAsScript) {
  const cmd = process.argv[2] ?? "";
  const rawArg = process.argv[3] ?? "{}";

  const run = async () => {
    if (!TOOLS.has(cmd)) return { ok: false, error: `unknown command: ${cmd}` };

    let payload;
    try {
      payload = JSON.parse(rawArg);
    } catch {
      return { ok: false, error: "参数不是合法 JSON" };
    }

    const out = await callDeepseek(cmd, {
      method: "POST",
      body: JSON.stringify(payload),
      contentType: "application/json",
    });

    const text = out.body.toString("utf8");
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }

    // 站内信封 { code, message, data }：code 非 0 就是上游业务失败
    const ok = out.status >= 200 && out.status < 300 && (parsed?.code ?? 0) === 0;
    return ok
      ? { ok: true, status: out.status, data: parsed?.data ?? null }
      : { ok: false, status: out.status, error: parsed?.message ?? `HTTP ${out.status}` };
  };

  run()
    .then((r) => console.log(JSON.stringify(r)))
    .catch((e) => console.log(JSON.stringify({ ok: false, error: String(e?.message ?? e) })));
}
