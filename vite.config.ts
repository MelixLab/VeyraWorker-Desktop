import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";

/**
 * 在入口模块最前面注入 Tauri 桥。
 *
 * 原版由 Electron preload 在页面脚本之前注入 window.meow；Tauri 没有 preload。
 * 这里在构建期给入口模块前置一行 import，让 window.meow 在 App 挂载前就位。
 * 只改内存里的模块，磁盘上的原前端源码一行不动。
 */
function injectBridge(): Plugin {
  const entryRe = /desktop[\\/]src[\\/]main\.tsx$/;
  return {
    name: "meow-inject-bridge",
    enforce: "pre",
    transform(code, id) {
      if (!entryRe.test(id)) return null;
      if (code.includes("meow-bridge")) return null;
      return {
        code: `import "./meow-bridge";\n${code}`,
        map: null,
      };
    },
  };
}

export default defineConfig({
  root: fileURLToPath(new URL("./desktop", import.meta.url)),
  plugins: [injectBridge(), react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: "127.0.0.1",
    // Vite 8 会把这个开关编进 HMR 客户端，不显式给出会替换成 undefined
    forwardConsole: false,
    watch: { ignored: ["**/src-tauri/**", "**/src/**", "**/node_modules/**"] },
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./desktop/src", import.meta.url)),
    },
  },
  build: {
    target: "chrome110",
    outDir: fileURLToPath(new URL("./dist-ui", import.meta.url)),
    emptyOutDir: true,
    sourcemap: true,
  },
  test: {
    /*
     * 这两个测试测的是 desktop/update-download.cjs 与 desktop/main.cjs ——
     * 它们随 Electron 外壳一起删掉了（更新与窗口逻辑现在在 src-tauri 的 Rust 侧）。
     * 留在默认扫描里只会每次都红，且无法通过改测试修复，直接排除。
     */
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/dist-ui/**",
      "**/src-tauri/**",
      "src/update-download.test.ts",
      "src/update-check.test.ts",
    ],
  },
});