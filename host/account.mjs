/**
 * 账户操作桥：签到状态、签到、账户资料。
 *
 * 对齐旧项目 host/auth.mjs：
 *   GET  /api/v1/agent/signin/status -> { signedToday, credits, nextAt }
 *   POST /api/v1/agent/signin        -> { credits(余额), granted(本次奖励), nextAt }
 *
 * 用法：
 *   node host/account.mjs profile   # 账户资料（默认）
 *   node host/account.mjs signin    # 今日签到状态
 *   node host/account.mjs sign        # 执行签到
 */
import crypto from "node:crypto";
import os from "node:os";
import { execFileSync } from "node:child_process";

import * as auth from "./auth.mjs";
import { cloudBase, deviceHmacKey } from "./cloud-config.mjs";

const SITE = cloudBase();
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function request(path, token, init = {}, timeout = 20_000) {
  const res = await fetch(SITE + path, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      "user-agent": UA,
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data };
}

function token() {
  return auth.readAuth()?.access_token ?? "";
}

/** 账户资料：积分 / 昵称 / 头像 / 额度 */
async function profile() {
  const t = token();
  if (!t) return { ok: true, loggedIn: false };

  const out = {
    ok: true,
    loggedIn: true,
    credits: 0,
    nickname: "",
    avatar: "",
    level: 0,
    vip: false,
    quota: null,
  };

  try {
    const me = await request("/api/v1/agent/me", t);
    const data = me.data?.data ?? me.data;
    if (data && typeof data === "object") {
      if (data.credits != null) out.credits = Number(data.credits);
      if (data.quota && typeof data.quota === "object") out.quota = data.quota;
    }
  } catch (err) {
    out.creditsError = String(err?.message ?? err);
  }

  try {
    const info = await request("/oauth/userinfo", t);
    const data = info.data ?? {};
    out.nickname = data.nickname || data.preferred_username || "";
    out.level = Number(data.level ?? 0);
    out.vip = Boolean(data.vip);
    const avatar = String(data.avatar ?? "");
    out.avatar = avatar
      ? /^https?:\/\//i.test(avatar)
        ? avatar
        : SITE + avatar
      : "";
  } catch (err) {
    out.profileError = String(err?.message ?? err);
  }

  return out;
}

/** 今日签到状态 */
async function signinStatus() {
  const t = token();
  if (!t) return { ok: false, error: "not_logged_in" };
  const res = await request("/api/v1/agent/signin/status", t);
  if (!res.ok) return { ok: false, error: res.data?.message ?? `HTTP ${res.status}` };
  return { ok: true, ...(res.data?.data ?? {}) };
}

/** 执行签到：需要设备码（对齐旧项目 deviceFingerprint 的协议） */
async function signin() {
  const t = token();
  if (!t) return { ok: false, error: "not_logged_in" };

  const { deviceCode, fingerprint } = deviceFingerprint();
  const res = await request(
    "/api/v1/agent/signin",
    t,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceCode, fingerprint }),
    },
    20_000,
  );

  if (!res.ok) return { ok: false, error: res.data?.message ?? `HTTP ${res.status}` };
  return { ok: true, ...(res.data?.data ?? {}) };
}

// ---------------------------------------------------------------- 设备码
//
// 必须与旧版（E:\VeyraWorker\veyra\host\auth.mjs）以及云端
// server/src/services/signin.ts 三方一致，否则算出来的 deviceCode 云端不认，
// 会被当成伪造请求，返回一个「当前人数过多」之类的兜底错误。
//
//   S = v1|machine_uuid|mac_hash|disk_hash|hostname   （全小写，竖线分隔）
//   D = "LXDC-" + base64url(HMAC-SHA256(DEVICE_HMAC_KEY, S))

/* 设备码密钥来自本地配置（不进仓库） */
function deviceKey() {
  return deviceHmacKey();
}

/** 规范化后取 SHA-256 前 12 位；空值返回空串 */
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

/** 系统盘对应物理磁盘序列号 */
function diskSerial() {
  const prim = runPowershell(
    "(Get-CimInstance Win32_DiskDrive | Where-Object { $_.Index -eq 0 } | Select-Object -First 1).SerialNumber",
  );
  if (prim) return prim;
  return runPowershell(
    "(Get-CimInstance Win32_DiskDrive | Where-Object { $_.SerialNumber } | Select-Object -First 1).SerialNumber",
  );
}

export function deviceFingerprint() {
  const uuid = machineUuid();
  const mac = machineMac();
  const disk = diskSerial();
  const hostname = os.hostname().trim().toLowerCase();
  const S = ["v1", uuid || "no-uuid", shortHash(mac), shortHash(disk), hostname].join("|");
  const sig = crypto
    .createHmac("sha256", deviceKey())
    .update(S, "utf8")
    .digest("base64url")
    .replace(/=+$/, "");
  return { deviceCode: `LXDC-${sig}`, fingerprint: S };
}

// ---------------------------------------------------------------- 入口

const cmd = process.argv[2] ?? "profile";

const run = async () => {
  if (cmd === "profile") return profile();
  if (cmd === "signin") return signinStatus();
  if (cmd === "sign") return signin();
  return { ok: false, error: `unknown command: ${cmd}` };
};

run()
  .then((result) => console.log(JSON.stringify(result)))
  .catch((err) => console.log(JSON.stringify({ ok: false, error: String(err?.message ?? err) })));