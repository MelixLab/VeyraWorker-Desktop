// Packaged cloud configuration: runtime environment or per-user file only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CONFIG_FILE = path.join(
  process.env.APPDATA || os.homedir() || ".",
  "VeyraWorker",
  "cloud-config.json",
);

let cachedConfig = null;

function readConfigFile() {
  if (cachedConfig !== null) return cachedConfig;
  try {
    cachedConfig = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  } catch {
    cachedConfig = {};
  }
  return cachedConfig;
}

function pick(envKey, fileKey) {
  const fromEnv = process.env[envKey];
  if (typeof fromEnv === "string" && fromEnv.trim()) return fromEnv.trim();
  const fromFile = readConfigFile()[fileKey];
  if (typeof fromFile === "string" && fromFile.trim()) return fromFile.trim();
  return "";
}

function required(envKey, fileKey, what) {
  const value = pick(envKey, fileKey);
  if (!value) {
    throw new Error(
      `缺少云端配置 ${what}：请在 ${CONFIG_FILE} 里补上 "${fileKey}"，或设置环境变量 ${envKey}`,
    );
  }
  return value;
}

/** 主站地址，末尾不带斜杠 */
export function cloudBase() {
  return required("VEYRA_CLOUD_BASE", "base", "主站地址").replace(/\/+$/, "");
}

/** OAuth 客户端 ID */
export function oauthClientId() {
  return required("VEYRA_OAUTH_CLIENT_ID", "clientId", "OAuth 客户端 ID");
}

/** 设备码 HMAC 密钥（签到防刷校验用，必须与服务端一致） */
export function deviceHmacKey() {
  return required("VEYRA_DEVICE_HMAC_KEY", "deviceHmacKey", "设备码密钥");
}

/** 配置是否齐全（用于启动时给出友好提示，而不是堆栈） */
export function configStatus() {
  const missing = [];
  if (!pick("VEYRA_CLOUD_BASE", "base")) missing.push("base");
  if (!pick("VEYRA_OAUTH_CLIENT_ID", "clientId")) missing.push("clientId");
  if (!pick("VEYRA_DEVICE_HMAC_KEY", "deviceHmacKey")) missing.push("deviceHmacKey");
  return { ok: missing.length === 0, missing, file: CONFIG_FILE };
}
