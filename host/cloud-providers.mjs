/**
 * 把凌汐云端模型注入成 VeyraWorker 的 provider。
 *
 * VeyraWorker 的 agent server 通过 VEYRA_PROVIDERS 环境变量读服务商列表，
 * 这里把「凌汐云端」当成一个 OpenAI 兼容 provider 生成出来：
 *   baseUrl = <云端主站>/v1（地址来自本地配置，不写死在源码）
 *   apiKey  = OAuth access_token
 *   每个模型一条 provider（VeyraWorker 一个 provider 绑一个 model）
 *
 * 用法：
 *   node host/bridge.mjs providers           # 输出 JSON 数组
 */
import fs from "node:fs";
import path from "node:path";

import * as auth from "./auth.mjs";
import {
  LINGXI_MAIN,
  lingxiClientIp,
  lingxiRefreshRoutes,
} from "./lingxi-endpoints.mjs";
import { fetchWithRetry } from "./retry.mjs";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** 拉到的模型列表本地留一份：主站挂了还能用上次的，不至于"一个模型都没有" */
const CACHE_FILE = path.join(
  process.env.APPDATA ?? process.cwd(),
  "VeyraWorker",
  "cloud-cache.json",
);

function writeCache(models) {
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(
      CACHE_FILE,
      JSON.stringify({ at: Date.now(), models }),
      "utf8",
    );
  } catch {
    /* 缓存失败不影响主流程 */
  }
}

export function readCache() {
  try {
    const raw = fs.readFileSync(CACHE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.models) && parsed.models.length) {
      return { at: Number(parsed.at) || 0, models: parsed.models };
    }
  } catch {
    /* 没有缓存 */
  }
  return null;
}

/** 从云端拉模型列表：用 /api/v1/agent/me，它带延迟/倍率/可用性 */
export async function fetchCloudModels(token) {
  const res = await fetchWithRetry(
    `${LINGXI_MAIN}/api/v1/agent/me`,
    {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        "user-agent": UA,
      },
    },
    { label: "拉取云端模型", timeoutMs: 25_000, attempts: 3 },
  );

  if (!res.ok) throw new Error(res.error);
  const response = res.value;

  const payload = await response.json();
  const data = payload?.data ?? payload;
  const raw = Array.isArray(data?.models) ? data.models : [];

  return raw
    .map((item) => {
      const id = String(item?.modelId ?? item?.model_id ?? item?.id ?? "");
      if (!id) return null;
      // embedding / 非对话模型不进选择器
      if (item?.kind && item.kind !== "chat") return null;
      if (item?.enabled === false) return null;

      const inputs = ["text"];
      if (item?.vision) inputs.push("image");
      if (item?.audio) inputs.push("audio");
      if (item?.video) inputs.push("video");

      return {
        id,
        name: String(item?.name ?? id),
        contextWindow: Number(item?.contextWindow ?? item?.context_window ?? 0) || 1048576,
        maxTokens: 8192,
        supportsImage: Boolean(item?.vision),
        inputModalities: inputs,
        // 旧项目模型列表展示的字段
        ttftMs: Number(item?.ttftMs ?? item?.ttft_ms ?? 0) || 0,
        multiplier: Number(item?.multiplier ?? 0),
        ok: item?.ok !== false,
        best: Boolean(item?.best),
      };
    })
    .filter(Boolean);
}

/**
 * 拉模型列表，带本地缓存兜底。
 *
 * 主站慢/挂掉时不能让用户看到"一个模型都没有"——先用上次成功拉到的
 * 列表顶上（标记 stale），同时后台继续重试。这样别人的软件至少能用。
 */
export async function fetchCloudModelsWithCache(token) {
  try {
    const models = await fetchCloudModels(token);
    if (models.length) {
      writeCache(models);
      return { models, stale: false };
    }
    // 云端返回空列表：也算异常，走缓存
    const cached = readCache();
    if (cached) return { models: cached.models, stale: true, at: cached.at };
    return { models: [], stale: false };
  } catch (err) {
    const cached = readCache();
    if (cached) {
      return { models: cached.models, stale: true, at: cached.at, error: String(err?.message ?? err) };
    }
    throw err;
  }
}

/**
 * 生成 VeyraWorker 的 provider 数组。
 * 字段对齐 desktop/src/api.ts 的 ProviderSettings。
 */
export async function buildProviders() {
  const record = auth.readAuth();
  const token = record?.access_token;
  if (!token) return { ok: false, error: "not_logged_in", providers: [] };

  const { models, stale, at } = await fetchCloudModelsWithCache(token);

  /*
   * baseUrl 必须跟着**选中的线路**走，不能写死主站。
   *
   * 以前写死 `${LINGXI_MAIN}/v1`：界面上「自动选线 / CMCC / 直连」点来点去
   * 都只是改了个显示，请求永远发去主站 —— 所以「切不过去」「根本不知道
   * 有没有走授权」。这里先探一轮拿到 active，再据此拼 baseUrl。
   */
  let active = LINGXI_MAIN;
  try {
    const status = await lingxiRefreshRoutes();
    active = String(status?.active || LINGXI_MAIN);
  } catch {
    /* 选线失败就用主站，别把模型列表整个搞挂 */
  }
  /* 主站以外就是节点：节点要求带 x-client-ip，否则回 40301 unknown-source */
  const isNode = active !== LINGXI_MAIN;
  const clientIp = lingxiClientIp();

  const baseUrl = `${active}/v1`;

  const providers = models.map((m) => ({
    id: `lingxi:${m.id}`,
    // 组名统一成「凌汐云端」，设置页会聚成一组只读托管模型
    name: "凌汐云端",
    baseUrl,
    model: m.id,
    displayName: m.name,
    protocol: "openai",
    apiKey: token,
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    inputModalities: m.supportsImage ? ["text", "image"] : ["text"],
    // 模型列表展示用：延迟 / 倍率 / 可用性（云端只读，设置页不可编辑）
    ttftMs: m.ttftMs,
    multiplier: m.multiplier,
    available: m.ok !== false,
    best: m.best === true,
    // 走节点时必须声明来源 IP，否则节点侧白名单过不去
    ...(isNode && clientIp ? { extraHeaders: { "x-client-ip": clientIp } } : {}),
  }));

  return {
    ok: true,
    providers,
    base: LINGXI_MAIN,
    // 实际生效的入口：界面据此显示「当前真正在用哪条线」
    active,
    node: isNode,
    count: providers.length,
    // 用缓存顶上时告诉调用方：列表可能不是最新的
    ...(stale ? { stale: true, cachedAt: at } : {}),
  };
}

// 直接运行：输出 JSON
if (process.argv[2] === "providers") {
  try {
    console.log(JSON.stringify(await buildProviders()));
  } catch (err) {
    console.log(JSON.stringify({ ok: false, error: String(err?.message ?? err), providers: [] }));
  }
}