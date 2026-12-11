//! 云端登录与模型：转发给 host/bridge.mjs（Veyra 的 OAuth + 云端网关逻辑）。

use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;

use serde_json::Value;
use tauri::State;

/// 子进程隐藏控制台。
///
/// 发布版本 `windows_subsystem = "windows"` 没有控制台，但只要 spawn 一个
/// node.exe / powershell.exe，系统就会给它分配一个新控制台窗口 —— 表现就是
/// 启动时闪一堆黑框。CREATE_NO_WINDOW 让子进程在无窗口模式下运行。
fn hide_console(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

/// 找到 bridge.mjs：开发态在 <工程>/host，打包态在资源目录
fn bridge_script() -> anyhow::Result<PathBuf> {
    if let Ok(dir) = std::env::var("VEYRA_HOST_DIR") {
        let p = PathBuf::from(dir).join("bridge.mjs");
        if p.exists() {
            return Ok(p);
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        // 开发态：往上找工程根
        let mut dir = exe.parent().map(|p| p.to_path_buf());
        while let Some(current) = dir {
            let candidate = current.join("host").join("bridge.mjs");
            if candidate.exists() {
                return Ok(candidate);
            }
            dir = current.parent().map(|p| p.to_path_buf());
        }
        // 打包态：Tauri 会把 ../host 映射成 resources/_up_/host（相对路径的规则），
        // 也兼容直接叫 resources/host 的情况。两种都试。
        if let Some(parent) = exe.parent() {
            for rel in [
                "resources/host/bridge.mjs",
                "resources/_up_/host/bridge.mjs",
                "host/bridge.mjs",
            ] {
                let candidate = parent.join(rel);
                if candidate.exists() {
                    return Ok(candidate);
                }
            }
        }
    }

    anyhow::bail!("找不到 host/bridge.mjs")
}

fn node_binary() -> String {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let candidate = dir.join("node.exe");
            if candidate.exists() {
                return candidate.to_string_lossy().to_string();
            }
        }
    }
    "node".to_string()
}

