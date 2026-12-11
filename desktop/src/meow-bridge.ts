// window.veyra 桥 —— Tauri 侧实现
//
// 原版由 Electron preload 注入 window.veyra，前端 desktop/src 只依赖它。
// 这里补一份等价实现：
//   - 会话 / 工具 / 事件流 → 转发给本地 agent server
//   - 设置 / 界面状态 / 窗口 / 文件选择 → 走 Tauri 命令
//
// 铁律：任何一处都不能抛异常。前端崩了就是一片黑屏，用户什么都看不到。

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

type ApiResult = { ok: boolean; status: number; body: unknown };
type Json = Record<string, unknown>;

const SERVER = { url: "", version: "", acrylic: false, token: "" };
let readyPromise: Promise<void> | null = null;

/** 是否真的跑在 Tauri webview 里 */
function inTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** 安全调用 Tauri 命令：失败或不在 Tauri 里都返回兜底值 */
async function safeInvoke<T>(cmd: string, args?: Json, fallback?: T): Promise<T> {
  if (!inTauri()) return fallback as T;
  try {
    return await invoke<T>(cmd, args);
  } catch (err) {
    console.warn(`[veyra bridge] ${cmd} 调用失败`, err);
    return fallback as T;
  }
}

function ready(): Promise<void> {
  if (!readyPromise) {
    readyPromise = safeInvoke<{ url: string; version: string; acrylic: boolean; token: string }>(
      "veyra_bridge_info",
      undefined,
      { url: "", version: "unknown", acrylic: false, token: "" },
    ).then((info) => {
      SERVER.url = info.url;
      SERVER.version = info.version;
      SERVER.acrylic = info.acrylic;
      SERVER.token = info.token ?? "";
    });
  }
  return readyPromise;
}

function flattenHeaders(init?: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = init?.headers as HeadersInit | undefined;
  if (!raw) return out;

  if (Array.isArray(raw)) {
    for (const [k, v] of raw as [string, string][]) out[k] = v;
  } else if (typeof (raw as Headers).forEach === "function") {
    (raw as Headers).forEach((v, k) => {
      out[k] = v;
    });
  } else {
    Object.assign(out, raw as Record<string, string>);
  }
  return out;
}

async function request(path: string, init?: RequestInit): Promise<ApiResult> {
  await ready();

  if (!inTauri()) {
    return {
      ok: false,
      status: 0,
      body: { error: { code: "no_bridge", message: "不在 Tauri 运行时里" } },
    };
  }

  let body: string | undefined;
  if (typeof init?.body === "string") body = init.body;
  else if (init?.body != null) body = JSON.stringify(init.body);

  try {
    return await invoke<ApiResult>("veyra_request", {
      path,
      init: {
        method: init?.method ?? "GET",
        headers: flattenHeaders(init),
        body,
      },
    });
  } catch (err) {
    return {
      ok: false,
      status: 0,
      body: { error: { code: "request_failed", message: String(err) } },
    };
  }
}

/** 打后端路由，非 2xx 抛错 */
async function backend(path: string, payload?: unknown, method = "POST"): Promise<unknown> {
  const result = await request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  if (!result.ok) {
    const err = (result.body as { error?: { message?: string } })?.error;
    throw new Error(err?.message ?? `请求失败（${result.status}）`);
  }
  return result.body;
}

function noop(): () => void {
  return () => {};
}

/** 设置默认值（对齐原版 defaultSettings），仅在兜底时使用 */
const DEFAULTS: Json = {
  schemaVersion: 2,
  providers: [],
  theme: "system",
  palette: "classic",
  closeAction: "ask",
  language: "system",
  speechStyle: "normal",
  progressPillDismiss: "commit",
  defaultPermissionMode: "auto",
  interjectMode: "queue",
  memoryEnabled: true,
  selfLearning: false,
  auxProviderId: null,
  islandProviderId: null,
  providerFallback: false,
  proxyMode: "direct",
  proxyUrl: "",
  onboardingCompleted: false,
  archivedSessions: [],
  projectNames: {},
  pinnedProjects: [],
  pinnedConversations: [],
  conversationOrder: {},
  removedProjects: [],
  githubAuth: {},
  mcpCredentials: {},
  oauthApps: {},
  oauthAccounts: {},
  hooks: { runMode: "auto", includeWorkspace: false },
};

