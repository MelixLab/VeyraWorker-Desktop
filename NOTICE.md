# NOTICE — 归属与修改声明

本项目 **VeyraWorker** 是对开源项目 **MeowCode** 的二次开发（衍生作品）。

## 上游项目

| 项 | 内容 |
| --- | --- |
| 项目名 | MeowCode |
| 原作者 | MuLiuSaMa（木流） |
| 上游仓库 | https://github.com/MuLiuSaMa/MeowCode |
| 上游版本 | 1.6.0 |
| 开源协议 | GNU General Public License v3.0 or later（GPL-3.0-or-later） |

上游的协议全文见本仓库根目录的 [`LICENSE`](./LICENSE)，该文件是上游
`LICENSE` 的原样副本，未作任何改动。

## 本项目

| 项 | 内容 |
| --- | --- |
| 项目名 | VeyraWorker |
| 作者 | MEMZUAC |
| 仓库 | https://github.com/MelixLab/VeyraWorker |
| 协议 | GPL-3.0-or-later（与上游一致） |
| 状态 | 开发中 |

## 修改声明（GPL-3.0 §5(a)）

VeyraWorker 在上游 MeowCode 1.6.0 的基础上做了以下实质性修改。按 GPL-3.0
第 5 条要求，此处标注修改事实与日期。

**修改起始日期：2026 年**

### 架构层面

- 桌面外壳由 Electron 替换为 **Tauri 2（Rust）**：
  - 新增 `src-tauri/`：Rust 主进程，负责窗口、托盘、sidecar 生命周期、
    设置读写、云端登录与模型同步。
  - 前端 React 代码保留，通过自写的 `desktop/src/meow-bridge.ts` 把原先
    Electron 的 `window.meow` IPC 接口桥接到 Tauri 的 `invoke` 命令。
  - Node 后端保留为 sidecar 进程，由 Rust 侧拉起并通过 HTTP + SSE 通信。

### 功能层面

- 接入凌汐云端账号体系（OAuth 2.0 + PKCE）、云端模型列表与节点选线。
- 新增云端网页搜索与抓取（`host/deepseek.mjs`），走账号登录、按积分计费。
- 新增积分显示：按 token × 倍率实时计算每轮消耗。
- 重写电脑控制（CUA）能力：Windows UIA 驱动、Dubins 路径光标动画、
  后台点击的前台防护（foreground-steal shield）。
- 移除设置页的 Claude Code Hooks 配置页面与对应内置插件。
- 品牌与图标替换为 VeyraWorker 自有资源。
- 数据目录由 `%APPDATA%\MeowCode` 改为 `%APPDATA%\VeyraWorker`（启动时
  自动迁移旧目录）。

### 未修改的部分

- Node agent 内核（`src/agent/`）、插件系统（`src/plugins/`）、
  HTTP 服务（`src/server/`）的绝大部分逻辑沿用上游。

## 第三方组件

本仓库包含若干第三方技能与依赖，各自的协议声明保留在对应目录下的
`LICENSE` / `LICENSE.txt` / `LICENSE.md` 文件中，未作改动。可用下面的命令
列出全部：

```bash
git ls-files | grep -i license
```

主要第三方依赖的协议见 `package.json` 与 `pnpm-lock.yaml`。

## 协议义务

按 GPL-3.0 分发本软件时，你必须：

1. 保留本 NOTICE 与 `LICENSE` 文件；
2. 若修改了代码，标注修改内容与日期；
3. 以 GPL-3.0-or-later 分发衍生作品；
4. 向接收者提供完整对应源码。

## 联系方式

上游作者：MuLiuSaMa（https://github.com/MuLiuSaMa）
本项目作者：MEMZUAC