/// 跑一次 bridge.mjs，返回它输出的 JSON
fn run_bridge(arg: &str) -> Result<Value, String> {
    let script = bridge_script().map_err(|e| e.to_string())?;

    let mut cmd = Command::new(node_binary());
    cmd.arg(&script).arg(arg);
    hide_console(&mut cmd);

    let output = cmd.output().map_err(|e| format!("启动 node 失败：{e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let line = stdout
        .lines()
        .rev()
        .find(|l| l.trim_start().starts_with('{'))
        .ok_or_else(|| {
            let err = String::from_utf8_lossy(&output.stderr);
            format!("bridge 没有输出 JSON。stderr: {err}")
        })?;

    serde_json::from_str(line.trim()).map_err(|e| format!("解析 bridge 输出失败：{e}"))
}

#[tauri::command]
pub async fn veyra_cloud_status() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(|| run_bridge("status"))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn veyra_cloud_login() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(|| run_bridge("login"))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn veyra_cloud_logout() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(|| run_bridge("logout"))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn veyra_cloud_models() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(|| run_bridge("models"))
        .await
        .map_err(|e| e.to_string())?
}

/// 跑 host/cloud-providers.mjs，拿到可直接写进 settings 的 provider 数组
fn run_cloud_providers() -> Result<Value, String> {
    run_host_script("cloud-providers.mjs", "providers")
}

/// 跑一个 host 目录下的脚本，取最后一行 JSON
fn run_host_script(script_name: &str, arg: &str) -> Result<Value, String> {
    let script = bridge_script()
        .map_err(|e| e.to_string())?
        .parent()
        .map(|p| p.join(script_name))
        .ok_or_else(|| "找不到 host 目录".to_string())?;

    if !script.exists() {
        return Err(format!("找不到 host/{script_name}"));
    }

    let mut cmd = Command::new(node_binary());
    cmd.arg(&script).arg(arg);
    hide_console(&mut cmd);

    let output = cmd.output().map_err(|e| format!("启动 node 失败：{e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let line = stdout
        .lines()
        .rev()
        .find(|l| l.trim_start().starts_with('{'))
        .ok_or_else(|| {
            let err = String::from_utf8_lossy(&output.stderr);
            format!("{script_name} 没有输出 JSON。stderr: {err}")
        })?;

    serde_json::from_str(line.trim()).map_err(|e| format!("解析失败：{e}"))
}

/// 账户资料：积分 / 昵称 / 头像 / 额度
///
/// 本地凭据（auth.json）直接读，毫秒级返回，保证重启后不会先闪一下「未登录」；
/// 网络数据（积分/头像/额度）另外起进程去拉，失败就沿用本地缓存。
#[tauri::command]
pub async fn veyra_account() -> Result<Value, String> {
    // 1) 先读本地凭据：这一步永远快，决定「是否已登录」
    let local = crate::store::read_auth_record();
    let logged_in = local
        .get("access_token")
        .and_then(|v| v.as_str())
        .map(|t| !t.is_empty())
        .unwrap_or(false);

    if !logged_in {
        return Ok(serde_json::json!({
            "ok": true,
            "loggedIn": false,
            "credits": 0,
            "nickname": "",
            "avatar": "",
            "level": 0,
            "vip": false,
            "quota": null,
        }));
    }

    // 2) 本地缓存先顶上（上次拉到的积分/昵称/头像）
    let mut base = serde_json::json!({
        "ok": true,
        "loggedIn": true,
        "credits": local.get("credits").and_then(|v| v.as_i64()).unwrap_or(0),
        "nickname": local
            .pointer("/user/nickname")
            .and_then(|v| v.as_str())
            .unwrap_or(""),
        "avatar": local.pointer("/user/avatar").and_then(|v| v.as_str()).unwrap_or(""),
        "level": local.pointer("/user/level").and_then(|v| v.as_i64()).unwrap_or(0),
        "vip": local.pointer("/user/vip").and_then(|v| v.as_bool()).unwrap_or(false),
        "quota": local.get("quota").cloned().unwrap_or(Value::Null),
    });

    // 3) 再尝试拉网络数据；超时或失败就用缓存，绝不把登录态翻成未登录
    let fetched = tauri::async_runtime::spawn_blocking(|| run_host_script("account.mjs", "profile"))
        .await
        .ok()
        .and_then(|r| r.ok());

    if let Some(remote) = fetched {
        if remote.get("loggedIn").and_then(|v| v.as_bool()) == Some(true) {
            if let Some(obj) = base.as_object_mut() {
                for key in ["credits", "nickname", "avatar", "level", "vip", "quota"] {
                    if let Some(value) = remote.get(key) {
                        if !value.is_null() {
                            obj.insert(key.into(), value.clone());
                        }
                    }
                }
            }
        }
    }

    Ok(base)
}

/// 今日签到状态
#[tauri::command]
pub async fn veyra_signin_status() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(|| run_host_script("account.mjs", "signin"))
        .await
        .map_err(|e| e.to_string())?
}

/// 执行签到
#[tauri::command]
pub async fn veyra_signin() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(|| run_host_script("account.mjs", "sign"))
        .await
        .map_err(|e| e.to_string())?
}

/// 线路状态（主站 / 节点 / 是否自动）
#[tauri::command]
pub async fn veyra_routes(
    bridge: State<'_, Arc<crate::bridge::Bridge>>,
) -> Result<Value, String> {
    let result = tauri::async_runtime::spawn_blocking(|| {
        run_host_script_args("routes.mjs", &["status"])
    })
    .await
    .map_err(|e| e.to_string())??;

    // 打开面板时顺便校正 provider 地址，保证界面显示的就是实际在用的节点
    sync_base_from_routes(&result, Some(bridge.inner())).await;
    Ok(result)
}

/// 重新探测线路，并把当前生效节点写进 provider 配置
#[tauri::command]
pub async fn veyra_routes_refresh(
    bridge: State<'_, Arc<crate::bridge::Bridge>>,
) -> Result<Value, String> {
    let result = tauri::async_runtime::spawn_blocking(|| {
        run_host_script_args("routes.mjs", &["refresh"])
    })
    .await
    .map_err(|e| e.to_string())??;

    sync_base_from_routes(&result, Some(bridge.inner())).await;
    Ok(result)
}

/// 固定到某个节点；传 "auto" 回到自动选线
#[tauri::command]
pub async fn veyra_routes_pin(
    origin: String,
    bridge: State<'_, Arc<crate::bridge::Bridge>>,
) -> Result<Value, String> {
    let result = tauri::async_runtime::spawn_blocking(move || {
        run_host_script_args("routes.mjs", &["pin", &origin])
    })
    .await
    .map_err(|e| e.to_string())??;

    sync_base_from_routes(&result, Some(bridge.inner())).await;
    Ok(result)
}

/// 等用户在主站切好节点（轮询），切换成功后把 provider 地址切过去。
///
/// 为什么需要「等」：直连节点只对在主站切换过的设备开放，而我们的 OAuth
/// 令牌是第三方应用令牌，调 /gateway/handoff 会被 403 OAUTH_SCOPE_DENIED
/// 拒绝 —— 客户端没法替用户切。只能引导用户去主站切，这边轮询等它生效。
#[tauri::command]
pub async fn veyra_routes_wait(
    target: String,
    timeout_sec: u64,
    bridge: State<'_, Arc<crate::bridge::Bridge>>,
) -> Result<Value, String> {
    let secs = if timeout_sec == 0 { 20 } else { timeout_sec.min(180) };
    let secs_str = secs.to_string();
    let target_arg = if target.is_empty() {
        "-".to_string()
    } else {
        target.clone()
    };

    let result = tauri::async_runtime::spawn_blocking(move || {
        run_host_script_args("routes.mjs", &["wait", &target_arg, &secs_str])
    })
    .await
    .map_err(|e| e.to_string())??;

    // 接通了才同步 baseUrl：没接通就别动，免得把能用的线路也带跑偏
    let switched = result
        .get("switched")
        .and_then(|v| v.get("ok"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if switched {
        sync_base_from_routes(&result, Some(bridge.inner())).await;
    }
    Ok(result)
}

/// 把 routes 返回的 active 节点写进 settings 里所有 lingxi provider 的 baseUrl，
/// 并热更新到 agent server。
///
/// 不这么做的话，切换节点只改了探测结果，Agent 请求仍然打在主站上 ——
/// 用户看到「切了节点但没生效」。
async fn sync_base_from_routes(result: &Value, bridge: Option<&Arc<crate::bridge::Bridge>>) {
    let active = result.get("active").and_then(|v| v.as_str()).unwrap_or("");
    if active.is_empty() {
        return;
    }

    let mut settings = crate::store::load_settings();
    let mut changed = false;

    if let Some(providers) = settings.get_mut("providers").and_then(|v| v.as_array_mut()) {
        for provider in providers.iter_mut() {
            let is_cloud = provider
                .get("id")
                .and_then(|v| v.as_str())
                .map(|id| id.starts_with("lingxi:"))
                .unwrap_or(false);
            if !is_cloud {
                continue;
            }
            if let Some(obj) = provider.as_object_mut() {
                obj.insert("baseUrl".into(), Value::String(format!("{active}/v1")));
                changed = true;
            }
        }
    }

    if !changed {
        return;
    }

    let _ = crate::store::save_settings(&settings);
    eprintln!("[routes] provider baseUrl -> {active}/v1");

    // 热更新：不重启 server，下一轮对话立刻走新节点
    if let Some(bridge) = bridge {
        let providers = settings
            .get("providers")
            .cloned()
            .unwrap_or(Value::Array(Vec::new()));
        let url = format!("{}/config/providers", bridge.server.url());
        let _ = bridge
            .client
            .put(&url)
            .header("authorization", format!("Bearer {}", bridge.server.token()))
            .json(&serde_json::json!({ "providers": providers }))
            .send()
            .await;
        eprintln!("[routes] 已热更新后端 provider 列表");
    }
}

/// 添加自定义节点
#[tauri::command]
pub async fn veyra_routes_add(origin: String, name: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_host_script_args("routes.mjs", &["add", &origin, &name])
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 移除自定义节点
#[tauri::command]
pub async fn veyra_routes_remove(origin: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_host_script_args("routes.mjs", &["remove", &origin])
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 跑 host 脚本，带多个参数
fn run_host_script_args(script_name: &str, args: &[&str]) -> Result<Value, String> {
    let script = bridge_script()
        .map_err(|e| e.to_string())?
        .parent()
        .map(|p| p.join(script_name))
        .ok_or_else(|| "找不到 host 目录".to_string())?;

    if !script.exists() {
        return Err(format!("找不到 host/{script_name}"));
    }

    let mut cmd = Command::new(node_binary());
    cmd.arg(&script);
    for a in args {
        cmd.arg(a);
    }
    hide_console(&mut cmd);

    let output = cmd.output().map_err(|e| format!("启动 node 失败：{e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let line = stdout
        .lines()
        .rev()
        .find(|l| l.trim_start().starts_with('{'))
        .ok_or_else(|| {
            let err = String::from_utf8_lossy(&output.stderr);
            format!("{script_name} 没有输出 JSON。stderr: {err}")
        })?;

    serde_json::from_str(line.trim()).map_err(|e| format!("解析失败：{e}"))
}

/// 把云端模型写入 settings.providers，并热更新后端
#[tauri::command]
pub async fn veyra_sync_cloud_providers(
    bridge: State<'_, Arc<crate::bridge::Bridge>>,
) -> Result<Value, String> {
    sync_cloud_providers_inner(Some(&bridge)).await
}

/// 内部版本：sidecar 启动前调用，此时 bridge 还不存在（传 None 就跳过热更新）。
pub(crate) async fn veyra_sync_cloud_providers_inner() -> Result<Value, String> {
    sync_cloud_providers_inner(None).await
}

async fn sync_cloud_providers_inner(
    bridge: Option<&crate::bridge::Bridge>,
) -> Result<Value, String> {
    let result = tauri::async_runtime::spawn_blocking(run_cloud_providers)
        .await
        .map_err(|e| e.to_string())??;

    if result.get("ok").and_then(|v| v.as_bool()) != Some(true) {        return Err(result
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("云端未登录")
            .to_string());
    }

    let cloud = result
        .get("providers")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    // 保留用户自己配的服务商，只替换 lingxi: 前缀的那些
    let mut settings = crate::store::load_settings();
    let mut merged: Vec<Value> = settings
        .get("providers")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|p| {
                    !p.get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .starts_with("lingxi:")
                })
                .cloned()
                .collect()
        })
        .unwrap_or_default();

    // 云端模型：以磁盘已有的 lingxi 记录做底，新拉到的覆盖同 id、多余的补上。
    // 只写「这次拉到的」会把用户停用状态和其它云端模型一起抹掉。
    let existing_cloud: Vec<Value> = settings
        .get("providers")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|p| {
                    p.get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .starts_with("lingxi:")
                })
                .cloned()
                .collect()
        })
        .unwrap_or_default();

    let mut combined: Vec<Value> = Vec::new();
    for provider in cloud.iter() {
        let id = provider.get("id").and_then(|v| v.as_str()).unwrap_or("");
        // 同 id 的旧记录里可能存着 enabled=false，保留这个偏好
        let old = existing_cloud
            .iter()
            .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(id));
        let mut next = provider.clone();
        if let (Some(obj), Some(prev)) = (next.as_object_mut(), old) {
            if let Some(enabled) = prev.get("enabled") {
                obj.insert("enabled".into(), enabled.clone());
            }
        }
        combined.push(next);
    }
    merged.extend(combined);

    /*
     * 新用户兜底：同步完如果还没有选中的模型，自动选第一个可用的云端模型。
     *
     * 不选就会出现「明明接入了 12 个模型，输入框上却显示未配置模型」——
     * 列表里有、但 activeProvider 是空，发送按钮直接不可用，用户根本没法开口。
     */
    let has_active = settings
        .get("providerId")
        .and_then(|v| v.as_str())
        .map(|id| !id.is_empty())
        .unwrap_or(false);
    if !has_active {
        let first_available = merged
            .iter()
            .find(|p| {
                let is_cloud = p
                    .get("id")
                    .and_then(|v| v.as_str())
                    .map(|id| id.starts_with("lingxi:"))
                    .unwrap_or(false);
                // 用户自建 provider 优先级更高，先找非 cloud 的
                !is_cloud && p.get("enabled").and_then(|v| v.as_bool()) != Some(false)
            })
            .or_else(|| {
                merged.iter().find(|p| {
                    p.get("id")
                        .and_then(|v| v.as_str())
                        .map(|id| id.starts_with("lingxi:"))
                        .unwrap_or(false)
                        && p.get("available").and_then(|v| v.as_bool()) != Some(false)
                })
            });

        if let Some(pick) = first_available {
            if let (Some(obj), Some(id)) = (
                settings.as_object_mut(),
                pick.get("id").and_then(|v| v.as_str()),
            ) {
                obj.insert("providerId".into(), Value::String(id.to_string()));
            }
        }
    }

    if let Some(obj) = settings.as_object_mut() {
        obj.insert("providers".into(), Value::Array(merged.clone()));
    }
    crate::store::save_settings(&settings).map_err(|e| e.to_string())?;

    // 热更新到 agent server，无需重启。启动前调用时后端还没起，跳过即可 ——
    // 那时 settings 已经落盘，sidecar 会直接读到新列表。
    if let Some(bridge) = bridge {
        let body = serde_json::json!({ "providers": merged });
        let url = format!("{}/config/providers", bridge.server.url());
        /*
         * 热更新失败必须留痕。
         *
         * 以前这里是 `let _ = ...send().await`，结果整个丢掉。后果是：后端
         * runtime 的 provider 列表是独立一份，一旦这次没推成功，两边就不一致 ——
         * 设置里明明有这个模型，切过去后端却回 "Unknown provider"，
         * 而用户只看到界面弹回原模型、没有任何线索。这种"静默失败"排查成本极高。
         */
        match bridge
            .client
            .put(&url)
            .header("authorization", format!("Bearer {}", bridge.server.token()))
            .json(&body)
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => {
                eprintln!("[cloud] provider 列表热更新成功（{} 条）", merged.len());
            }
            Ok(resp) => {
                eprintln!("[cloud] provider 列表热更新被拒：HTTP {}", resp.status().as_u16());
            }
            Err(error) => {
                eprintln!("[cloud] provider 列表热更新失败：{error}");
            }
        }
    }

    Ok(serde_json::json!({
        "ok": true,
        /*
         * count 只报这次同步到的**云端**模型数量。
         * 之前报的是 merged.len()，把用户自己配的 provider 也算进去了，
         * 于是「已接入 12 个」这个数字对不上选择器里能看到的条数。
         */
        "count": cloud.len(),
        "providerId": settings
            .get("providerId")
            .and_then(|v| v.as_str())
            .unwrap_or(""),
        "base": result.get("base").cloned().unwrap_or(Value::Null)
    }))
}