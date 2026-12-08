import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cloudBase } from "./cloud-config.mjs";
import { dirname } from "node:path";

const LINGXI_MAIN = cloudBase();
const PROBE_TIMEOUT_MS = 4e3;
const LIST_TIMEOUT_MS = 6e3;
/*
 * 选线参数（改过的三个数，每个都对应一次「用户被卡住」）：
 *
 * PICK_TTL 10min → 120s：节点挂了要能尽快发现，但也别每秒探活。
 * MAX_FAILURES 2 → 3：**先在同一节点上重试**，别一次抖动就换线。
 * BLACKLIST 5min → 60s：以前一个节点被拉黑 5 分钟，这 5 分钟里主站是唯一
 *   可用目标，于是「永远停主站」—— 现在 1 分钟后就能重新参选。
 */
const PICK_TTL_MS = 120_000;
const MAX_FAILURES = 3;
const BLACKLIST_MS = 60_000;
/**
 * 粘性阈值：新节点要比当前节点快 30% 以上才换。
 *
 * 没有它，两个节点 30ms / 33ms 的抖动会让 active 每轮探测都变一次，
 * 表现就是「用着用着忽然换了条线，会话像断了重来」。
 */
const STICKY_MARGIN = 0.3;
const state = {
  active: LINGXI_MAIN,
  main: LINGXI_MAIN,
  candidates: [],
  pickedAt: 0,
  publicIp: "",
  /* 上一轮真正发出去的入口（可能因为授权/连接失败回落主站） */
  lastUsed: "",
  lastUsedAt: 0,
  /* 探得到但被节点拒绝的（40301）：需要用户回主站切换一次 */
  blocked: [],
};
const strikes = /* @__PURE__ */ new Map();
const nodeIds = /* @__PURE__ */ new Map();
/* 手动指定的节点：落盘保存，重启后继续用（null = 自动选线） */
let pinned = loadPinned();
/* 手动添加的节点：跟 pin 存在同一个文件里，重启后还在 */
let customNodes = loadCustomNodes();
function routeFile() {
  return `${process.env.APPDATA || process.env.HOME || "."}\\Veyra\\route.json`;
}
function loadPinned() {
  try {
    const raw = JSON.parse(readFileSync(routeFile(), "utf8"));
    const origin = typeof raw?.origin === "string" ? raw.origin : "";
    /* 主站不作为「固定节点」：自动选线本身就包含「没有节点时用主站」。
       历史版本会把主站写进 origin，导致用户明明有 30ms 的节点却永远走
       1100ms 的主站，而且再也回不来 —— 这里直接当成自动选线。 */
    if (!origin || origin === LINGXI_MAIN) return null;
    return origin;
  } catch {
    return null;
  }
}
/**
 * 探测结果落盘。
 *
 * host/*.mjs 每次调用都是**全新的 node 进程**，模块级的 state 一律清空。
 * 不落盘的话：candidates 永远是空数组 → pin 任何节点都报「未知节点」；
 * publicIp / nodeIds 也是空的 → ensureNodeGrant 直接返回 false，节点授权
 * 永远走不通。表现就是「切不过去 / 不知道有没有走授权」。
 */
