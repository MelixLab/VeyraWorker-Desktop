/**
 * 电脑控制（内置插件）—— 移植 trycua/cua 的 cua-driver 逻辑。
 *
 * 核心不变量（照搬 CUA）：
 *   1. **后台优先**：默认 delivery_mode="background"，走 UIA + PostMessage，
 *      不抢前台、不移动用户的真实鼠标、不打断用户。
 *   2. **动作前后各一次快照**：先 computer_state 拿控件索引，act 之后再看一次验证。
 *   3. **明确失败**：后台送不到时返回 background_unavailable，让调用方决定
 *      是否改用 delivery_mode="foreground"（那一次动作才会短暂切前台）。
 *   4. **窗口级截图**：用 PrintWindow 抓目标窗口自己的像素，不是全屏截图，
 *      因此窗口被遮挡、在后台也能读。
 *
 * 底层驱动：resources/uia-driver.ps1（Windows 原生 UIA / PrintWindow / PostMessage）
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type { ToolResult } from "../../../agent/types.js";
import type { PluginAPI, PluginFactory } from "../../types.js";

const execFileAsync = promisify(execFile);

type DriverResult = {
  ok: boolean;
  error?: string;
  message?: string;
  windows?: Array<{ hwnd: number; title: string; process: string }>;
  nodes?: Array<{
    index: number;
    type: string;
    name: string;
    aid: string;
    rect: { x: number; y: number; w: number; h: number } | null;
  }>;
  count?: number;
  title?: string;
  rect?: { x: number; y: number; w: number; h: number };
  foreground?: boolean;
  imagePath?: string;
  imageWidth?: number;
  imageHeight?: number;
  imageError?: string;
  via?: string;
  type?: string;
  name?: string;
  note?: string;
  keys?: string;
  length?: number;
  foregroundPreserved?: boolean;
  x?: number;
  y?: number;
  delta?: number;
  button?: string;
  text?: string;
};

function driverPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../../resources/uia-driver.ps1"),
    path.resolve(here, "../../../../resources/uia-driver.ps1"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[0]!;
}

// ---------------------------------------------------------------------------
// 常驻接管层：屏幕泛光 + 自定义光标 + “VeyraWorker 正在控制你的电脑”浮窗。
// ESC 由 overlayer 的全局键盘钩子捕获；两种上报通道：
//   1) 命名管道（\\.\pipe\veyra-overlay-<pid>）：实时、双向，插件是服务端；
//   2) 命令文件 / abort 文件：管道不通时的兜底，行为与旧版完全一致。
// ---------------------------------------------------------------------------
/** ESC 约定退出码：插件看到 42 即认定「用户中止」，不依赖文件是否写得进去 */
const OVERLAY_ABORT_EXIT_CODE = 42;
/** 心跳间隔与判定阈值：连续约 3 次没有 pong 视为 overlay 卡死 */
const OVERLAY_PING_MS = 2_000;
const OVERLAY_PONG_TIMEOUT_MS = 6_000;
/** overlay 启动后多久还没连上管道就判死（C# 现编要 1~3s） */
const OVERLAY_PIPE_GRACE_MS = 20_000;

let overlayProc: ChildProcess | null = null;
let overlayCmdFile = "";
let overlayAbortFile = "";
let overlaySeq = 0;
let overlayBroken = false;
/** ESC 中止是「本回合内粘性」的：一旦按下，同回合后续 computer_* 一律拒绝，直到下一回合开始复位 */
let abortSticky = false;

let overlayPipeServer: net.Server | null = null;
let overlayPipeSocket: net.Socket | null = null;
let overlaySpawnedAt = 0;
let overlayLastPongAt = 0;
let overlayPingSeq = 0;
let overlayPingTimer: ReturnType<typeof setInterval> | null = null;
let overlayLog: (msg: string) => void = () => undefined;

function overlayPipePath(): string {
  return `\\\\.\\pipe\\veyra-overlay-${process.pid}`;
}

function ensureOverlayPipe(): void {
  if (overlayPipeServer) return;
  const srv = net.createServer((sock) => {
    // 单客户端：旧连接残留时直接踢掉，避免两个 overlay 共用一条管道
    if (overlayPipeSocket && overlayPipeSocket !== sock) {
      try {
        overlayPipeSocket.destroy();
      } catch {
        /* 忽略 */
      }
    }
    overlayPipeSocket = sock;
    overlayLastPongAt = Date.now();
    sock.setEncoding("utf8");
    let buf = "";
    sock.on("data", (chunk: string) => {
      buf += chunk;
      let idx = buf.indexOf("\n");
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        idx = buf.indexOf("\n");
        if (line) handleOverlayEvent(line);
      }
    });
    sock.on("error", () => {
      /* 断链交给 close */
    });
    sock.on("close", () => {
      if (overlayPipeSocket === sock) overlayPipeSocket = null;
    });
  });
  srv.on("error", () => {
    overlayPipeServer = null;
  });
  try {
    srv.listen(overlayPipePath());
    overlayPipeServer = srv;
  } catch {
    overlayPipeServer = null;
  }
}