function defaults(): Json {
  return structuredClone(DEFAULTS);
}

/** 订阅 Tauri 事件，同步返回取消函数 */
function subscribe<T>(name: string, handler: (payload: T) => void): () => void {
  if (!inTauri()) return noop();

  let unlisten: UnlistenFn | null = null;
  let disposed = false;

  try {
    void listen<T>(name, (e) => handler(e.payload as T))
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch((err) => {
        console.warn(`[veyra bridge] 订阅 ${name} 失败`, err);
      });
  } catch (err) {
    console.warn(`[veyra bridge] 订阅 ${name} 失败`, err);
    return noop();
  }

  return () => {
    disposed = true;
    try {
      unlisten?.();
    } catch {
      // 取消订阅失败不影响卸载
    }
  };
}

async function windowAction(action: string): Promise<void> {
  await safeInvoke("veyra_window", { action });
}

const veyra = {
  request,

  get acrylic() {
    return SERVER.acrylic;
  },

  get storeManaged() {
    return false;
  },

  get startupWallpaper() {
    return null;
  },

  // ---- 文件与路径 ----
  getFilePath(file: File): string | null {
    const anyFile = file as unknown as { path?: string };
    return anyFile.path ?? null;
  },
  async openExternal(url: string) {
    return safeInvoke("veyra_open_external", { url });
  },
  async openPath(path: string) {
    return safeInvoke("veyra_open_path", { path });
  },
  async openInBrowser(path: string) {
    return safeInvoke("veyra_open_in_browser", { path });
  },
  async notify(title: string, body: string, filePath?: string) {
    return safeInvoke("veyra_notify", { title, body, filePath });
  },
  async showInFolder(path: string) {
    return safeInvoke("veyra_show_in_folder", { path });
  },
  async openWithApp(payload: Json) {
    return safeInvoke("veyra_open_with_app", { payload });
  },
  async workspaceExists(path: string) {
    return safeInvoke<boolean>("veyra_workspace_exists", { path }, false);
  },
  async pickWorkspace() {
    return safeInvoke<string | null>("veyra_pick_workspace", undefined, null);
  },
  async pickAttachmentFolders() {
    return safeInvoke<string[]>("veyra_pick_folders", undefined, []);
  },
  async pickDataDirectory() {
    return safeInvoke<string | null>("veyra_pick_workspace", undefined, null);
  },
  async pickWorktreeRoot() {
    return safeInvoke<string | null>("veyra_pick_workspace", undefined, null);
  },
  async pickPrivateKey() {
    return safeInvoke<string | null>("veyra_pick_file", undefined, null);
  },

  // ---- 设置（原版由 Electron 主进程读写 JSON，这里对应 Tauri 命令）----
  async getSettings() {
    return safeInvoke<Json>("veyra_get_settings", undefined, defaults());
  },
  async saveSettings(settings: unknown) {
    return safeInvoke<Json>("veyra_save_settings", { settings }, defaults());
  },
  async saveProviders(payload: unknown) {
    return safeInvoke<Json>("veyra_save_providers", { payload }, defaults());
  },
  async saveProviderPrefs(payload: unknown) {
    return safeInvoke<Json>("veyra_save_preferences", { payload }, defaults());
  },
  async setPluginsState(payload: unknown) {
    return safeInvoke<Json>("veyra_save_plugins_state", { payload }, defaults());
  },
  async saveHooksSettings(payload: unknown) {
    return safeInvoke<Json>("veyra_save_hooks_settings", { payload }, defaults());
  },
  async openHooksFile(layer: string) {
    return safeInvoke("veyra_open_hooks_file", { layer }, {
      ok: false,
      error: "Tauri 版暂未接入 hooks 文件定位",
    });
  },
  async savePreferences(payload: unknown) {
    return safeInvoke<Json>("veyra_save_preferences", { payload }, defaults());
  },
  async getUiState() {
    return safeInvoke<Json>("veyra_get_ui_state", undefined, {});
  },
  async saveUiState(patch: unknown) {
    return safeInvoke<Json>("veyra_save_ui_state", { patch }, {});
  },

  // ---- 应用信息 ----
  async getAppInfo() {
    await ready();
    const dataDir = await safeInvoke<string>("veyra_data_dir", undefined, "");
    return {
      version: SERVER.version,
      platform: "win32",
      dataDir,
      serverUrl: SERVER.url,
    };
  },
  async storageUsage(force = false) {
    return safeInvoke(
      "veyra_storage_usage",
      { force },
      {
        path: "",
        total: 0,
        categories: {
          chats: 0,
          subagents: 0,
          archived: 0,
          worktrees: 0,
          other: 0,
        },
      },
    );
  },
  async usageStats() {
    return backend("/usage/stats", undefined, "GET");
  },

  // ---- 会话资源 ----
  assetUrl(file: string): string | null {
    if (!file || !SERVER.url) return null;
    // <img> 带不了 Authorization 头，走后端支持的 query token 等价鉴权；
    // 参数名必须是 file，值是 "<sessionId>/<fileName>"。
    const token = SERVER.token;
    if (!token) return null;
    return `${SERVER.url}/session/asset?file=${encodeURIComponent(file)}&token=${encodeURIComponent(token)}`;
  },
  async pluginUiUrl(pluginId: string, entry?: string) {
    if (!SERVER.url) return null;
    const params = new URLSearchParams({ id: pluginId });
    if (entry) params.set("entry", entry);
    return `${SERVER.url}/plugin-ui/page?${params.toString()}`;
  },
  async pluginClientUrl(pluginId: string, entry?: string) {
    if (!SERVER.url) return null;
    const params = new URLSearchParams({ id: pluginId });
    if (entry) params.set("entry", entry);
    return `${SERVER.url}/plugin-ui/client?${params.toString()}`;
  },
  async exportSession(payload: unknown) {
    return backend("/session/export", payload);
  },

  // ---- 窗口 ----
  minimizeWindow: () => windowAction("minimize"),
  toggleMaximizeWindow: () => windowAction("toggle-maximize"),
  closeWindow: () => windowAction("close"),
  startWindowDrag: () => windowAction("start-drag"),
  endWindowDrag: () => windowAction("end-drag"),
  async respondClose(choice: "tray" | "quit" | "cancel", remember: boolean) {
    return safeInvoke("veyra_close_respond", { choice, remember });
  },
  getWindowState: () =>
    safeInvoke("veyra_window_state", undefined, {
      maximized: false,
      focused: true,
      width: 0,
      height: 0,
    }),
  setIslandRect: noop,

  // ---- 终端（node-pty 由后端托管）----
  async termList() {
    return safeInvoke<unknown[]>("veyra_term_list", undefined, []);
  },
  async termCreate(payload: unknown) {
    return safeInvoke("veyra_term_create", { payload }, { id: "" });
  },
  async termAttach(termId: string) {
    return safeInvoke("veyra_term_attach", { termId }, { ok: false });
  },
  async termWrite(payload: unknown) {
    return safeInvoke("veyra_term_write", { payload }, { ok: false });
  },
  async termResize(payload: unknown) {
    return safeInvoke("veyra_term_resize", { payload }, { ok: false });
  },
  async termKill(termId: string) {
    return safeInvoke("veyra_term_kill", { termId }, { ok: false });
  },
  onTermData: (_cb: (payload: unknown) => void) => noop(),
  onTermExit: (_cb: (payload: unknown) => void) => noop(),
  onEnsureJobTab: (_cb: (payload: unknown) => void) => noop(),

  // ---- 更新 ----
  /**
   * 查 GitHub Release。
   *
   * 以前这里是桩函数，永远回 `available: false`，所以界面上「检查更新」
   * 无论仓库发了什么版本都提示已是最新。现在真正去查：
   *   tag（v2.0.1 之类）→ 去掉 v → 跟本地版本按 semver 比 → 挑当前平台安装包。
   */
  async checkUpdate(payload?: { manual?: boolean }) {
    if (!inTauri()) {
      return { available: false, version: SERVER.version, current: SERVER.version };
    }
    /*
     * 这里不能用 safeInvoke：它把异常吞掉换成 fallback，界面就会显示
     * 「已是最新」，而真实原因（网络不通 / 仓库没发版 / 404）全丢了。
     * 更新检查失败必须让用户看见，所以直接把错误包成 { error } 返回。
     */
    try {
      const result = await invoke<Json>("veyra_check_update", {
        manual: payload?.manual === true,
      });
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn("[veyra bridge] veyra_check_update 调用失败", err);
      return {
        available: false,
        version: SERVER.version,
        current: SERVER.version,
        error: message,
      };
    }
  },
  async downloadUpdate(payload?: { url?: string; fileName?: string }) {
    const url = String(payload?.url ?? "");
    const fileName = String(payload?.fileName ?? "");
    if (!url || !fileName) {
      return { ok: false, message: "缺少安装包地址" };
    }
    const path = await safeInvoke<string>("veyra_download_update", { url, fileName }, "");
    if (!path) return { ok: false, message: "下载安装包失败" };
    return { ok: true, path };
  },
  async openInstaller(pathOrPayload?: string | { path?: string }) {
    const path =
      typeof pathOrPayload === "string" ? pathOrPayload : String(pathOrPayload?.path ?? "");
    if (!path) return { ok: false };
    const result = await safeInvoke<unknown>("veyra_open_installer", { path }, null);
    return { ok: result !== null };
  },
  onUpdateProgress: (_cb: (payload: unknown) => void) => noop(),

  // ---- 自动化 ----
  async listAutomations() {
    return [];
  },
  async saveAutomation(payload: unknown) {
    return payload;
  },
  async deleteAutomation(payload: unknown) {
    return payload;
  },
  async toggleAutomation(payload: unknown) {
    return payload;
  },
  async runAutomationNow(payload: unknown) {
    return { ok: false };
  },
  async openAutomationSession(payload: unknown) {
    return { ok: false };
  },
  onAutomationsChanged: (_cb: (payload: unknown) => void) => noop(),

  // ---- 壁纸 / 字体 ----
  /**
   * 导入壁纸。
   *
   * 以前这里是空桩：`return { imported: [] }` —— 点「导入」什么都不发生，
   * 也不报错，看起来就像按钮坏了。现在真的开系统文件选择框，选中的文件
   * 复制进 <数据目录>/wallpapers，再把结果交给界面。
   */
  async importWallpapers(kind?: string) {
    if (!inTauri()) return { imported: [] };
    try {
      const files = await safeInvoke<string[]>(
        "veyra_pick_files",
        {
          kind: kind === "video" ? "video" : "image",
          multiple: true,
        },
        [],
      );
      if (!files.length) return { imported: [] };
      const copied = await safeInvoke<{ imported?: unknown[] }>(
        "veyra_import_wallpapers",
        { paths: files },
        { imported: [] },
      );
      return copied;
    } catch (err) {
      console.warn("[veyra bridge] importWallpapers 失败", err);
      return { imported: [], error: err instanceof Error ? err.message : String(err) };
    }
  },
  async removeWallpaper(payload?: { fileName?: string }) {
    return safeInvoke("veyra_remove_wallpaper", { fileName: String(payload?.fileName ?? "") }, {
      ok: true,
    });
  },
  async saveWallpaperThumbnail(payload?: { fileName?: string; dataUrl?: string }) {
    return safeInvoke(
      "veyra_save_wallpaper_thumbnail",
      {
        fileName: String(payload?.fileName ?? ""),
        dataUrl: String(payload?.dataUrl ?? ""),
      },
      { ok: true },
    );
  },
  /**
   * 导入自定义字体：同样开文件选择框，复制到 <数据目录>/fonts。
   */
  async importFont() {
    if (!inTauri()) return { ok: false };
    try {
      const files = await safeInvoke<string[]>(
        "veyra_pick_files",
        { kind: "font", multiple: false },
        [],
      );
      if (!files.length) return { ok: false };
      const result = await safeInvoke<{ ok?: boolean; family?: string; url?: string }>(
        "veyra_import_font",
        { path: files[0] },
        { ok: false },
      );
      return result;
    } catch (err) {
      console.warn("[veyra bridge] importFont 失败", err);
      return { ok: false };
    }
  },
  async listCustomFonts() {
    return safeInvoke("veyra_list_fonts", undefined, []);
  },
  async removeCustomFont() {
    return { ok: true };
  },

  // ---- 模型画像 ----
  async getModelProfiles() {
    return { revision: null, fetchedAt: Date.now(), profiles: [] };
  },
  onModelProfiles: (_cb: (payload: unknown) => void) => noop(),
  async getModelsDev() {
    return { fetchedAt: Date.now(), models: {} };
  },
  onModelsDev: (_cb: (payload: unknown) => void) => noop(),

  // ---- 公告 / 赞助 ----
  async getSponsors() {
    return { updateTime: "", names: [] };
  },
  async refreshSponsors() {
    return { updateTime: "", names: [] };
  },
  async dismissAnnouncement() {
    return { ok: true };
  },
  onAnnouncement: (_cb: (payload: unknown) => void) => noop(),
  onSponsors: (_cb: (payload: unknown) => void) => noop(),

  // ---- OAuth / 凭据 ----
  async githubAuthStatus() {
    return { connected: false };
  },
  async githubDeviceStart() {
    return { ok: false, message: "Tauri 版暂未接入 GitHub 授权" };
  },
  async githubDevicePoll() {
    return { ok: false };
  },
  async githubDisconnect() {
    return { auth: { connected: false } };
  },
  async setMcpCredentials(payload: unknown) {
    return backend("/mcp/credentials", payload);
  },
  async clearMcpToken(payload: unknown) {
    return backend("/mcp/credentials/clear", payload);
  },
  async oauthStatus() {
    return {};
  },
  async oauthSaveApp() {
    return { ok: false };
  },
  async oauthVerifyApp() {
    return { ok: false };
  },
  async oauthConnectStart() {
    return { ok: false };
  },
  async oauthConnectPoll() {
    return { ok: false };
  },
  async oauthConnectCancel() {
    return { ok: true };
  },
  async oauthDisconnect() {
    return {};
  },
  async communityUser() {
    return { loggedIn: false, login: null };
  },
  async communitySubmit() {
    return { ok: false, message: "Tauri 版暂未接入社区投稿" };
  },
  async communityDelete() {
    return { ok: false };
  },
  onCommunityProgress: (_cb: (payload: unknown) => void) => noop(),

  // ---- SSH / Worktree / 数据位置 ----
  async sshCommand(payload: unknown) {
    return backend("/ssh/command", payload);
  },
  async worktreesList(payload: unknown) {
    return backend("/worktree/list", payload);
  },
  async changeDataLocation() {
    return { ok: false, message: "Tauri 版暂未接入数据迁移" };
  },

  // ---- 托盘 ----
  async notifyTrayReady() {
    return { ok: true };
  },
  async syncTraySessions() {
    return { ok: true };
  },
  onTrayNewSession: (cb: () => void) => subscribe("veyra-tray-new-session", cb),
  onTraySwitchSession: (_cb: (payload: unknown) => void) => noop(),
  onIslandCursor: (_cb: (payload: unknown) => void) => noop(),
  notifyIslandPrompt: (_payload: unknown) => undefined,

  // ---- 云端登录（Veyra OAuth + 云端模型网关）----
  async cloudStatus() {
    return safeInvoke<Json>("veyra_cloud_status", undefined, {
      ok: false,
      loggedIn: false,
      base: "",
      token: "",
      sub: "",
      expiresAt: 0,
    });
  },
  async cloudLogin() {
    return safeInvoke<Json>("veyra_cloud_login", undefined, {
      ok: false,
      error: "登录通道不可用",
    });
  },
  async cloudLogout() {
    return safeInvoke<Json>("veyra_cloud_logout", undefined, { ok: true, loggedIn: false });
  },
  async cloudModels() {
    return safeInvoke<Json>("veyra_cloud_models", undefined, { ok: false, models: [] });
  },
  async syncCloudProviders() {
    return safeInvoke<Json>("veyra_sync_cloud_providers", undefined, {
      ok: false,
      count: 0,
    });
  },
  async account() {
    return safeInvoke<Json>("veyra_account", undefined, {
      ok: false,
      loggedIn: false,
      credits: 0,
      nickname: "",
      avatar: "",
    });
  },
  async signinStatus() {
    return safeInvoke<Json>("veyra_signin_status", undefined, { ok: false });
  },
  async signin() {
    return safeInvoke<Json>("veyra_signin", undefined, { ok: false });
  },
  async routes() {
    return safeInvoke<Json>("veyra_routes", undefined, { ok: false });
  },
  async routesRefresh() {
    return safeInvoke<Json>("veyra_routes_refresh", undefined, { ok: false });
  },
  async routesPin(origin: string) {
    return safeInvoke<Json>("veyra_routes_pin", { origin }, { ok: false });
  },
  async routesWait(target: string, timeoutSec: number) {
    return safeInvoke<Json>(
      "veyra_routes_wait",
      { target, timeoutSec },
      { ok: false },
    );
  },
  async routesAdd(origin: string, name: string) {
    return safeInvoke<Json>("veyra_routes_add", { origin, name }, { ok: false });
  },
  async routesRemove(origin: string) {
    return safeInvoke<Json>("veyra_routes_remove", { origin }, { ok: false });
  },

  // ---- 事件订阅 ----
  onEvent(handler: (payload: unknown) => void) {
    return subscribe("veyra-event", handler);
  },
  /**
   * 后端被自愈重启了（原实例崩溃 / 卡死）。
   * 前端收到后要重新拉一次当前会话状态 —— 新实例的内存里没有会话上下文，
   * 不重新同步就会出现「后端起来了但对话接不上」。
   */
  onBackendRestarted(handler: () => void) {
    return subscribe("veyra-backend-restarted", handler);
  },
  onSettings(handler: (payload: unknown) => void) {
    return subscribe("veyra-settings", handler);
  },
  onOpenSettings(handler: () => void) {
    return subscribe("veyra-open-settings", handler);
  },
  onCloseRequest(handler: () => void) {
    return subscribe("veyra-close-request", handler);
  },
  onNotifyClick(handler: (payload: unknown) => void) {
    return subscribe("veyra-notify-click", handler);
  },
  onPreferencesChanged(handler: (payload: unknown) => void) {
    return subscribe("veyra-preferences", handler);
  },
  onWindowStateChange(handler: (payload: unknown) => void) {
    return subscribe("veyra-window-state", handler);
  },
  onNotificationReplyFailed: (_cb: (payload: unknown) => void) => noop(),
  onIslandPromptSent: (_cb: (payload: unknown) => void) => noop(),
};