let cacheLoaded = false;
function loadCache() {
  if (cacheLoaded) return;
  cacheLoaded = true;
  let c = null;
  try {
    c = JSON.parse(readFileSync(routeFile(), "utf8"))?.cache ?? null;
  } catch {
    return;
  }
  if (!c || typeof c !== "object") return;

  if (Array.isArray(c.candidates)) {
    state.candidates = c.candidates.filter(
      (x) => x && typeof x.origin === "string" && /^https?:\/\//i.test(x.origin),
    );
  }
  if (typeof c.publicIp === "string") state.publicIp = c.publicIp;
  if (typeof c.active === "string" && c.active) state.active = c.active;
  if (Number(c.pickedAt)) state.pickedAt = Number(c.pickedAt);
  if (typeof c.lastUsed === "string") state.lastUsed = c.lastUsed;
  if (Number(c.lastUsedAt)) state.lastUsedAt = Number(c.lastUsedAt);
  if (Array.isArray(c.blocked)) state.blocked = c.blocked;
  if (c.nodeIds && typeof c.nodeIds === "object") {
    for (const [origin, id] of Object.entries(c.nodeIds)) {
      const n = Number(id);
      if (n) nodeIds.set(origin, n);
    }
  }
  /* 手动固定优先于缓存里的 active：pin 是用户的明确选择，不能被上一次
     自动选线的结果盖掉（否则重启后又「自己跑回别的节点」）。 */
  if (pinned) state.active = pinned;
}
/* 恢复上一次探测结果（候选列表 / 公网 IP / 节点 id），新进程不至于一片空白 */
loadCache();
function loadCustomNodes() {
  try {
    const raw = JSON.parse(readFileSync(routeFile(), "utf8"));
    const rows = Array.isArray(raw?.nodes) ? raw.nodes : [];
    const out = [];
    for (const row of rows) {
      const origin = stripSlash(String(row?.origin ?? ""));
      if (!/^https?:\/\//i.test(origin)) continue;
      if (out.some((n) => n.origin === origin)) continue;
      out.push({ name: String(row?.name ?? origin), origin, id: 0 });
    }
    return out;
  } catch {
    return [];
  }
}
function saveRouteFile() {
  try {
    mkdirSync(dirname(routeFile()), { recursive: true });
    writeFileSync(
      routeFile(),
      JSON.stringify(
        {
          origin: pinned,
          nodes: customNodes.map(({ name, origin }) => ({ name, origin })),
          // 探测结果一起落盘：下次新进程启动时能直接拿到候选列表和公网 IP
          cache: {
            candidates: state.candidates,
            active: state.active,
            publicIp: state.publicIp,
            pickedAt: state.pickedAt,
            lastUsed: state.lastUsed,
            lastUsedAt: state.lastUsedAt,
            blocked: state.blocked,
            nodeIds: Object.fromEntries(nodeIds),
            at: Date.now(),
          },
        },
        null,
        2
      ),
      "utf8"
    );
  } catch {
    /* 写不进去就算了，本次会话内仍然生效 */
  }
}
function savePinned(origin) {
  pinned = origin;
  saveRouteFile();
}
/** 探测/切换后统一落盘：新进程要靠它拿到候选列表、公网 IP、节点 id。 */
function persistState() {
  saveRouteFile();
}
/**
 * 加一个自定义节点：直接填凌汐的地址（节点域名 / 反代入口）就行。
 * 加完立刻重探一轮，探得到的就能在列表里点「使用此节点」。
 */
async function addLingxiNode(origin, name) {
  const target = stripSlash(String(origin ?? "").trim());

  if (!/^https?:\/\//i.test(target)) {
    throw new Error("节点地址要以 http:// 或 https:// 开头");
  }
  if (originOf(target) !== target) {
    throw new Error("只填地址本身，不要带路径");
  }
  if (target === LINGXI_MAIN) throw new Error("主站已经在列表里了");
  if (customNodes.some((n) => n.origin === target)) throw new Error("这个节点已经加过了");

  customNodes.push({ name: String(name ?? "").trim() || target, origin: target, id: 0 });
  saveRouteFile();

  return lingxiRefreshRoutes(true);
}
/** 移除一个自定义节点；如果正 pin 在它上面，顺手回到自动选线。 */
async function removeLingxiNode(origin) {
  const target = stripSlash(String(origin ?? "").trim());
  const before = customNodes.length;

  customNodes = customNodes.filter((n) => n.origin !== target);

  if (customNodes.length === before) return lingxiRouteStatus();

  if (pinned === target) pinned = null;

  saveRouteFile();
  clearNodeGrant();

  return lingxiRefreshRoutes(true);
}
function pinLingxiNode(origin) {
  if (!origin || origin === "auto" || origin === LINGXI_MAIN) {
    pinned = null;
    savePinned(null);
    state.pickedAt = 0;
    clearNodeGrant();
    return lingxiRefreshRoutes(true);
  }
  /*
   * 校验不能只看内存里的 candidates：host/*.mjs 每次都是新进程，模块级
   * state 是空的，于是「点哪个节点都报未知节点」。这里先探一轮把候选补齐，
   * 再判断；探不到但确实是用户加过的自定义节点/已知候选，也允许 pin。
   */
  const known = () =>
    state.candidates.some((c) => c.origin === origin) ||
    isCustomNode(origin) ||
    origin === LINGXI_MAIN;

  if (!known()) {
    return (async () => {
      try {
        await lingxiRefreshRoutes(true);
      } catch {
        /* 探测失败就用下面的兜底判断 */
      }
      if (!known()) throw new Error("\u672A\u77E5\u8282\u70B9\uFF1A" + origin);
      pinned = origin;
      savePinned(origin);
      state.active = origin;
      state.pickedAt = Date.now();
      clearNodeGrant();
      return lingxiRouteStatus();
    })();
  }

  pinned = origin;
  savePinned(origin);
  state.active = origin;
  state.pickedAt = Date.now();
  clearNodeGrant();
  return lingxiRouteStatus();
}
let grant = null;
const GRANT_TTL_MS = 30 * 6e4;
let grantFailUntil = 0;
let refreshing = null;
let timer = null;
function stripSlash(s) {
  return String(s ?? "").replace(/\/+$/, "");
}
function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}
function lingxiOrigin() {
  return state.active || LINGXI_MAIN;
}
function lingxiClientIp() {
  return state.publicIp;
}
function clearNodeGrant() {
  grant = null;
}
async function ensureNodeGrant(token) {
  const origin = lingxiOrigin();
  if (origin === LINGXI_MAIN) return true;
  /* 手动加的节点没有网关 id，也就没有 handoff 可走 —— 它要么本来就能直连，
     要么会自己回 403/连不上，让请求去试一次比直接改走主站诚实得多。 */
  if (isCustomNode(origin)) return true;
  const ip = state.publicIp;
  if (!ip || !token) return false;
  if (grant && grant.origin === origin && grant.ip === ip && Date.now() - grant.at < GRANT_TTL_MS) {
    return true;
  }
  /* 失败冷却 5min → 20s：以前授权失败一次就 5 分钟内不再尝试，
     这 5 分钟里所有请求都被迫改走主站，用户看到的就是「一直很慢、停在主站」。 */
  if (Date.now() < grantFailUntil) return false;
  const nodeId = nodeIds.get(origin);
  if (!nodeId) return false;
  const ua = "VeyraWorker/1.0";
  try {
    const hs = await fetch(`${LINGXI_MAIN}/api/v1/gateway/handoff`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "user-agent": ua
      },
      body: JSON.stringify({ nodeId }),
      /* 主站可能整个下线：别让 handoff 把发消息卡满 10 秒，拿不到就直连节点 */
      signal: AbortSignal.timeout(4e3)
    });
    const hj = await hs.json().catch(() => null);
    const url = hj?.data?.url ?? "";
    if (!hs.ok || !url) {
      state.lastError = `\u7533\u8BF7\u5207\u6362\u8282\u70B9\u5931\u8D25\uFF1A${hj?.message ?? hs.status}`;
      grantFailUntil = Date.now() + 5 * 6e4;
      return false;
    }
    let ticket = "";
    try {
      ticket = new URL(url).searchParams.get("lx_ticket") ?? "";
    } catch {
      ticket = "";
    }
    if (!ticket) {
      state.lastError = "\u7533\u8BF7\u5207\u6362\u8282\u70B9\u5931\u8D25\uFF1A\u6CA1\u62FF\u5230\u7968\u636E";
      grantFailUntil = Date.now() + 5 * 6e4;
      return false;
    }
    const rd = await fetch(`${origin}/api/v1/gateway/redeem`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-client-ip": ip,
        "user-agent": ua
      },
      body: JSON.stringify({ ticket }),
      signal: AbortSignal.timeout(1e4)
    });
    if (!rd.ok) {
      const body = await rd.text().catch(() => "");
      state.lastError = `\u8282\u70B9\u5151\u6362\u7968\u636E\u5931\u8D25\uFF08${rd.status}\uFF09\uFF1A${body.slice(0, 160)}`;
      grantFailUntil = Date.now() + 5 * 6e4;
      return false;
    }
    await rd.text().catch(() => "");
    grant = { origin, ip, at: Date.now() };
    process.stdout.write(`[route] \u5DF2\u5728 ${origin} \u4E0A\u5B8C\u6210\u5207\u6362\uFF08${ip}\uFF09
`);
    return true;
  } catch (err) {
    state.lastError = `\u5207\u6362\u8282\u70B9\u5931\u8D25\uFF1A${err instanceof Error ? err.message : String(err)}`;
    grantFailUntil = Date.now() + 5 * 6e4;
    return false;
  }
}
function lingxiRouteStatus() {
  return {
    ...state,
    pinned,
    auto: !pinned,
    candidates: state.candidates.map((c) => ({ ...c }))
  };
}
function rewriteLingxiUrl(url) {
  const raw = String(url ?? "");
  if (!raw) return raw;
  const active = lingxiOrigin();
  if (active === LINGXI_MAIN) return raw;
  if (!raw.startsWith(LINGXI_MAIN)) return raw;
  return `${active}${raw.slice(LINGXI_MAIN.length)}`;
}
function isNodeOrigin(url) {
  const o = originOf(url);
  if (!o || o === LINGXI_MAIN) return false;

  /* 主站挂掉时 fetchNodes 拿不到列表，候选会暂时变空；手加的和手动 pin 的
     节点仍然算「节点」，否则回落判断、x-client-ip 这些全会失效。 */
  return o === pinned || isCustomNode(o) || state.candidates.some((c) => c.origin === o);
}
function isCustomNode(origin) {
  const o = originOf(origin);
  return Boolean(o) && customNodes.some((n) => n.origin === o);
}
/** 记下这一轮请求**实际**发去了哪里，界面据此判断有没有偷偷回落主站。 */
function lingxiNoteRouteUsed(origin) {
  state.lastUsed = originOf(origin) || LINGXI_MAIN;
  state.lastUsedAt = Date.now();
}
function toMainUrl(url) {
  const raw = String(url ?? "");
  const origin = originOf(raw);
  if (!origin || origin === LINGXI_MAIN) return raw;
  return `${LINGXI_MAIN}${raw.slice(origin.length)}`;
}
function lingxiNodeFailure(url, why = "") {
  const origin = originOf(url);
  if (!origin || origin === LINGXI_MAIN) return;
  if (!state.candidates.some((c) => c.origin === origin)) return;
  const rec = strikes.get(origin) ?? { count: 0, until: 0 };
  rec.count += 1;
  rec.until = Date.now() + BLACKLIST_MS;
  strikes.set(origin, rec);
  state.lastError = `${origin}：${why || "请求失败"}`;
  if (state.active !== origin) return;
  /*
   * 失败分级（**主站是最后手段**，用户明确要求：能不走主站就不走主站）：
   *
   *   第 1~2 次 —— 就在这个节点上重试：清掉授权凭据，下次请求重新走 handoff，
   *              节点本身可能只是 ticket 过期 / 瞬时 502。
   *   第 3 次   —— 换到**另一个节点**（alive 里 rtt 最低的），仍然不碰主站。
   *   全都失败 —— 才回落主站。
   *
   * 以前是「2 次就回主站」，而主站很慢，于是用户看到的是
   * 「用着用着突然变卡、消息半天不回」，而且一旦回主站就再也回不来。
   */
  if (rec.count < MAX_FAILURES) {
    clearNodeGrant();
    state.pickedAt = 0;
    process.stdout.write(`[route] 节点失败 ${rec.count}/${MAX_FAILURES} 次，同节点重试（重新授权）：${origin}
`);
    return;
  }

  /* 手动指定的节点：不切走，只是重新授权（用户选的就是它） */
  if (pinned === origin) {
    clearNodeGrant();
    state.pickedAt = 0;
    process.stdout.write(`[route] 手动指定的节点连续失败 ${rec.count} 次，保持该节点并重新授权：${origin}
`);
    return;
  }

  const alt = state.candidates
    .filter((c) => c.origin !== origin && c.origin !== LINGXI_MAIN && c.ok && !blacklisted(c.origin))
    .sort((a, b) => (a.rtt ?? 1e9) - (b.rtt ?? 1e9))[0];

  if (alt) {
    state.active = alt.origin;
    state.pickedAt = 0;
    clearNodeGrant();
    process.stdout.write(`[route] 节点 ${origin} 连续失败 ${rec.count} 次，改走备用节点：${alt.origin}
`);
    return;
  }

  state.active = LINGXI_MAIN;
  state.pickedAt = 0;
  clearNodeGrant();
  process.stdout.write(`[route] 所有节点都不可用，临时回落主站：${origin}
`);
}

