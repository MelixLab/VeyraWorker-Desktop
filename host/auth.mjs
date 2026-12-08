/**
 * 凌汐账号（OAuth 2.0 + PKCE）。
 *
 * 移植自旧项目 host-core 里那套 loopback 流程，逻辑不变：
 *   1. 起一个 [::1] 随机端口的一次性 HTTP 服务器接授权码
 *   2. 系统浏览器打开站点授权页（客户端永远不碰密码）
 *   3. 回调拿到 code → 换 access_token / refresh_token → 落盘
 *
 * 为什么回调必须用 [::1] 而不是 127.0.0.1：站点的 WAF 防 SSRF 规则会拦
 * body 里的回环 IPv4，换令牌时的 redirect_uri 正好撞在枪口上。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { LINGXI_MAIN, lingxiOrigin } from "./lingxi-endpoints.mjs";
import { cloudBase, deviceHmacKey, oauthClientId } from "./cloud-config.mjs";

/* OAuth 固定走主站：授权跳转和换令牌的回调地址是登记好的，节点不参与。
   客户端 ID 不写死在源码里（仓库公开），运行时从本地配置读。 */
const SITE = LINGXI_MAIN;
const SCOPE = "profile agent";
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

/** OAuth 客户端 ID：延迟读取，缺配置时报错比写死一个假值好排查 */
function clientId() {
  return oauthClientId();
}

const authFile = path.join(process.env.APPDATA ?? os.homedir(), "Veyra", "auth.json");

/* ----------------------------- 令牌存储 ----------------------------- */

export function readAuth() {
  try {
    const raw = fs.readFileSync(authFile, "utf8");
    const data = JSON.parse(raw);
    if (data && typeof data.access_token === "string") return data;
  } catch {
    /* 没登录过 */
  }
  return null;
}

function writeAuth(data) {
  fs.mkdirSync(path.dirname(authFile), { recursive: true });
  fs.writeFileSync(authFile, JSON.stringify(data, null, 2), "utf8");
}

export function clearAuth() {
  try {
    fs.rmSync(authFile, { force: true });
  } catch {
    /* 本来就没有 */
  }
}

/* ----------------------------- 网络工具 ----------------------------- */