/*
 * Window.veyra / Window.meow 的类型声明统一在 global.d.ts 里（那是前端真正
 * 依赖的调用面契约）。这里**不要**再声明一遍 typeof veyra —— 两份声明类型
 * 不同会触发 TS2717「Subsequent property declarations must have the same type」，
 * 而且赋值那行还要额外强转，等于把类型检查自己关掉了。
 */

/**
 * 兜底代理：前端真实调用面比静态枚举大（跨行链式调用、条件分支），
 * 漏一个方法就会在挂载阶段抛错变黑屏。未实现的成员一律给安全默认值。
 */
function withFallback<T extends object>(target: T): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop in obj) {
        return Reflect.get(obj, prop, receiver);
      }
      if (typeof prop !== "string") {
        return undefined;
      }
      if (/^on[A-Z]/.test(prop) || prop === "subscribe") {
        return () => noop();
      }
      return (..._args: unknown[]) => Promise.resolve(undefined);
    },
  });
}

if (typeof window !== "undefined") {
  /*
   * 实现对象比 global.d.ts 的调用面契约多几个成员（也少几个可选的），
   * 直接断言会报「两个类型不够重叠」。先过 unknown 是标准做法，
   * 别用 as any —— 那会把整条赋值链的类型检查一起关掉。
   */
  window.veyra = withFallback(veyra) as unknown as Window["veyra"];
  // 旧别名：老插件脚本直接读 window.meow 时也能拿到同一个对象
  window.meow = window.veyra;
  void ready();
}

export { veyra, veyra as meow };