/**
 * 云端内置参数（模板）。
 *
 * 复制成 cloud-config.mjs 并填入真实值；cloud-config.mjs 已被 .gitignore 排除，
 * 不会进公开仓库。打包时它会随安装包分发，用户无需配置。
 *
 * 也可以直接运行 scripts/gen-cloud-config.mjs 从 cloud-secrets.json 生成。
 */

const BUILT_IN = {
  base: "https://你的云端主站域名",
  clientId: "lxc_你的OAuth客户端ID",
  deviceHmacKey: "你的设备码HMAC密钥",
};

function pick(envKey, builtIn) {
  const fromEnv = process.env[envKey];
  if (typeof fromEnv === "string" && fromEnv.trim()) return fromEnv.trim();
  return builtIn;
}

export function cloudBase() {
  return pick("VEYRA_CLOUD_BASE", BUILT_IN.base).replace(/\/+$/, "");
}

export function oauthClientId() {
  return pick("VEYRA_OAUTH_CLIENT_ID", BUILT_IN.clientId);
}

export function deviceHmacKey() {
  return pick("VEYRA_DEVICE_HMAC_KEY", BUILT_IN.deviceHmacKey);
}

export function configStatus() {
  const missing = [];
  if (!cloudBase() || cloudBase().includes("你的")) missing.push("base");
  if (!oauthClientId() || oauthClientId().includes("你的")) missing.push("clientId");
  if (!deviceHmacKey() || deviceHmacKey().includes("你的")) missing.push("deviceHmacKey");
  return { ok: missing.length === 0, missing };
}