/** overlay 上行事件：ready / pong / abort */
function handleOverlayEvent(line: string): void {
  let msg: { t?: string } = {};
  try {
    msg = JSON.parse(line) as { t?: string };
  } catch {
    return;
  }
  if (msg.t === "ready" || msg.t === "pong") {
    overlayLastPongAt = Date.now();
    return;
  }
  if (msg.t === "abort") {
    // ESC：不等进程退出，先把本回合拉黑
    abortSticky = true;
  }
}

function stopOverlayHeartbeat(): void {
  if (overlayPingTimer) {
    clearInterval(overlayPingTimer);
    overlayPingTimer = null;
  }
}

/** 杀 overlay 并允许下一次重新拉起；光标还原由 cursor-restore 看门狗兜底 */
function killOverlay(reason: string): void {
  if (!overlayProc && !overlayPipeSocket) return;
  overlayLog(`overlay 回收：${reason}`);
  const proc = overlayProc;
  overlayProc = null;
  stopOverlayHeartbeat();
  try {
    overlayPipeSocket?.destroy();
  } catch {
    /* 忽略 */
  }
  overlayPipeSocket = null;
  overlayLastPongAt = 0;
  overlaySpawnedAt = 0;
  try {
    proc?.kill();
  } catch {
    /* 已经退出 */
  }
}

function startOverlayHeartbeat(): void {
  if (overlayPingTimer) return;
  overlayPingTimer = setInterval(() => {
    if (!overlayProc) {
      stopOverlayHeartbeat();
      return;
    }
    const sock = overlayPipeSocket;
    if (!sock || sock.destroyed) {
      if (overlaySpawnedAt && Date.now() - overlaySpawnedAt > OVERLAY_PIPE_GRACE_MS) {
        killOverlay("管道一直没连上");
      }
      return;
    }
    overlayPingSeq += 1;
    try {
      sock.write(`${JSON.stringify({ t: "ping", seq: overlayPingSeq })}\n`);
    } catch {
      return;
    }
    // pong 由 overlay 的管道线程直接回，不受它 UI 线程卡顿影响
    if (overlayLastPongAt && Date.now() - overlayLastPongAt > OVERLAY_PONG_TIMEOUT_MS) {
      killOverlay("心跳超时（无 pong）");
    }
  }, OVERLAY_PING_MS);
  overlayPingTimer.unref?.();
}