/**
 * 一次成功请求：把该节点的失败计数清零。
 *
 * 没有这个，strikes 只会累加不会回落 —— 一个节点只要历史上失败过 3 次，
 * 之后每次探测都被当成"坏的"，最后所有节点都被判死，只剩主站可用。
 */
function lingxiNodeSuccess(url) {
  const origin = originOf(url);
  if (!origin || origin === LINGXI_MAIN) return;
  const rec = strikes.get(origin);
  if (!rec) return;
  if (rec.count === 0) return;
  strikes.set(origin, { count: 0, until: 0 });
}
async function probe(origin, lenient = false) {
  const started = Date.now();
  try {
    /*
     * 节点靠 x-client-ip 认来源：不带这个头，主站下发的直连节点一律回
     *   40301 unknown-source（而且 body 里的 ip 是空字符串）
     * 以前这里没带，于是「用户明明在主站授权过了，客户端还是永远显示需授权」。
     */
    const headers = {
      "user-agent": "VeyraWorker/1.0",
      accept: "application/json",
    };
    const ip = state.publicIp;
    if (ip && origin !== LINGXI_MAIN) headers["x-client-ip"] = ip;

    const res = await fetch(`${origin}/api/v1/gateway/probe`, {
      method: "GET",
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    });

    /*
     * 关键：直连节点在「没授权」时**照样回 HTTP 200**，只是 body 里写
     *   { code: 40301, data: { reason: "unknown-source" | "not_whitelisted" } }
     * 只看 res.ok 就会把一个 20ms 的拒绝响应当成「最快的节点」，自动选线
     * 于是永远选中它 —— 用户看到的就是「切过去什么都出不来」。
     */
    const body = await res.text().catch(() => "");
    const reject = nodeRejection(body);
    if (reject) {
      return { rtt: null, ok: false, needGrant: true, reason: reject };
    }

    /*
     * 手动加的节点未必带网关的 /gateway/probe：只要能建立连接、回的是 4xx
     * 而不是 5xx，就说明这台机器活着，算它可达。主站下发的节点仍按 2xx 判。
     */
    if (!res.ok && !(lenient && res.status < 500)) {
      return { rtt: null, ok: false, needGrant: false, reason: `HTTP ${res.status}` };
    }
    return { rtt: Date.now() - started, ok: true, needGrant: false, reason: "" };
  } catch (err) {
    return {
      rtt: null,
      ok: false,
      needGrant: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * 节点拒绝服务的判定，返回给人看的原因（空串 = 没被拒）。
 *
 * 直连节点对「来源没登记」回 40301 / unknown-source，对「设备没授权」
 * 回 40301 / not_whitelisted。这类响应延迟极低（20~40ms），不识别的话
 * 自动选线必然把它当最优节点。**这两种都不是我们能自己修的** ——
 * 第三方 OAuth 令牌没网关权限（handoff 直接 403 OAUTH_SCOPE_DENIED），
 * 只能引导用户回主站切换一次。
 */
function nodeRejection(body) {
  const text = String(body ?? "");
  if (!text) return "";
  let code = 0;
  let reason = "";
  try {
    const j = JSON.parse(text);
    code = Number(j?.code ?? j?.data?.code ?? 0);
    reason = String(j?.data?.reason ?? "");
  } catch {
    if (/40301|not_whitelisted|unknown-source/i.test(text)) {
      return "节点要求在主站授权";
    }
    return "";
  }
  if (code !== 40301 && !reason) return "";
  if (reason === "unknown-source") return "节点无法识别本机来源，需在主站切换一次";
  if (reason === "not_whitelisted") return "该节点未授权本机，需在主站切换一次";
  if (code === 40301) return "节点要求在主站授权";
  return "";
}
async function fetchNodes() {
  try {
    const res = await fetch(`${LINGXI_MAIN}/api/v1/gateway/nodes`, {
      method: "GET",
      headers: { "user-agent": "VeyraWorker/1.0", accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS)
    });
    if (!res.ok) return [];
    const json = await res.json();
    const seenIp = String(json?.data?.current?.ip ?? "").trim();
    if (seenIp) state.publicIp = seenIp;
    const rows = Array.isArray(json?.data?.nodes) ? json.data.nodes : [];
    const out = [];
    for (const node of rows) {
      if (!node || node.enabled === false) continue;
      const origin = stripSlash(String(node.url ?? ""));
      if (!/^https?:\/\//i.test(origin)) continue;
      const dup = out.some((n) => n.origin === origin) || origin === LINGXI_MAIN;
      if (dup) continue;
      out.push({ name: String(node.name ?? origin), origin, id: Number(node.id) || 0 });
    }
    return out;
  } catch (err) {
    state.lastError = `\u8282\u70B9\u6E05\u5355\u83B7\u53D6\u5931\u8D25\uFF1A${err instanceof Error ? err.message : String(err)}`;
    return [];
  }
}
/**
 * 查主站那边「用户是否已经切换过节点」。
 *
 * 我们自己切不了：/api/v1/gateway/handoff 用第三方 OAuth 令牌直接回
 *   403 OAUTH_SCOPE_DENIED「第三方应用令牌只能访问 AI 接口与本人只读资料」
 * 所以只能引导用户去主站（网络状态浮层）切一次，这边轮询等它生效。
 *
 * /gateway/nodes 是公开接口（带 token 反而 403），返回里有：
 *   current.direct  —— 是否已经走直连
 *   current.nodeId  —— 当前节点 id（0 = 主站）
 *   granted         —— 本机是否已被授权
 *   current.ip      —— 主站看到的本机公网 IP
 */
async function fetchGatewayStatus() {
  try {
    const res = await fetch(`${LINGXI_MAIN}/api/v1/gateway/nodes`, {
      method: "GET",
      headers: { "user-agent": "VeyraWorker/1.0", accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const json = await res.json();
    const d = json?.data ?? {};
    const ip = String(d?.current?.ip ?? "").trim();
    if (ip) state.publicIp = ip;
    return {
      direct: Boolean(d?.current?.direct),
      nodeId: Number(d?.current?.nodeId ?? 0) || 0,
      via: String(d?.current?.via ?? ""),
      granted: Boolean(d?.granted),
      enabled: d?.enabled !== false,
      ip,
      nodeCount: Array.isArray(d?.nodes) ? d.nodes.length : 0,
    };
  } catch {
    return null;
  }
}

/**
 * 等用户在主站切好节点。
 *
 * 判定成功的条件（任一）：
 *   - granted === true（主站已把本机登记进白名单）
 *   - current.direct === true 且 nodeId > 0（用户已切到某个直连节点）
 * 另外再真实打一次节点 probe，确认节点不再回 40301 —— 只有这个才算真的通。
 */
async function waitForGatewaySwitch({ timeoutMs = 180_000, intervalMs = 3_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const target = String(process.env.VEYRA_SWITCH_NODE ?? "").trim();
  let last = null;

  while (Date.now() < deadline) {
    const gw = await fetchGatewayStatus();
    if (gw) last = gw;

    /*
     * 公网 IP 必须在 probe 之前拿到：节点靠 x-client-ip 认来源，没有它
     * 一律回 40301 unknown-source —— 用户明明授权过了也永远判定失败。
     */
    if (gw?.ip) state.publicIp = gw.ip;

    /* 主站说切好了还不够，得节点真的肯收我们的请求 */
    if (gw && (gw.granted || (gw.direct && gw.nodeId > 0))) {
      const nodes = await fetchNodes();
      const probeTargets = target
        ? nodes.filter((n) => n.origin === target)
        : nodes;
      for (const n of probeTargets.length ? probeTargets : nodes) {
        const r = await probe(n.origin, true);
        if (r.ok) {
          state.blocked = [];
          state.publicIp = gw.ip || state.publicIp;
          await lingxiRefreshRoutes(true);
          return { ok: true, granted: true, origin: n.origin, name: n.name, gateway: gw };
        }
      }
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }

  return { ok: false, granted: Boolean(last?.granted), gateway: last };
}

function blacklisted(origin) {
  const rec = strikes.get(origin);
  return Boolean(rec && rec.until > Date.now() && rec.count >= MAX_FAILURES);
}
function lingxiRefreshRoutes(force = false) {
  if (!force && state.pickedAt && Date.now() - state.pickedAt < PICK_TTL_MS) {
    return Promise.resolve(lingxiRouteStatus());
  }
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const fetched = await fetchNodes();
    /*
     * 公网 IP 是探测节点的前提：节点靠 x-client-ip 认来源，没这个头一律回
     * 40301 unknown-source。fetchNodes 里虽然会顺手记 IP，但主站抽风时它
     * 返回空数组、IP 也就没更新。这里单独兜一次，保证探测前 IP 是有的。
     */
    if (!state.publicIp) {
      const gw = await fetchGatewayStatus();
      if (gw?.ip) state.publicIp = gw.ip;
    }
    /*
     * 主站临时抽风（502 / 超时）时 fetchNodes 返回空数组，节点列表就会
     * 整个消失 —— 用户看到「切换一下节点就没了，点刷新又有了」。
     * 这里把上一次已知的节点并回来，只更新探测结果，不让列表凭空蒸发。
     */
    const remembered = (state.candidates ?? [])
      .filter((c) => c && c.origin && c.origin !== LINGXI_MAIN)
      .map((c) => ({ name: c.name, origin: c.origin, id: nodeIds.get(c.origin) || 0 }));
    const nodes = [...fetched, ...remembered, ...customNodes].filter(
      (node, index, all) =>
        node.origin !== LINGXI_MAIN &&
        /^https?:\/\//i.test(node.origin) &&
        all.findIndex((n) => n.origin === node.origin) === index
    );
    nodeIds.clear();
    for (const n of nodes) if (n.id) nodeIds.set(n.origin, n.id);
    const customOrigins = new Set(customNodes.map((n) => n.origin));
    const candidates = [
      { name: "\u4E3B\u7AD9", origin: LINGXI_MAIN, rtt: null, ok: false, custom: false },
      ...nodes.map((n) => ({
        name: n.name,
        origin: n.origin,
        rtt: null,
        ok: false,
        custom: customOrigins.has(n.origin)
      }))
    ];
    await Promise.all(
      candidates.map(async (c) => {
        if (c.origin !== LINGXI_MAIN && blacklisted(c.origin)) {
          c.ok = false;
          c.needGrant = true;
          c.reason = "连续失败，暂时跳过";
          return;
        }
        const r = await probe(c.origin, c.custom === true);
        c.rtt = r.rtt;
        c.ok = r.ok;
        c.needGrant = Boolean(r.needGrant);
        c.reason = r.reason || "";
      })
    );
    const alive = candidates.filter((c) => c.ok && c.rtt !== null);
    const nodesAlive = alive
      .filter((c) => c.origin !== LINGXI_MAIN)
      .sort((a, b) => (a.rtt ?? 1e9) - (b.rtt ?? 1e9));
    const best = nodesAlive[0];
    const current = candidates.find((c) => c.origin === state.active);

    /*
     * 节点全都「探得到但被拒」（40301 unknown-source / not_whitelisted）时，
     * 说明用户还没在主站切换过。这不是我们能修的 —— 第三方 OAuth 令牌没有
     * 网关权限（handoff 直接 403 OAUTH_SCOPE_DENIED）。此时**必须**标记出来，
     * 让界面弹窗引导用户去主站切一次，而不是傻乎乎地用 2000ms 的主站。
     */
    const blocked = candidates.filter(
      (c) => c.origin !== LINGXI_MAIN && !c.ok && c.needGrant
    );

    if (pinned) {
      /*
       * 手动指定优先，但**指定不等于瞎指**：如果用户 pin 的节点被节点侧
       * 拒绝（40301，需要回主站切换），继续把 active 挂在它身上只会让每次
       * 对话都失败。此时退回自动选线，让可用的节点顶上，同时把 blocked
       * 抛给界面引导用户去主站切一次。
       */
      const pinnedCandidate = candidates.find((c) => c.origin === pinned);
      const pinnedBlocked = pinnedCandidate && !pinnedCandidate.ok && pinnedCandidate.needGrant;
      if (pinnedBlocked) {
        state.active = best ? best.origin : LINGXI_MAIN;
      } else {
        state.active = pinned;
      }
    } else if (best) {
      /*
       * **主站不参与评选**：只要有任意一个节点活着，就绝不选主站。
       * 用户的站点主站很慢，节点才是正常速度 —— 「能不走主站就不走主站」。
       *
       * 粘性：当前节点还活着、且新候选没有明显更快（<30%）时，保持当前节点不动。
       * 否则 30ms/33ms 的抖动会让 active 每轮探测都换一次，会话像被掐断重来。
       */
      const currentOk = Boolean(current?.ok) && current.origin !== LINGXI_MAIN;
      const currentRtt = currentOk ? (current.rtt ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY;
      const clearlyBetter = best.rtt !== null && best.rtt < currentRtt * (1 - STICKY_MARGIN);

      state.active = currentOk && !clearlyBetter ? current.origin : best.origin;
    } else if (alive.some((c) => c.origin === LINGXI_MAIN)) {
      /* 所有节点都探不到，才用主站 */
      state.active = LINGXI_MAIN;
    } else {
      /* 连主站都探不到：保持原样，别在"全都坏"的时候乱改状态 */
      state.active = state.active || LINGXI_MAIN;
    }

    /* 需要用户去主站切换的节点（界面据此弹引导窗） */
    state.blocked = blocked.map((c) => ({
      name: c.name,
      origin: c.origin,
      reason: c.reason || "节点要求在主站授权",
    }));
    state.candidates = candidates;
    state.pickedAt = Date.now();
    /* 落盘：下次新进程（routes.mjs status/pin、cloud-providers.mjs 授权）
       才能拿到候选列表、公网 IP、节点 id，否则一切都要重新探测。 */
    persistState();
    const summary = candidates.map((c) => `${c.name}=${c.ok ? `${c.rtt}ms` : "\xD7"}`).join(" ");
    process.stdout.write(`[route] ${summary} \u2192 \u7528 ${state.active}
`);
    return lingxiRouteStatus();
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}
function startLingxiRouteWatch() {
  if (timer) return;
  void lingxiRefreshRoutes(true).catch(() => void 0);
  timer = setInterval(() => {
    void lingxiRefreshRoutes(true).catch(() => void 0);
  }, PICK_TTL_MS);
  timer.unref?.();
}
export {
  LINGXI_MAIN,
  addLingxiNode,
  clearNodeGrant,
  ensureNodeGrant,
  fetchGatewayStatus,
  isNodeOrigin,
  lingxiClientIp,
  lingxiNodeFailure,
  lingxiNodeSuccess,
  lingxiNoteRouteUsed,
  lingxiOrigin,
  lingxiRefreshRoutes,
  lingxiRouteStatus,
  pinLingxiNode,
  removeLingxiNode,
  rewriteLingxiUrl,
  startLingxiRouteWatch,
  toMainUrl,
  waitForGatewaySwitch
};