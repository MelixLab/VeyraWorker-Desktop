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
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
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

/** 虚拟光标动画（CUA 风格）：不阻塞动作，纯视觉反馈 */
function cursorOverlayScript(): string | null {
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
 * 这个 overlay 是独立进程 + 分层窗口，任何一步失败都只会让动画不见，
 * 不会影响真正的 UIA 动作，所以这里全部吞掉异常。
 */
async function flyCursor(
  x: number,
  y: number,
  click: boolean,
  target?: { w: number; h: number },
): Promise<void> {
  const script = cursorOverlayScript();
  if (!script || x < 0 || y < 0) return;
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

async function runDriver(
  args: string[],
  signal?: AbortSignal,
): Promise<DriverResult> {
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

function ok(output: string, extra?: Partial<ToolResult>): ToolResult {
  return { ok: true, output, ...extra };
}

function fail(output: string): ToolResult {
  return { ok: false, output };
}

export const computerControlPlugin: PluginFactory = (api: PluginAPI): void => {
  if (process.platform !== "win32") return;
  if (!existsSync(driverPath())) return;

  const log = (msg: string) => api.logger.info(`[computer] ${msg}`);

  api.registerTool({
    name: "computer_windows",
    description:
      "列出当前所有可见窗口（标题 / 进程 / hwnd）。这是操作任意桌面应用的第一步：先找到目标窗口，再用 computer_state 读它的控件。",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: async (_input, ctx) => {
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
      "按 computer_state 返回的控件索引精确操作：invoke（点击按钮）/ set_value（设置输入框文本）/ toggle / select / focus。走 UIA，后台执行，不抢前台、不移动真实鼠标。拿不到 UIA pattern 时自动回落到 PostMessage 后台点击。",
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
    requiresApproval: true,
    execute: async (input, ctx) => {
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
      ];

      // 先拿位置，让虚拟光标飞到控件上（视觉反馈）
      const state = await runDriver(
        ["-Action", "state", "-Window", String(input.window ?? ""), "-Limit", String(index + 1)],
        ctx.signal,
      );
      const node = state.nodes?.find((n) => n.index === index);
      if (node?.rect) {
        void flyCursor(
          node.rect.x + Math.round(node.rect.w / 2),
          node.rect.y + Math.round(node.rect.h / 2),
          true,
          { w: node.rect.w, h: node.rect.h },
        );
      }

      const res = await runDriver(args, ctx.signal);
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
      "按屏幕坐标点击（后备手段）。先做 UIA 命中测试，命中可点击控件就走无障碍；否则用 PostMessage 后台点击。只有 computer_state 里拿不到目标控件时才用它。",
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
    requiresApproval: true,
    execute: async (input, ctx) => {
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
        ],
        ctx.signal,
      );
      if (!res.ok) return fail(`坐标点击失败：${res.error ?? "未知错误"}`);
      return ok(`已点击 (${input.x}, ${input.y})，方式：${res.via ?? "未知"}`);
    },
  });

  api.registerTool({
    name: "computer_keys",
    description:
      "向窗口发送按键（SendKeys 语法，如 ^a、{ENTER}）。默认后台会返回 background_unavailable——Windows 的后台按键不可靠，需要时显式传 deliveryMode=\"foreground\"。",
    parameters: {
      type: "object",
      properties: {
        window: { type: "string", description: "窗口标题片段或 hwnd" },
        keys: { type: "string", description: "SendKeys 语法" },
        deliveryMode: {
          type: "string",
          enum: ["background", "foreground"],
          description: "默认 background",
        },
      },
      required: ["window", "keys"],
      additionalProperties: false,
    },
    requiresApproval: true,
    execute: async (input, ctx) => {
      const res = await runDriver(
        [
          "-Action",
          "keys",
          "-Window",
          String(input.window ?? ""),
          "-Keys",
          String(input.keys ?? ""),
          "-Delivery",
          String(input.deliveryMode ?? "background"),
        ],
        ctx.signal,
      );
      if (!res.ok) {
        if (res.error === "background_unavailable") {
          return fail(`${res.message ?? "后台按键不可用"}（可显式传 deliveryMode="foreground"）`);
        }
        return fail(`按键失败：${res.error ?? "未知错误"}`);
      }
      return ok(`已发送按键 ${res.keys ?? input.keys}（${res.via ?? ""}）`);
    },
  });

  api.registerTool({
    name: "computer_type",
    description:
      "输入文本。优先用 computer_act 的 set_value 直接写输入框（后台、可靠）；这个工具是后备，默认后台会返回 background_unavailable。",
    parameters: {
      type: "object",
      properties: {
        window: { type: "string", description: "窗口标题片段或 hwnd" },
        text: { type: "string" },
        deliveryMode: {
          type: "string",
          enum: ["background", "foreground"],
          description: "默认 background",
        },
      },
      required: ["window", "text"],
      additionalProperties: false,
    },
    requiresApproval: true,
    execute: async (input, ctx) => {
      const res = await runDriver(
        [
          "-Action",
          "type",
          "-Window",
          String(input.window ?? ""),
          "-Value",
          String(input.text ?? ""),
          "-Delivery",
          String(input.deliveryMode ?? "background"),
        ],
        ctx.signal,
      );
      if (!res.ok) {
        if (res.error === "background_unavailable") {
          return fail(
            `${res.message ?? "后台输入不可用"}。优先改用 computer_act 的 set_value。`,
          );
        }
        return fail(`输入失败：${res.error ?? "未知错误"}`);
      }
      return ok(`已输入 ${res.length ?? 0} 字符（${res.via ?? ""}）`);
    },
  });

  api.registerCommand({
    name: "computer",
    description: "电脑控制：用无障碍树操作任意桌面应用，后台执行不打断用户。",
    run: (args) => {
      const task = args.trim();
      return [
        "[电脑控制] 严格按 cua-driver 的流程执行，不要用 run_command 模拟鼠标/屏幕操作：",
        "1. computer_windows 找到目标窗口；",
        "2. computer_state 读控件树（带 index）和窗口截图；",
        "3. computer_act 按 index 操作：按钮用 invoke，输入框用 set_value；",
        "4. 每步之后重新 computer_state 确认界面变化；",
        "5. 全程后台执行，不会抢用户的鼠标和前台；若返回 background_unavailable，",
        "   说明这个控件必须前台，评估是否值得，再决定是否显式用 foreground。",
        task ? `\n用户指令：${task}` : "\n具体需求见对话上下文。",
      ].join("\n");
    },
  });

  log("cua-driver style tools registered");
};

export default computerControlPlugin;