function overlayScript(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../../resources/agent-overlay.ps1"),
    path.resolve(here, "../../../../resources/agent-overlay.ps1"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function ensureOverlay(): void {
  if (overlayProc || overlayBroken) return;
  const script = overlayScript();
  if (!script) return;
  overlayCmdFile = path.join(os.tmpdir(), `veyra-overlay-${process.pid}-${Date.now()}.json`);
  overlayAbortFile = path.join(os.tmpdir(), `veyra-overlay-abort-${process.pid}.flag`);
  try {
    unlinkSync(overlayAbortFile);
  } catch {
    /* 不存在就算了 */
  }
  try {
    writeFileSync(overlayCmdFile, JSON.stringify({ seq: 0, cmd: "hide" }));
  } catch {
    /* 写不了就等下一次 */
  }
  // 先把管道服务端挂好，overlay 起来后自己连过来
  ensureOverlayPipe();
  try {
    overlayProc = spawn(
      "powershell",
      [
        "-NoProfile",
        "-STA",
        "-ExecutionPolicy",
        "Bypass",
        "-WindowStyle",
        "Hidden",
        "-File",
        script,
        "-CmdFile",
        overlayCmdFile,
        "-AbortFile",
        overlayAbortFile,
        "-PipeName",
        `veyra-overlay-${process.pid}`,
        "-AbortExitCode",
        String(OVERLAY_ABORT_EXIT_CODE),
        "-ParentPid",
        String(process.pid),
        "-IdleMs",
        "15000",
        "-LogFile",
        path.join(os.tmpdir(), `veyra-overlay-${process.pid}.log`),
        ...(process.env.VEYRA_OVERLAY_NO_HIDE === "1" ? ["-NoHideCursor"] : []),
      ],
      { windowsHide: true, stdio: "ignore" },
    );
    overlaySpawnedAt = Date.now();
    overlayLastPongAt = 0;
    startOverlayHeartbeat();
    overlayProc.on("exit", (code) => {
      overlayProc = null;
      stopOverlayHeartbeat();
      try {
        overlayPipeSocket?.destroy();
      } catch {
        /* 忽略 */
      }
      overlayPipeSocket = null;
      overlayLastPongAt = 0;
      overlaySpawnedAt = 0;
      // 三重判据认「用户按了 ESC」：管道 abort 消息 / 约定退出码 / abort 文件。
      // 进程退出顺带清掉僵尸进程，避免挡住下一次重新拉起。
      const abortedByCode = code === OVERLAY_ABORT_EXIT_CODE;
      const abortedByFile = Boolean(overlayAbortFile && existsSync(overlayAbortFile));
      if (abortedByFile) {
        try {
          unlinkSync(overlayAbortFile);
        } catch {
          /* 忽略 */
        }
      }
      if (abortedByCode || abortedByFile) abortSticky = true;
    });
    overlayProc.on("error", () => {
      overlayProc = null;
      overlayBroken = true;
    });
  } catch {
    overlayProc = null;
  }
}

function overlaySend(payload: Record<string, unknown>): void {
  ensureOverlay();
  const cmd = typeof payload.cmd === "string" ? payload.cmd : "";
  // 管道优先：实时、不受文件轮询（16ms 一次读盘）影响
  const sock = overlayPipeSocket;
  if (cmd && sock && sock.writable && !sock.destroyed) {
    try {
      sock.write(`${JSON.stringify({ t: cmd, ...payload })}\n`);
      return;
    } catch {
      /* 落到文件兜底 */
    }
  }
  if (!overlayCmdFile) return;
  overlaySeq += 1;
  try {
    writeFileSync(overlayCmdFile, JSON.stringify({ seq: overlaySeq, ...payload }));
  } catch {
    /* 握手失败不影响动作 */
  }
}

function overlayShow(): void {
  overlaySend({ cmd: "show" });
}

function overlayHide(): void {
  if (!overlayProc && !overlayCmdFile) return;
  overlaySend({ cmd: "hide" });
}

/** overlay 是否处于「接管中」——只认活着的进程，避免对已退出的僵尸进程继续发命令 */
function overlayActive(): boolean {
  return !overlayBroken && overlayProc !== null;
}

/** 动作真正结束（相当于“抬起”）→ 让指针回弹；overlay 没收到也会自己超时抬起 */
function overlayRelease(): void {
  if (!overlayActive()) return;
  overlaySend({ cmd: "release" });
}

/** 模型思考时让指针轻抖（Codex 风格）：on=true 开始，false 结束 */
function overlayThinking(on: boolean): void {
  if (!overlayActive()) return;
  overlaySend({ cmd: "thinking", on });
}

function overlayMove(
  x: number,
  y: number,
  click: boolean,
  target?: { w: number; h: number },
): void {
  overlaySend({
    cmd: "move",
    x: Math.round(x),
    y: Math.round(y),
    click: Boolean(click),
    tw: target && target.w > 0 ? Math.round(target.w) : 0,
    th: target && target.h > 0 ? Math.round(target.h) : 0,
    ms: click ? 380 : 320,
  });
}

/** 用户按 ESC 后，agent 必须立刻停手（本回合内粘性：命中一次后同回合都拒绝） */
function abortRequested(): boolean {
  if (!overlayAbortFile) return abortSticky;
  try {
    if (existsSync(overlayAbortFile)) {
      unlinkSync(overlayAbortFile);
      abortSticky = true;
    }
  } catch {
    /* 读不到就当没按 */
  }
  return abortSticky;
}

function abortMessage(): string {
  return "用户按 ESC 已退出电脑控制。立即停止所有电脑操作，把控制权交还用户；不要再次调用 computer_* 工具。";
}

/** 旧版逐动作光标：仅在 agent-overlay.ps1 缺失时兜底 */
function legacyCursorScript(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../../resources/cursor-overlay.ps1"),
    path.resolve(here, "../../../../resources/cursor-overlay.ps1"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

/**
 * 飞一个虚拟光标到目标点；失败静默（纯装饰，不能影响动作）。
 *
 * 优先把坐标发给常驻接管层（同一个 overlay 进程）；没有 overlay 时退回
 * 旧的一次性 cursor-overlay.ps1。任何一步失败都只会让动画不见，不会影响
 * 真正的 UIA 动作，所以这里全部吞掉异常。
 */
async function flyCursor(
  x: number,
  y: number,
  click: boolean,
  target?: { w: number; h: number },
): Promise<void> {
  if (x < 0 || y < 0) return;
  if (overlayScript()) {
    overlayMove(x, y, click, target);
    return;
  }
  const script = legacyCursorScript();
  if (!script) return;
  try {
    const args = [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-WindowStyle",
      "Hidden",
      "-File",
      script,
      "-X",
      String(x),
      "-Y",
      String(y),
      "-HoldMs",
      click ? "420" : "240",
      // 固定会话色：default = CUA 蓝 #5EC0E8
      "-Session",
      "default",
    ];
    if (click) args.push("-Click");
    // 目标尺寸给到 overlay，磁吸光晕才知道该框哪里
    if (target && target.w > 0 && target.h > 0) {
      args.push("-TargetW", String(target.w), "-TargetH", String(target.h));
    }
    // 不 await：动画是旁路效果，动作本身不等它
    void execFileAsync("powershell", args, { timeout: 8_000, windowsHide: true }).catch(
      () => undefined,
    );
  } catch {
    /* 装饰失败不影响动作 */
  }
}

// ---- 常驻 UIA 驱动：只启动一次，后面每步走 JSON 请求，省掉每次 1s 的启动 + UIA 装载 ----
let driverProc: ChildProcess | null = null;
let driverReady: Promise<boolean> | null = null;
let driverReadyResolve: ((ok: boolean) => void) | null = null;
let driverBuf = "";
let driverSeq = 0;
let driverBroken = false;
const driverPending = new Map<number, (r: DriverResult) => void>();

function ensureDriver(): ChildProcess | null {
  if (driverProc || driverBroken) return driverProc;
  const script = driverPath();
  if (!script) return null;
  try {
    const proc = spawn(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File", script, "-Serve"],
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
    );
    driverProc = proc;
    driverReady = new Promise<boolean>((resolve) => {
      driverReadyResolve = resolve;
    });
    const stdout = proc.stdout;
    stdout?.setEncoding("utf8");
    stdout?.on("data", (chunk: string) => {
      driverBuf += chunk;
      let idx = driverBuf.indexOf("\n");
      while (idx >= 0) {
        const line = driverBuf.slice(0, idx).trim();
        driverBuf = driverBuf.slice(idx + 1);
        idx = driverBuf.indexOf("\n");
        if (!line) continue;
        if (line.includes('"ready"')) {
          if (driverReadyResolve) driverReadyResolve(true);
          driverReadyResolve = null;
          continue;
        }
        try {
          const msg = JSON.parse(line) as { id?: number; result?: DriverResult };
          const done = msg.id !== undefined ? driverPending.get(msg.id) : undefined;
          if (done && msg.id !== undefined) {
            driverPending.delete(msg.id);
            done(msg.result ?? { ok: false, error: "driver-bad-response" });
          }
        } catch {
          /* 非 JSON 行忽略 */
        }
      }
    });
    proc.stderr?.on("data", () => undefined);
    proc.on("exit", () => {
      driverProc = null;
      if (driverReadyResolve) driverReadyResolve(false);
      driverReadyResolve = null;
      for (const done of driverPending.values()) done({ ok: false, error: "driver-exited" });
      driverPending.clear();
    });
    proc.on("error", () => {
      driverProc = null;
      driverBroken = true;
    });
  } catch {
    driverProc = null;
  }
  return driverProc;
}

process.once("exit", () => {
  try {
    driverProc?.kill();
  } catch {
    /* 进程已经没了 */
  }
});

type DriverRequest = {
  action?: string;
  window?: string;
  index?: string;
  kind?: string;
  value?: string;
  keys?: string;
  x?: string;
  y?: string;
  x2?: string;
  y2?: string;
  delta?: string;
  mode?: string;
  limit?: string;
  delivery?: string;
  button?: string;
  shotPath?: string;
  foreground?: boolean;
  withImage?: boolean;
};

function argsToRequest(args: string[]): DriverRequest {
  const map: Record<string, keyof DriverRequest> = {
    "-Action": "action",
    "-Window": "window",
    "-Index": "index",
    "-Kind": "kind",
    "-Value": "value",
    "-Keys": "keys",
    "-X": "x",
    "-Y": "y",
    "-X2": "x2",
    "-Y2": "y2",
    "-Delta": "delta",
    "-Mode": "mode",
    "-Limit": "limit",
    "-Delivery": "delivery",
    "-Button": "button",
    "-ShotPath": "shotPath",
  };
  const req: DriverRequest = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-Foreground") {
      req.foreground = true;
      continue;
    }
    if (a === "-WithImage") {
      req.withImage = true;
      continue;
    }
    const key = map[a];
    if (key && i + 1 < args.length) {
      (req as Record<string, unknown>)[key] = args[i + 1];
      i += 1;
    }
  }
  return req;
}

/** 常驻驱动不可用时退回一次性 powershell 调用 */
async function runDriverOnce(req: DriverRequest, signal?: AbortSignal): Promise<DriverResult> {
  const args: string[] = [];
  const push = (flag: string, key: keyof DriverRequest) => {
    if (req[key] !== undefined) args.push(flag, String(req[key]));
  };
  push("-Action", "action");
  push("-Window", "window");
  push("-Index", "index");
  push("-Kind", "kind");
  push("-Value", "value");
  push("-Keys", "keys");
  push("-X", "x");
  push("-Y", "y");
  push("-X2", "x2");
  push("-Y2", "y2");
  push("-Delta", "delta");
  push("-Mode", "mode");
  push("-Limit", "limit");
  push("-Delivery", "delivery");
  push("-Button", "button");
  push("-ShotPath", "shotPath");
  if (req.foreground) args.push("-Foreground");
  if (req.withImage) args.push("-WithImage");
  try {
    const { stdout } = await execFileAsync(
      "powershell",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", driverPath(), ...args],
      // windowsHide：发布版没有控制台，不隐藏就会给 powershell 弹一个黑框
      { maxBuffer: 12 * 1024 * 1024, timeout: 60_000, signal, windowsHide: true },
    );

    const line = stdout
      .split(/\r?\n/)
      .reverse()
      .find((l) => l.trimStart().startsWith("{"));
    if (!line) return { ok: false, error: "driver-no-json" };
    return JSON.parse(line) as DriverResult;
  } catch (err) {
    if (signal?.aborted) return { ok: false, error: "aborted" };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function driverRequest(req: DriverRequest, signal?: AbortSignal): Promise<DriverResult> {
  const proc = ensureDriver();
  if (!proc) return runDriverOnce(req, signal);

  const ready = await Promise.race([
    driverReady ?? Promise.resolve(false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 12_000)),
  ]);
  if (!ready) return runDriverOnce(req, signal);

  const id = ++driverSeq;
  return new Promise<DriverResult>((resolve) => {
    const timer = setTimeout(() => {
      driverPending.delete(id);
      resolve({ ok: false, error: "driver-timeout" });
    }, 30_000);
    const done = (r: DriverResult) => {
      clearTimeout(timer);
      resolve(r);
    };
    driverPending.set(id, done);
    if (signal) {
      if (signal.aborted) {
        driverPending.delete(id);
        clearTimeout(timer);
        resolve({ ok: false, error: "aborted" });
        return;
      }
      signal.addEventListener(
        "abort",
        () => {
          driverPending.delete(id);
          clearTimeout(timer);
          resolve({ ok: false, error: "aborted" });
        },
        { once: true },
      );
    }
    try {
      proc.stdin?.write(`${JSON.stringify({ id, ...req })}\n`);
    } catch {
      driverPending.delete(id);
      clearTimeout(timer);
      resolve({ ok: false, error: "driver-write-failed" });
    }
  });
}

async function runDriver(
  args: string[],
  signal?: AbortSignal,
): Promise<DriverResult> {
  return driverRequest(argsToRequest(args), signal);
}

function ok(output: string, extra?: Partial<ToolResult>): ToolResult {
  return { ok: true, output, ...extra };
}

function fail(output: string): ToolResult {
  return { ok: false, output };
}

export const computerControlPlugin: PluginFactory = (api: PluginAPI): void => {
  if (process.platform !== "win32") return;
  if (!existsSync(driverPath())) return;

  // ESC 中止在整回合内生效（粘性）；新回合开始 / 回合结束自动复位
  overlayLog = (msg: string) => api.logger.info(`[computer] ${msg}`);
  api.on("turn_start", () => {
    abortSticky = false;
    overlayThinking(true);
  });
  api.on("tool_execution_end", () => {
    // 工具跑完 → 模型开始思考下一步动作
    overlayThinking(true);
  });
  api.on("assistant_message_start", () => {
    // 模型开始输出 → 思考结束
    overlayThinking(false);
  });
  api.on("assistant_message_end", (event) => {
    // 没有工具调用的 assistant 消息 = 模型已经给出最终答复 → 立刻收层，
    // 不用再等 15s 空闲超时（这就是“模型都结束了还显示在控制”的根因）
    if (event && event.toolCallCount === 0) {
      overlayThinking(false);
      overlayHide();
    }
  });
  api.on("turn_stop", () => {
    overlayThinking(false);
  });
  api.on("turn_end", () => {
    abortSticky = false;
    overlayThinking(false);
    // 回合结束（模型已给出结果）→ 立刻收起接管层，不再显示“还在控制”
    overlayHide();
  });
  api.on("interrupt", () => {
    overlayThinking(false);
    overlayHide();
  });

  const log = (msg: string) => api.logger.info(`[computer] ${msg}`);

  api.registerTool({
    name: "computer_windows",
    description:
      "列出当前所有可见窗口（标题 / 进程 / hwnd）。这是操作任意桌面应用的第一步：先找到目标窗口，再用 computer_state 读它的控件。",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: async (_input, ctx) => {
      if (abortRequested()) return fail(abortMessage());
      overlayShow();
      const res = await runDriver(["-Action", "windows"], ctx.signal);
      if (!res.ok) return fail(`列窗口失败：${res.error ?? "未知错误"}`);
      const list = res.windows ?? [];
      if (!list.length) return ok("没有可见窗口");
      return ok(
        ["hwnd\t进程\t标题", ...list.map((w) => `${w.hwnd}\t${w.process}\t${w.title}`)].join("\n"),
      );
    },
  });

  api.registerTool({
    name: "computer_state",
    description:
      "读取目标窗口的完整状态：窗口矩形 + 无障碍控件树（每个控件带 index / 类型 / 名字 / 位置）+ 窗口截图。后台完成，不抢焦点、不需要窗口在前台。操作前必须调它拿控件索引。",
    parameters: {
      type: "object",
      properties: {
        window: { type: "string", description: "窗口标题片段或 hwnd" },
        limit: { type: "integer", description: "最多返回控件数，默认 200" },
        withImage: { type: "boolean", description: "是否附带窗口截图，默认 true" },
      },
      required: ["window"],
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      if (abortRequested()) return fail(abortMessage());
      overlayShow();
      const args = [
        "-Action",
        "state",
        "-Window",
        String(input.window ?? ""),
        "-Limit",
        String(Number(input.limit ?? 200)),
      ];
      if (input.withImage !== false) args.push("-WithImage");

      const res = await runDriver(args, ctx.signal);
      if (!res.ok) return fail(`读取窗口状态失败：${res.error ?? "未知错误"}`);

      const nodes = res.nodes ?? [];
      const header = [
        `窗口「${res.title}」 hwnd=${res.count !== undefined ? "" : ""}`,
        `矩形 ${res.rect?.w}×${res.rect?.h} @ (${res.rect?.x},${res.rect?.y})`,
        `前台：${res.foreground ? "是" : "否（仍在后台操作）"}`,
        `控件 ${nodes.length} 个：`,
      ];
      const rows = nodes.map(
        (n) =>
          `  [${n.index}] ${n.type}${n.name ? ` "${n.name}"` : ""}${
            n.aid ? ` aid=${n.aid}` : ""
          }${n.rect ? ` @(${n.rect.x},${n.rect.y}) ${n.rect.w}×${n.rect.h}` : ""}`,
      );

      const tail: string[] = [];
      if (res.imagePath) tail.push(`\n窗口截图：${res.imagePath}`);
      if (res.imageError) tail.push(`\n截图失败：${res.imageError}`);

      return ok([header.join("\n"), ...rows, ...tail].join("\n"));
    },
  });

  api.registerTool({
    name: "computer_act",
    description:
      "按 computer_state 返回的控件索引精确操作：invoke（点击按钮）/ set_value（设置输入框文本）/ toggle / select / focus。接管模式：先把目标窗口切前台，再执行 UIA；拿不到 pattern 时用真实鼠标点击控件中心。",
    parameters: {
      type: "object",
      properties: {
        window: { type: "string", description: "窗口标题片段或 hwnd" },
        index: { type: "integer", description: "computer_state 里的控件序号" },
        kind: {
          type: "string",
          enum: ["invoke", "set_value", "toggle", "select", "focus"],
          description: "默认 invoke",
        },
        value: { type: "string", description: "set_value 时写入的文本" },
      },
      required: ["window", "index"],
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      if (abortRequested()) return fail(abortMessage());
      overlayShow();
      const index = Number(input.index);
      const args = [
        "-Action",
        "act",
        "-Window",
        String(input.window ?? ""),
        "-Index",
        String(index),
        "-Kind",
        String(input.kind ?? "invoke"),
        "-Value",
        String(input.value ?? ""),
        "-Foreground",
      ];

      // 先拿位置，让虚拟光标飞到控件上（视觉反馈）
      const state = await runDriver(
        ["-Action", "state", "-Window", String(input.window ?? ""), "-Limit", String(index + 1)],
        ctx.signal,
      );
      const node = state.nodes?.find((n) => n.index === index);
      const rect = node?.rect;
      // 控件没有 rect 时退到窗口中心，至少让用户看到接管光标落在哪
      const target = rect
        ? {
            x: rect.x + Math.round(rect.w / 2),
            y: rect.y + Math.round(rect.h / 2),
            w: rect.w,
            h: rect.h,
          }
        : state.rect
          ? {
              x: state.rect.x + Math.round(state.rect.w / 2),
              y: state.rect.y + Math.round(state.rect.h / 2),
              w: 40,
              h: 26,
            }
          : null;
      if (target) void flyCursor(target.x, target.y, true, target);

      const res = await runDriver(args, ctx.signal);
      // 点击动作已完成 → 抬起：指针从「按下」状态回弹
      overlayRelease();
      if (!res.ok) {
        if (res.error === "stale_element_token") {
          return fail(
            `控件索引 ${index} 已失效（界面变了）。先重新调用 computer_state 再操作。`,
          );
        }
        if (res.error === "background_unavailable") {
          return fail(
            `后台无法操作这个控件：${res.message ?? ""}。若确实必要，可改用 computer_click_at 指定坐标。`,
          );
        }
        return fail(`操作失败：${res.error ?? "未知错误"}`);
      }

      const parts = [`已${res.via ?? "执行"}：${res.type ?? ""}${res.name ? ` "${res.name}"` : ""}`];
      if (res.note) parts.push(`（${res.note}）`);
      if (res.foregroundPreserved === false) parts.push("⚠ 前台被切换过");
      parts.push("→ 建议再调 computer_state 确认结果");
      return ok(parts.join(" "));
    },
  });

  api.registerTool({
    name: "computer_click_at",
    description:
      "按屏幕坐标真实点击（前台接管，鼠标会真的移过去按下）。用于画布、网页、拿不到控件索引的目标。",
    parameters: {
      type: "object",
      properties: {
        window: { type: "string", description: "窗口标题片段或 hwnd" },
        x: { type: "number" },
        y: { type: "number" },
      },
      required: ["window", "x", "y"],
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      if (abortRequested()) return fail(abortMessage());
      overlayShow();
      void flyCursor(Number(input.x), Number(input.y), true);
      const res = await runDriver(
        [
          "-Action",
          "click_at",
          "-Window",
          String(input.window ?? ""),
          "-X",
          String(Number(input.x)),
          "-Y",
          String(Number(input.y)),
          "-Foreground",
        ],
        ctx.signal,
      );
      overlayRelease();
      if (!res.ok) return fail(`坐标点击失败：${res.error ?? "未知错误"}`);
      return ok(`已点击 (${input.x}, ${input.y})，方式：${res.via ?? "未知"}`);
    },
  });

  api.registerTool({
    name: "computer_keys",
    description:
      "向窗口发送按键（SendKeys 语法，如 ^a、{ENTER}）。接管模式：先把目标窗口切到前台，再发送真实按键。",
    parameters: {
      type: "object",
      properties: {
        window: { type: "string", description: "窗口标题片段或 hwnd" },
        keys: { type: "string", description: "SendKeys 语法" },
        deliveryMode: {
          type: "string",
          enum: ["background", "foreground"],
          description: "默认 foreground（接管）；background 走后台消息投递",
        },
      },
      required: ["window", "keys"],
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      if (abortRequested()) return fail(abortMessage());
      overlayShow();
      const delivery = input.deliveryMode === "background" ? "background" : "foreground";
      // 先把虚拟光标飞到当前焦点控件，SendKeys 才有“点在这里”的视觉反馈
      const focus = await runDriver(
        ["-Action", "focusrect", "-Window", String(input.window ?? "")],
        ctx.signal,
      );
      if (focus.ok && focus.rect) {
        void flyCursor(
          focus.rect.x + Math.round(focus.rect.w / 2),
          focus.rect.y + Math.round(focus.rect.h / 2),
          true,
          { w: focus.rect.w, h: focus.rect.h },
        );
      }
      const res = await runDriver(
        [
          "-Action",
          "keys",
          "-Window",
          String(input.window ?? ""),
          "-Keys",
          String(input.keys ?? ""),
          "-Delivery",
          delivery,
        ],
        ctx.signal,
      );
      overlayRelease();
      if (!res.ok) {
        return fail(`按键失败：${res.error ?? "未知错误"}`);
      }
      return ok(`已发送按键 ${res.keys ?? input.keys}（${res.via ?? ""}）`);
    },
  });

  api.registerTool({
    name: "computer_type",
    description:
      "输入文本。优先用 computer_act 的 set_value 直接写输入框；这个工具会切前台后用真实键盘输入。",
    parameters: {
      type: "object",
      properties: {
        window: { type: "string", description: "窗口标题片段或 hwnd" },
        text: { type: "string" },
        deliveryMode: {
          type: "string",
          enum: ["background", "foreground"],
          description: "默认 foreground（接管）；background 走后台消息投递",
        },
      },
      required: ["window", "text"],
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      if (abortRequested()) return fail(abortMessage());
      overlayShow();
      const delivery = input.deliveryMode === "background" ? "background" : "foreground";
      const focus = await runDriver(
        ["-Action", "focusrect", "-Window", String(input.window ?? "")],
        ctx.signal,
      );
      if (focus.ok && focus.rect) {
        void flyCursor(
          focus.rect.x + Math.round(focus.rect.w / 2),
          focus.rect.y + Math.round(focus.rect.h / 2),
          true,
          { w: focus.rect.w, h: focus.rect.h },
        );
      }
      const res = await runDriver(
        [
          "-Action",
          "type",
          "-Window",
          String(input.window ?? ""),
          "-Value",
          String(input.text ?? ""),
          "-Delivery",
          delivery,
        ],
        ctx.signal,
      );
      overlayRelease();
      if (!res.ok) {
        return fail(`输入失败：${res.error ?? "未知错误"}`);
      }
      return ok(`已输入 ${res.length ?? 0} 字符（${res.via ?? ""}）`);
    },
  });

  api.registerTool({
    name: "computer_window_activate",
    description: "把目标窗口切到前台（真实接管）。后续点击/按键都发给它。",
    parameters: {
      type: "object",
      properties: {
        window: { type: "string", description: "窗口标题片段或 hwnd" },
      },
      required: ["window"],
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      if (abortRequested()) return fail(abortMessage());
      overlayShow();
      const res = await runDriver(
        ["-Action", "activate", "-Window", String(input.window ?? "")],
        ctx.signal,
      );
      if (!res.ok) return fail(`激活窗口失败：${res.error ?? "未知错误"}`);
      return ok(`已切到前台：${res.foreground ? "是" : "否"}`);
    },
  });

  api.registerTool({
    name: "computer_scroll",
    description:
      "在目标窗口的指定位置滚动滚轮（真实输入）。delta 为正向上、为负向下，单位是滚轮格。",
    parameters: {
      type: "object",
      properties: {
        window: { type: "string", description: "窗口标题片段或 hwnd" },
        x: { type: "number", description: "滚动位置屏幕坐标，省略则用窗口中心" },
        y: { type: "number" },
        delta: { type: "integer", description: "滚轮格数，正上负下，默认 3" },
      },
      required: ["window"],
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      if (abortRequested()) return fail(abortMessage());
      overlayShow();
      const x = Number(input.x ?? -1);
      const y = Number(input.y ?? -1);
      if (x >= 0 && y >= 0) void flyCursor(x, y, false);
      const res = await runDriver(
        [
          "-Action",
          "scroll",
          "-Window",
          String(input.window ?? ""),
          "-X",
          String(x),
          "-Y",
          String(y),
          "-Delta",
          String(Number(input.delta ?? 3)),
        ],
        ctx.signal,
      );
      if (!res.ok) return fail(`滚动失败：${res.error ?? "未知错误"}`);
      return ok(`已滚动 ${res.delta ?? input.delta} 格`);
    },
  });

  api.registerTool({
    name: "computer_drag",
    description: "从起点拖到终点（真实鼠标按下、移动、松开）。用于拖文件、拖滑块、框选。",
    parameters: {
      type: "object",
      properties: {
        window: { type: "string", description: "窗口标题片段或 hwnd" },
        fromX: { type: "number" },
        fromY: { type: "number" },
        toX: { type: "number" },
        toY: { type: "number" },
      },
      required: ["window", "fromX", "fromY", "toX", "toY"],
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      if (abortRequested()) return fail(abortMessage());
      overlayShow();
      void flyCursor(Number(input.fromX), Number(input.fromY), false);
      const res = await runDriver(
        [
          "-Action",
          "drag",
          "-Window",
          String(input.window ?? ""),
          "-X",
          String(Number(input.fromX)),
          "-Y",
          String(Number(input.fromY)),
          "-X2",
          String(Number(input.toX)),
          "-Y2",
          String(Number(input.toY)),
        ],
        ctx.signal,
      );
      if (!res.ok) return fail(`拖拽失败：${res.error ?? "未知错误"}`);
      return ok(`已拖拽 (${input.fromX},${input.fromY}) → (${input.toX},${input.toY})`);
    },
  });

  api.registerTool({
    name: "computer_clipboard",
    description: "读写系统剪贴板。mode=get 读取文本；mode=set 写入 text。",
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["get", "set"], description: "默认 get" },
        text: { type: "string", description: "mode=set 时要写入的文本" },
      },
      required: [],
      additionalProperties: false,
    },
    execute: async (input, ctx) => {
      if (abortRequested()) return fail(abortMessage());
      overlayShow();
      const mode = String(input.mode ?? "get");
      const res = await runDriver(
        ["-Action", "clipboard", "-Mode", mode, "-Value", String(input.text ?? "")],
        ctx.signal,
      );
      if (!res.ok) return fail(`剪贴板操作失败：${res.error ?? "未知错误"}`);
      if (mode === "set") return ok(`已写入剪贴板 ${res.length ?? 0} 字符`);
      return ok(`剪贴板内容：\n${res.text ?? ""}`);
    },
  });

  api.registerCommand({
    name: "computer",
    description: "电脑控制：用无障碍树操作任意桌面应用，后台执行不打断用户。",
    run: (args) => {
      const task = args.trim();
      return [
        "[电脑控制] 严格按 takeover 流程执行，不要用 run_command 模拟鼠标/屏幕操作：",
        "1. computer_windows 找到目标窗口；",
        "2. computer_state 读控件树（带 index）和窗口截图；",
        "3. computer_act 按 index 操作：按钮用 invoke，输入框用 set_value；",
        "4. 需要坐标点击/滚动/拖拽时用 computer_click_at / computer_scroll / computer_drag；",
        "5. 每步之后重新 computer_state 确认界面变化；",
        "6. 每次动作都会真实接管前台并注入鼠标键盘，屏幕四周会泛光、顶部有控制浮窗；",
        "7. 用户按 ESC 会立即中断，收到中断错误后必须停手，把控制权交还用户。",
        task ? `\n用户指令：${task}` : "\n具体需求见对话上下文。",
      ].join("\n");
    },
  });

  log("cua-driver style tools registered");
};

export default computerControlPlugin;