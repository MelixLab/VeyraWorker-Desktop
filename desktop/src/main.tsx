import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { setupI18n } from "./i18n";
import "./theme/tokens.css";
import "./theme/palettes.css";
import "./theme/base.css";
import "./theme/code-highlight.css";
import "@xterm/xterm/css/xterm.css";

const root = document.getElementById("root");
if (!root) throw new Error("Root element not found");

// 亚克力窗口：首帧前就把透明背板标记好，避免闪一下实色底
if (window.veyra?.acrylic) document.documentElement.dataset.backdrop = "acrylic";

// 语言必须在首帧前就绪，否则非中文用户会先看到一屏中文再跳走
setupI18n();

/**
 * 隐藏 WebView2 默认右键菜单（刷新 / 另存为 / 检查等）。
 *
 * 只在主文档冒泡阶段拦截：React 自绘菜单挂在 root 上，先于 document 执行，
 * 不受影响；输入框、文本域和可编辑区保留原生菜单（撤销 / 粘贴 / 拼写检查）。
 * 插件 iframe 是独立文档，收不到这里的事件，仍使用 WebView2 默认菜单。
 */
document.addEventListener("contextmenu", (event) => {
  const target = event.target as Element | null;
  if (target?.closest?.("input, textarea, [contenteditable]:not([contenteditable='false'])")) {
    return;
  }
  event.preventDefault();
});

createRoot(root).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
