# VeyraWorker 移动工作区 · Android 7+

安装：`adb install -r VeyraMobile-debug.apk`。这是调试签名包，不是生产发布包。

## 手机账号与云端聊天

点击「使用浏览器登录」，在系统浏览器授权后返回 Work。主站地址和公开客户端 ID 分别由构建环境 `LINGXI_ANDROID_ORIGIN`、`LINGXI_ANDROID_PUBLIC_CLIENT_ID` 提供；不要填客户端密钥或 API key。缺配置的构建不能登录，但仍可配对电脑。服务端须允许此公开客户端使用动态 IPv6 回环回调 `http://[::1]:<port>/callback` 和 `profile agent` 权限；不支持时需要站方登记，不能改用桌面令牌。

依据 `host/auth.mjs` 的 `/oauth/authorize`、`/oauth/token` 实施系统浏览器 PKCE S256 登录。手机仅保存 Android Keystore AES-GCM 加密的用户访问令牌及有效期，不保存刷新令牌；过期重新登录。「账号与设备 → 退出本机账号」删除本地会话，不会注销系统浏览器，也不会撤销独立配对身份。依据 `host/cloud-providers.mjs` 和 `src/agent/provider.ts`：主站 `GET /api/v1/agent/me` 获取本账号可用模型；仅手动点发送时才请求 `POST /v1/chat/completions`，并带 `stream:true` 让回复逐字出现（网关忽略流式时自动回落到整包 JSON）。消息仅在内存中；这不代表服务端不留存。云端调用可能扣费。

## 可选电脑模式（无需登录）

输入中继的 HTTPS 源地址（无路径）与 **CONTROL_TOKEN**，保留「使用控制令牌」勾选。只浏览时可取消勾选，使用 READ_TOKEN。令牌权限由中继校验，勾选框不会提升权限。普通 HTTPS 连接需要 Android 信任的证书；原有的[电脑配对](PAIRING.md)仍使用独立的证书校验。

打开「工作区」切换会话或点「＋ 新建对话」。也可在首页直接输入第一条消息。箭头发送，桌面回复随同步更新。没有删除操作。应用不保存聊天、草稿或手动令牌；离开前台会清空快照，返回时重新获取。配对身份可恢复，断开配对后会移除。

## 中继约定

先订阅 `GET /v1/events`，再获取 `GET /v1/sessions` 与所选会话详情。`change` 事件触发快照更新；不把 SSE 注释当消息。断流只自动重连读请求。

控制请求为 `POST /v1/commands`，使用 `Authorization: Bearer CONTROL_TOKEN` 和 JSON。新建发送 `{type:"create",requestId}`（首页首条消息另带 `text`），续聊发送 `{type:"send",requestId,sessionId,text}`。每次用户提交生成新的 UUID。成功响应为 2xx JSON `{sessionId}`；命令不跟随重定向、不排队、不自动重发。超时或连接中断不代表桌面没有执行，先查看会话再决定是否重试。

## USB 本地测试（仅 debug）

1. 在自己的电脑上启动仅监听回环地址的测试中继 `127.0.0.1:8787`，配置测试令牌并接入支持控制命令的桌面端。
2. 连接已授权 USB 调试的设备，运行 `adb reverse tcp:8787 tcp:8787`。
3. 在应用的**令牌连接**入口输入精确地址 `http://127.0.0.1:8787`。这是唯一明文例外，无代理、无重定向。`localhost`、局域网 IP、其他端口和带路径的 HTTP 地址均不接受；release 和配对入口仅接受 HTTPS。
4. 新建空对话并发送消息，检查桌面渐进回复。回复期间切换会话，不应串屏；断开桌面控制端后发送一次，应提示失败且不重复发送。退出再进入前台，确认重新同步。测试结束运行 `adb reverse --remove tcp:8787`。

## 构建与验证

JDK 17、Android SDK 35、Gradle 8.11.1。在此目录运行 `gradle assembleDebug`，产物在 `build/outputs/apk/debug/`。使用 Android build-tools 的 `apksigner verify --verbose --print-certs VeyraMobile-debug.apk` 验证分发包。

界面沿用 `desktop/src/theme/tokens.css` 的深色画布、语义色与黑白表面，使用桌面 `logo-cat.webp`，将 `ChatHeader`、`EmptyHero`、`UserBubble` 的右下小圆角和 `Composer` 固定输入区适配为原生触控组件。
