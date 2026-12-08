/**
 * 云端登录与模型桥：给 Tauri 侧提供命令行入口。
 *
 * 真实链路（对齐 VeyraWorker host/）：
 *   1. auth.mjs      —— OAuth 2.0 + PKCE 拿凌汐 access_token，落盘 %APPDATA%/Veyra/auth.json
 *   2. cloud-link.mjs —— 用 access_token 换云端会话 token，落盘 cloud.json
 *   3. 模型列表       —— GET <lingxi>/v1/models，Bearer <access_token>
 *
 * 用法：
 *   node host/bridge.mjs status    # 登录状态
 *   node host/bridge.mjs login     # 打开浏览器 OAuth
 *   node host/bridge.mjs logout    # 清除凭据
 *   node host/bridge.mjs models    # 云端模型列表
 *
 * stdout 输出一行 JSON，Rust 侧解析。
 */
import * as auth from "./auth.mjs";
import * as cloud from "./cloud-link.mjs";
import { LINGXI_MAIN, lingxiOrigin } from "./lingxi-endpoints.mjs";

/** 站点按 UA 分流，别用 node 默认的 */
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function fetchModels() {
  const record = auth.readAuth();
  const token = record?.access_token;
  if (!token) {
    return { ok: false, error: "not_logged_in", models: [] };
  }

  // 主站优先；节点需要授权交接，模型列表这类只读接口直接走主站最稳
  const bases = [LINGXI_MAIN];
  const node = lingxiOrigin();
  if (node && node !== LINGXI_MAIN) bases.push(node);

  let lastError = "";
  for (const base of bases) {
    try {
      const res = await fetch(`${base}/v1/models`, {
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          "user-agent": UA,
        },
        signal: AbortSignal.timeout(12_000),
      });

      if (res.status === 401) {
        return { ok: false, error: "token_expired", models: [] };
      }
      if (!res.ok) {
        lastError = `HTTP ${res.status}`;
        continue;
      }

      const data = await res.json();
      const raw = Array.isArray(data?.data)
        ? data.data
        : Array.isArray(data?.models)
          ? data.models
          : Array.isArray(data)
            ? data
            : [];

      const models = raw
        .map((item) => {
          if (typeof item === "string") return { id: item, name: item };
          const id = String(item?.id ?? item?.name ?? "");
          if (!id) return null;
          return {
            id,
            name: String(item?.display_name ?? item?.name ?? id),
            contextWindow: Number(item?.context_window ?? item?.context_length ?? 0) || undefined,
            maxTokens: Number(item?.max_tokens ?? 0) || undefined,
            supportsImage: Boolean(item?.supports_image ?? item?.vision),
          };
        })
        .filter(Boolean);

      return { ok: true, base, models };
    } catch (err) {
      lastError = String(err?.message ?? err);
    }
  }

  return { ok: false, error: lastError || "unreachable", models: [] };
}

const cmd = process.argv[2] ?? "status";

try {
  if (cmd === "status") {
    // 登录态以凌汐 auth.json 为准（对齐旧版）；cloud-link 只是本地云服务，
    // 没起也不该影响"是否已登录凌汐"这个判断。
    const record = auth.readAuth();
    const token = record?.access_token;
    const loggedIn = Boolean(token);

    // 昵称/头像在 /oauth/userinfo，积分/额度在 /api/v1/agent/me，两个都要
    let user = record?.user ?? null;
    let account = null;
    if (loggedIn) {
      user = (await auth.profile().catch(() => null)) ?? user;
      account = await auth.me().catch(() => null);
    }

    console.log(
      JSON.stringify({
        ok: true,
        base: LINGXI_MAIN,
        loggedIn,
        sub: user?.sub ?? "",
        nickname: user?.nickname ?? user?.name ?? "",
        avatar: user?.avatar ?? "",
        credits: account?.credits ?? null,
        quota: account?.quota ?? null,
      }),
    );
  } else if (cmd === "login") {
    // 对齐旧版：直接走凌汐 OAuth（弹浏览器 + 本地回环收授权码），
    // 不是 cloud-link 那个本地云服务（127.0.0.1:7788）的会话兑换。
    const record = await auth.login();
    console.log(
      JSON.stringify({
        ok: true,
        loggedIn: Boolean(record?.access_token),
        sub: record?.user?.sub ?? "",
        nickname: record?.user?.nickname ?? "",
        avatar: record?.user?.avatar ?? "",
      }),
    );
  } else if (cmd === "logout") {
    auth.clearAuth();
    cloud.clear();
    console.log(JSON.stringify({ ok: true, loggedIn: false }));
  } else if (cmd === "models") {
    console.log(JSON.stringify(await fetchModels()));
  } else {
    console.log(JSON.stringify({ ok: false, error: `unknown command: ${cmd}` }));
  }
} catch (err) {
  console.log(JSON.stringify({ ok: false, error: String(err?.message ?? err) }));
}