async function siteJson(url, init = {}, timeoutMs = 20_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      signal: ctrl.signal,
      headers: {
        /* 站点 WAF 会拦非浏览器 UA */
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        accept: "application/json",
        ...(init.headers ?? {}),
      },
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 用系统默认浏览器打开授权页。
 *
 * 照旧项目踩坑后的写法：Windows 上直接把 URL 当 argv 传给浏览器 exe ——
 * 不过 cmd、不过 shell，`&` 就是普通字符，从根上杜绝授权链接被截断
 * （`cmd /c start` 会把未加引号的 `&` 当命令分隔符，加引号在不同 URL 下也不稳）。
 */
let cachedBrowserExe;
function defaultBrowserExe() {
  if (process.platform !== "win32") return null;
  if (cachedBrowserExe !== undefined) return cachedBrowserExe;
  cachedBrowserExe = null;
  try {
    const out = execFileSync(
      "reg",
      [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice",
        "/v",
        "Progid",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
    );
    const m = out.match(/Progid\s+REG_SZ\s+(\S+)/i);
    if (!m) return cachedBrowserExe;
    const cmd = execFileSync(
      "reg",
      ["query", `HKCR\\${m[1].trim()}\\shell\\open\\command`, "/ve"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
    );
    /* 形如 "C:\...\msedge.exe" --single-argument %1 */
    const quoted = cmd.match(/"([^"]+\.exe)"/i);
    if (quoted) cachedBrowserExe = quoted[1];
    else {
      const bare = cmd.match(/([A-Za-z]:\\[^\s"]+\.exe)/i);
      cachedBrowserExe = bare ? bare[1] : null;
    }
  } catch {
    cachedBrowserExe = null;
  }
  return cachedBrowserExe;
}

function spawnDetached(file, args, verbatim = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      stdio: "ignore",
      detached: true,
      ...(verbatim ? { windowsVerbatimArguments: true } : {}),
    });
    child.on("error", reject);
    child.on("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

function openBrowser(url) {
  if (process.platform !== "win32") {
    const [file, args] =
      process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
    return spawnDetached(file, args);
  }

  const fromReg = defaultBrowserExe();
  const candidates = [
    ...(fromReg ? [{ file: fromReg, args: [url] }] : []),
    { file: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", args: [url] },
    { file: "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe", args: [url] },
    ...(process.env.LOCALAPPDATA
      ? [
          {
            file: `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
            args: [url],
          },
        ]
      : []),
    { file: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", args: [url] },
    { file: "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe", args: [url] },
    /* 全都找不到才退回 cmd：引号 + verbatim，至少别再被 & 截断 */
    {
      file: process.env.ComSpec || "cmd.exe",
      args: ["/c", "start", "", `"${url}"`],
      verbatim: true,
    },
  ];

  return new Promise((resolve, reject) => {
    let i = 0;
    const next = () => {
      if (i >= candidates.length) {
        reject(new Error(`无法自动打开浏览器，请手动复制此链接完成授权：\n${url}`));
        return;
      }
      const c = candidates[i++];
      spawnDetached(c.file, c.args, c.verbatim).then(resolve, next);
    };
    next();
  });
}

/* ------------------------------ 登录 ------------------------------ */

function pkce() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function waitForCode(server, expectedState) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("登录超时")), LOGIN_TIMEOUT_MS);
    server.on("request", (req, res) => {
      const u = new URL(req.url ?? "/", "http://localhost");
      if (u.pathname !== "/callback") {
        res.writeHead(404).end();
        return;
      }
      const code = u.searchParams.get("code");
      const state = u.searchParams.get("state");
      const err = u.searchParams.get("error");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        err
          ? "<h2>授权被拒绝</h2><p>可以关掉这个页面了。</p>"
          : "<h2>登录成功</h2><p>可以关掉这个页面，回到 Veyra。</p>"
      );
      clearTimeout(timer);
      if (err) reject(new Error(`授权被拒绝：${err}`));
      else if (!code) reject(new Error("回调里没有授权码"));
      else if (state !== expectedState) reject(new Error("state 校验失败，请重试"));
      else resolve(code);
    });
  });
}

export async function login() {
  const { verifier, challenge } = pkce();
  const state = crypto.randomBytes(16).toString("base64url");

  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "::1", resolve);
  });
  const port = server.address().port;
  const redirectUri = `http://[::1]:${port}/callback`;

  const codePromise = waitForCode(server, state);

  const url = new URL("/oauth/authorize", SITE);
  url.searchParams.set("client_id", clientId());
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", SCOPE);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");

  openBrowser(url.toString());

  let code;
  try {
    code = await codePromise;
  } finally {
    setTimeout(() => server.close(), 300);
  }

  const res = await siteJson(
    `${SITE}/oauth/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId(),
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    },
    30_000
  );

  if (!res.ok || !res.data?.access_token) {
    throw new Error(res.data?.error_description || res.data?.error || "换取令牌失败");
  }

  const auth = {
    access_token: res.data.access_token,
    refresh_token: res.data.refresh_token ?? null,
    expires_at: Date.now() + Number(res.data.expires_in ?? 3600) * 1000,
    obtained_at: Date.now(),
    user: null,
  };
  /* 用户资料走 /oauth/userinfo：头像、昵称、等级、VIP 都在这里 */
  auth.user = await userinfo(auth.access_token);
  writeAuth(auth);
  return auth;
}

async function refresh(auth) {
  if (!auth?.refresh_token) throw new Error("登录已过期，请重新登录");
  const res = await siteJson(
    `${SITE}/oauth/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: auth.refresh_token,
        client_id: clientId(),
      }).toString(),
    },
    30_000
  );
  if (!res.ok || !res.data?.access_token) {
    clearAuth();
    throw new Error("登录已过期，请重新登录");
  }
  const next = {
    access_token: res.data.access_token,
    refresh_token: res.data.refresh_token ?? auth.refresh_token,
    expires_at: Date.now() + Number(res.data.expires_in ?? 3600) * 1000,
    obtained_at: Date.now(),
  };
  writeAuth(next);
  return next;
}

/** 拿一个可用的 access_token：过期就自动刷新 */
export async function token() {
  let auth = readAuth();
  if (!auth) return null;
  if (auth.expires_at && auth.expires_at - Date.now() < 60_000) {
    auth = await refresh(auth);
  }
  return auth.access_token;
}

/* ------------------------------ 账户 ------------------------------ */

/** 用户资料（头像 / 昵称 / 等级）。失败不挡登录。 */
/** 用户资料（昵称 / 头像 / 等级 / VIP）：走 /oauth/userinfo */
export async function profile(t) {
  const accessToken = t ?? (await token());
  if (!accessToken) return null;
  return userinfo(accessToken);
}

async function userinfo(t) {
  try {
    const res = await siteJson(`${SITE}/oauth/userinfo`, {
      headers: { authorization: `Bearer ${t}` },
    });
    if (!res.ok || !res.data) return null;
    const u = res.data;
    const avatar = typeof u.avatar === "string" ? u.avatar : null;
    return {
      sub: String(u.sub ?? ""),
      username: u.username ?? u.preferred_username ?? "",
      nickname: u.nickname ?? u.name ?? u.username ?? "",
      /* 站点存的是相对路径（/static/uploads/xxx.webp），补成绝对地址 */
      avatar: avatar ? (avatar.startsWith("http") ? avatar : `${SITE}${avatar}`) : null,
      level: Number(u.level ?? 0),
      vip: Boolean(u.vip),
    };
  } catch {
    return null;
  }
}

/** 账户信息：额度、模型、档位。带副作用（会触发自动兑换），别轮询。 */
export async function me() {
  const t = await token();
  if (!t) throw new Error("未登录");
  /* 账户接口固定走主站：节点对 /api/v1/agent/* 一律回「请改用主站访问」
     （旧项目踩过的坑，写在这里免得再犯） */
  const res = await siteJson(`${SITE}/api/v1/agent/me`, {
    headers: { authorization: `Bearer ${t}` },
  });
  if (!res.ok) {
    const msg = res.data?.message || `账户信息请求失败（${res.status}）`;
    /* 这里不主动清令牌：401 也可能来自 WAF / 代理，误删会让用户莫名其妙退出。
       真正失效时 refresh 会失败并清理。 */
    throw new Error(msg);
  }
  return res.data?.data ?? res.data;
}

/* --------------------------- 公告（公开接口） --------------------------- */

/** 拉取启用中的公告；失败静默返回 []，不挡主流程 */
export async function announcements() {
  try {
    const t = await token();
    const res = await siteJson(`${SITE}/api/v1/announcements`, t ? { headers: { authorization: `Bearer ${t}` } } : {});
    if (!res.ok) return [];
    const items = res.data?.data?.items;
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

/* --------------------------- 每日签到（设备码防刷） --------------------------- */

/* 与服务端 config.deviceHmacKey 同一把密钥（生产用环境变量覆盖，两边必须一致） */
/* 设备码密钥来自本地配置（不进仓库）：写死等于把签到防刷算法公开 */
function deviceKey() {
  return deviceHmacKey();
}

function shortHash(text) {
  const normalized = String(text ?? "").trim().toLowerCase();
  if (!normalized) return "";
  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 12);
}

function runPowershell(script) {
  try {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      timeout: 8000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim();
  } catch {
    return "";
  }
}

/** 主板 UUID：wmic csproduct get uuid 的 PowerShell 等价物 */
function machineUuid() {
  return runPowershell("(Get-CimInstance Win32_ComputerSystemProduct).UUID");
}

/** 固定选一块物理网卡 MAC，规范化成 12 位小写 hex（去掉冒号） */
function machineMac() {
  try {
    const ifaces = os.networkInterfaces();
    for (const list of Object.values(ifaces)) {
      for (const item of list ?? []) {
        if (item.internal) continue;
        const mac = String(item.mac ?? "").replace(/:/g, "").toLowerCase();
        if (/^[0-9a-f]{12}$/.test(mac) && mac !== "000000000000") return mac;
      }
    }
  } catch {
    /* 拿不到就不参与指纹 */
  }
  return "";
}

/** 系统盘对应物理磁盘序列号（SHA-256 前 12 位由 shortHash 处理，这里取原始值） */
function diskSerial() {
  /* 优先取系统盘（磁盘 0 通常是它）；没有就退到第一个非空序列号 */
  const prim = runPowershell(
    "(Get-CimInstance Win32_DiskDrive | Where-Object { $_.Index -eq 0 } | Select-Object -First 1).SerialNumber"
  );
  if (prim) return prim;
  return runPowershell(
    "(Get-CimInstance Win32_DiskDrive | Where-Object { $_.SerialNumber } | Select-Object -First 1).SerialNumber"
  );
}

/**
 * 生成签到用的设备码（与服务端 services/signin.ts 的协议对齐）：
 *   S = v1|machine_uuid|mac_hash|disk_hash|hostname
 *   D = "LXDC-" + base64url(HMAC-SHA256(DEVICE_HMAC_KEY, S))
 */
export async function deviceFingerprint() {
  const uuid = machineUuid();
  const mac = machineMac();
  const disk = diskSerial();
  const hostname = os.hostname().trim().toLowerCase();
  // 字段用竖线分隔、全部小写；机器 UUID 缺失则回退到网卡哈希，保证串的唯一性
  const uuidPart = uuid || "no-uuid";
  const S = ["v1", uuidPart, shortHash(mac), shortHash(disk), hostname].join("|");
  const sig = crypto.createHmac("sha256", deviceKey()).update(S, "utf8").digest("base64url").replace(/=+$/, "");
  return { deviceCode: `LXDC-${sig}`, fingerprint: S };
}

/** 今日签到状态：{ signedToday, credits(单日奖励), nextAt(下次可签时间戳) } */
export async function signinStatus() {
  const t = await token();
  if (!t) throw new Error("未登录");
  const res = await siteJson(`${SITE}/api/v1/agent/signin/status`, {
    headers: { authorization: `Bearer ${t}` },
  });
  if (!res.ok) {
    throw new Error(res.data?.message || `签到状态请求失败（${res.status}）`);
  }
  return res.data?.data ?? null;
}

/** 执行签到：{ credits(余额), granted(本次奖励), nextAt }。防刷 429 / 已签 400 都带 message 抛出 */
export async function signin() {
  const t = await token();
  if (!t) throw new Error("未登录");
  const { deviceCode, fingerprint } = await deviceFingerprint();
  const res = await siteJson(
    `${SITE}/api/v1/agent/signin`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${t}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ deviceCode, fingerprint }),
    },
    20_000
  );
  if (!res.ok) {
    const err = new Error(res.data?.message || `签到失败（${res.status}）`);
    err.status = res.status;
    throw err;
  }
  return res.data?.data ?? null;
}

/** 映射成 OpenAI 的 /v1/models 结构，让界面直接能用 */
export async function models() {
  const info = await me();
  const list = Array.isArray(info?.models) ? info.models : [];
  const now = Math.floor(Date.now() / 1000);

  const data = [];
  for (const m of list) {
    if (!m || typeof m !== "object") continue;
    /* 服务端是 camelCase，但也有可能是 snake_case，两种都吃 */
    const id = m.modelId ?? m.model_id ?? (typeof m.id === "string" ? m.id : null);
    if (!id || typeof id !== "string") continue;
    /* auto:xxx 是档位虚拟 id，不算普通模型 */
    if (id.startsWith("auto:")) continue;
    /* embedding / 非对话模型不进聊天选择器 */
    if (m.kind && m.kind !== "chat") continue;
    if (m.enabled === false) continue;

    /* input_modalities 决定输入框的图片 / 音频按钮显不显示：
       少了它，界面认为所有模型都只能收文字，图片按钮永远不亮 */
    const inputs = ["text"];
    if (m.vision) inputs.push("image");
    if (m.audio || m.supportsAudio) inputs.push("audio");
    if (m.video) inputs.push("video");

    data.push({
      id,
      object: "model",
      architecture: { input_modalities: inputs },
      /* 界面会直接读 status.value 判断"已加载"，缺了它整份列表都会抛错 */
      status: { value: "loaded" },
      created: now,
      owned_by: "lingxi",
      name: m.name ?? id,
      /* 界面按 OpenAI 的 context_length 读；context_window 是云端原名，两个都给 */
      context_length: Number(m.contextWindow ?? m.context_window ?? 0) || undefined,
      context_window: Number(m.contextWindow ?? m.context_window ?? 0) || undefined,
      vision: m.vision ?? null,
      multiplier: Number(m.multiplier ?? 0),
      ttft_ms: Number(m.ttftMs ?? m.ttft_ms ?? 0) || null,
      best: Boolean(m.best),
    });
  }

  /* 界面把 details 当"显示用的元数据"读：名字、倍率、能力都从这里取。
     少了它，选择器只能显示 model id。 */
  const models = data.map((m) => ({
    name: m.name,
    model: m.id,
    /* 旧版的写法：0 倍率显示「免费」，其余直接给 ×1.5，不写「倍率」两个字 */
    description: m.multiplier === 0 ? "免费" : m.multiplier ? `×${m.multiplier}` : "",
    capabilities: m.vision ? ["vision"] : [],
  }));

  return { object: "list", data, models };
}

export async function status() {
  const auth = readAuth();
  if (!auth) return { loggedIn: false };

  /* 只要令牌还在，登录态就是"在"的 —— /agent/me 是拉额度用的，
     它失败（网络抖动、WAF、超时）不该把用户踢回登录页。
     额度用上次缓存的值先顶着，拿到新值再覆盖回去。
     coins（小鱼干）已经下线，不再下发，界面只显示积分。 */
  const snapshot = {
    loggedIn: true,
    user: auth.user ?? null,
    credits: Number(auth.credits ?? 0),
    best: auth.best ?? null,
    /* 额度包（旧项目 AI平台新增功能API文档.md 第 6 节）：
       { active, planKey, planName, rollHours,
         hourly:{remainingPercent,resetAt,unlimited}, weekly:{…}, expiresAt, exhausted }
       界面拿它画头像外环：左半环 = 滚动窗口，右半环 = 周窗口。 */
    quota: auth.quota ?? null,
  };

  try {
    const info = await me();
    snapshot.credits = Number(info?.credits ?? 0);
    snapshot.best = typeof info?.best === "string" ? info.best : null;
    /* 站点没开额度包 / 接口没下发时保留上次快照，别把环画成 0 */
    if (info?.quota && typeof info.quota === "object") snapshot.quota = info.quota;
    /* 资料每次重拉：只在 user 缺失时补写的话，站上换了头像 / 昵称，
       本地会一直用旧快照（avatar 为 null 时界面只能退成占位图标）。 */
    snapshot.user = (await userinfo(await token())) ?? snapshot.user;
    /* 回写缓存，下次冷启动能立刻显示额度 */
    writeAuth({
      ...auth,
      credits: snapshot.credits,
      best: snapshot.best,
      user: snapshot.user,
      quota: snapshot.quota,
    });
  } catch (err) {
    snapshot.stale = true;
    snapshot.error = err instanceof Error ? err.message : String(err);
  }

  return snapshot;
}