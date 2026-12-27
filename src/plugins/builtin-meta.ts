/**
 * 内置插件元数据（Logo / 显示名 / 介绍 / 详情）。
 *
 * 内置插件不在市场索引里，桌面端「已加载插件」列表拿不到市场条目的
 * 图标与描述，会退化成字母兜底图标 + 「暂无介绍」。这里随包内置一份
 * 元数据，由 loader 填进 PluginDescriptor（iconUrl 直接给 dataUrl，
 * src / dist 布局通用，不依赖额外资源文件拷贝）；详情页的使用说明
 * 由服务端 /marketplace/detail 的 builtin 兜底分支返回。
 *
 * 图标风格与市场图标一致：48×48、rx=12、#181818 圆角方块 + 品牌色 glyph。
 */
export type BuiltinPluginMeta = {
  /** 列表显示名（缺省显示插件 id） */
  displayName: string;
  /** 一行介绍（插件页「暂无介绍」处展示） */
  description: string;
  /** SVG 源码（<img> 消费，转 dataUrl 下发） */
  iconSvg: string;
  /** 详情页使用说明（markdown；经 /marketplace/detail 的 builtin 兜底返回） */
  detail: string;
  /** 市场详情兜底条目的 tags */
  tags?: string[];
};

/** 电脑控制：屏幕 + 光标（屏内十字准星），品牌青蓝。 */
const COMPUTER_CONTROL_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="12" fill="#181818"/><rect x="10" y="12" width="28" height="19" rx="2.5" fill="none" stroke="#4CC2FF" stroke-width="2.4"/><path d="M24 31v6M17 37h14" fill="none" stroke="#4CC2FF" stroke-width="2.4" stroke-linecap="round"/><circle cx="24" cy="21.5" r="6.5" fill="none" stroke="#4CC2FF" stroke-width="2.2"/><path d="M24 13v17M15.5 21.5h17" stroke="#4CC2FF" stroke-width="2.2" stroke-linecap="round"/></svg>`;


const COMPUTER_CONTROL_DETAIL = `让 agent 真正接管这台电脑：用无障碍树（UIA）操作任意桌面应用，必要时回退到真实鼠标键盘；共 10 个 \`computer_*\` 工具。接管期间屏幕泛蓝光、顶部有控制浮窗、Agent 光标可见，按 ESC 立即中断。

## 工作方式

1. \`computer_windows\` 找到目标窗口；
2. \`computer_state\` 读取窗口控件树（带 index）和窗口截图；
3. \`computer_act\` 按 index 精确操作：按钮 invoke、输入框 set_value、toggle/select/focus；
4. 需要坐标操作时用 \`computer_click_at\` / \`computer_scroll\` / \`computer_drag\`；按键/输入用 \`computer_keys\` / \`computer_type\`；
5. \`computer_window_activate\` 切前台，\`computer_clipboard\` 读写文本剪贴板；
6. 每步之后重新 \`computer_state\` 确认界面变化。

## 接管层

- 接管期间常驻视觉层：屏幕泛光 + 自定义光标 + “正在控制你的电脑”浮窗；
- 模型思考时指针会轻微抖动；执行动作时指针沿弧线飞向目标；
- 用户按 **ESC** 立即中止，本回合内不再执行任何 computer_* 操作。

## 已知边界

- 仅支持 Windows；需要桌面会话（锁屏 / 远程会话断开时截图为黑屏或失败）
- 以管理员身份运行的窗口收不到普通权限的注入输入（UIPI 系统限制）
- 个别应用（全屏独占 / 反作弊 / 部分游戏）对合成输入不敏感
- 打字用剪贴板粘贴实现，剪贴板文本会被临时替换（尽力恢复）

## 授权模型

**在插件页启用本插件 = 授权 agent 控制这台电脑**，工具调用不再逐次弹审批；会话时间线里每个动作可见、可中止。不需要时在插件页停用即可。
`;

/** 技能与插件创作：火花（lucide sparkles 风格），品牌琥珀。 */
const EXTENSION_AUTHORING_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="12" fill="#181818"/><g transform="translate(11.4,11.4) scale(1.05)" fill="none" stroke="#F5C451" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/><path d="M4 17v2"/><path d="M5 18H3"/></g></svg>`;

const EXTENSION_AUTHORING_DETAIL = `让 agent 直接帮你**新建技能或插件**，创建完就是已安装、可用的状态。

## 它能做什么

- **创建技能**（\`create_skill\`）：把一套流程或知识写成 \`SKILL.md\`，安装到 \`~/.veyra-worker/skills/<id>/\`。创建后出现在输入框 \`/\` 面板与「我的」，下一轮对话起进入技能索引。
- **创建插件**（\`create_plugin\`）：生成单文件插件，安装到 \`~/.veyra-worker/plugins/<id>.ts\`，写入后热重载插件系统，新工具下一轮即可调用。可在「已加载插件」与「我的」看到。

## 安全边界

- 插件是**任意代码**：\`create_plugin\` 每次调用都会弹审批，确认后才落盘并加载；不需要时在插件页停用或卸载。
- 只覆盖本功能创建的产物：已有同名技能/插件若不是 AI 创建的、或来自市场/内置，一律拒绝覆盖。
- 技能创建会让上下文里的技能索引变化一次（下一轮生效）。
- 当前只支持单文件插件；需要 UI 面板或多文件目录的插件请手动放置。

## 使用方式

对话里直接说「帮我做一个技能：……」「帮我加一个统计字数的插件」，模型会确认需求并调用对应工具；内置技能「技能与插件创作」里有完整的调用约定与插件 API 示例。
`;

export const BUILTIN_PLUGIN_META: Record<string, BuiltinPluginMeta> = {
  "computer-control": {
    displayName: "电脑控制",
    description:
      "让 agent 真正接管这台电脑：用无障碍树操作任意桌面应用（10 个 computer_* 工具），接管期间有泛光/光标/浮窗，按 ESC 立即中止。启用插件即授权 agent 控机。",
    iconSvg: COMPUTER_CONTROL_SVG,
    detail: COMPUTER_CONTROL_DETAIL,
    tags: ["computer", "windows", "automation"],
  },
  "extension-authoring": {
    displayName: "技能与插件创作",
    description:
      "让 AI 直接帮你新建技能或插件：技能写入 ~/.veyra-worker/skills 并即刻可用，插件写入 ~/.veyra-worker/plugins 后热重载加载。插件是任意代码，创建前会弹审批。",
    iconSvg: EXTENSION_AUTHORING_SVG,
    detail: EXTENSION_AUTHORING_DETAIL,
    tags: ["skill", "plugin", "authoring"],
  },
};

/** SVG 源码 → dataUrl（<img> 走不了 Bearer 头，随 JSON 返回最简单）。 */
export function iconSvgToDataUrl(svg: string): string {
  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}

/** 取内置插件元数据；非内置 id 返回 undefined。 */
export function builtinMeta(pluginId: string): BuiltinPluginMeta | undefined {
  return BUILTIN_PLUGIN_META[pluginId];
}

/** 市场索引 not_found 时的内置详情兜底：合成 MarketplaceItem + 详情 markdown。 */
export function builtinDetailFallback(
  id: string,
): { item: Record<string, unknown>; detail: string } | null {
  const meta = builtinMeta(id);
  if (!meta) return null;
  return {
    item: {
      id,
      type: "plugin",
      name: meta.displayName,
      description: meta.description,
      category: "内置",
      source: "builtin",
      tags: meta.tags ?? [],
      version: "1.0",
    },
    detail: meta.detail,
  };
}
