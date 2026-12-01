/* 轻记 · 云存储的 Tauri 命令
 *
 * 云端配置放在用户配置文件（qingji.config.json）里的 cloud 段，
 * 与其它用户习惯配置同处一文件，便于「每用户一份配置」。
 * 授权码经 DPAPI 加密后存储，不落明文。
 */
use crate::cloud::{self, CloudClient, CloudConfig, Envelope, SyncOutcome};
use crate::crypto;
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Emitter, Manager};

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("qingji.config.json"))
}

fn data_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("qingji.json"))
}

/// 从配置文件里读出 cloud 配置段
fn read_cloud_cfg(app: &AppHandle) -> CloudConfig {
    let mut cfg = CloudConfig::default();
    let raw = match config_path(app).ok().and_then(|p| fs::read_to_string(p).ok()) {
        Some(r) => r,
        None => return cfg,
    };
    let v: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return cfg,
    };
    if let Some(c) = v.get("cloud") {
        cfg.enabled = c.get("enabled").and_then(|x| x.as_bool()).unwrap_or(false);
        cfg.email = c
            .get("email")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        cfg.secret_enc = c
            .get("secretEnc")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        cfg.folder = c
            .get("folder")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        cfg.interval_min = c.get("intervalMin").and_then(|x| x.as_u64()).unwrap_or(0) as u32;
        cfg.last_sync = c.get("lastSync").and_then(|x| x.as_i64()).unwrap_or(0);
        cfg.last_status = c
            .get("lastStatus")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
    }
    cfg
}

/// 把 cloud 配置写回配置文件（保留其它配置段）
fn write_cloud_cfg(app: &AppHandle, cfg: &CloudConfig) -> Result<(), String> {
    let path = config_path(app)?;
    let mut root: Value = match fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str(&raw).unwrap_or_else(|_| json!({})),
        Err(_) => json!({}),
    };
    if !root.is_object() {
        root = json!({});
    }
    root["cloud"] = json!({
        "enabled": cfg.enabled,
        "email": cfg.email,
        "secretEnc": cfg.secret_enc,
        "folder": cfg.folder,
        "intervalMin": cfg.interval_min,
        "lastSync": cfg.last_sync,
        "lastStatus": cfg.last_status,
    });
    fs::write(&path, serde_json::to_string(&root).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}

/// 读本地备忘数据
fn read_local_notes(app: &AppHandle) -> Result<Value, String> {
    let path = data_path(app)?;
    let raw = fs::read_to_string(path).unwrap_or_default();
    if raw.trim().is_empty() {
        return Ok(json!({"notes":[],"cats":[]}));
    }
    let v: Value = serde_json::from_str(&raw).map_err(|e| format!("本地数据解析失败：{}", e))?;
    Ok(v)
}

/// 把云端数据写入本地数据文件，并通知所有窗口刷新
fn write_local_notes(app: &AppHandle, notes: &Value) -> Result<(), String> {
    let path = data_path(app)?;
    let out = serde_json::to_string(notes).map_err(|e| e.to_string())?;
    fs::write(&path, &out).map_err(|e| e.to_string())?;
    for w in app.webview_windows().values() {
        let _ = w.emit("data-changed", &out);
    }
    Ok(())
}

/// 返回云存储配置给界面（不含明文授权码）
#[tauri::command]
pub fn cloud_config(app: AppHandle) -> Result<String, String> {
    let cfg = read_cloud_cfg(&app);
    Ok(json!({
        "enabled": cfg.enabled,
        "email": cfg.email,
        "hasSecret": !cfg.secret_enc.is_empty(),
        "folder": cfg.folder_name(),
        "intervalMin": cfg.interval_min,
        "lastSync": cfg.last_sync,
        "lastStatus": cfg.last_status,
    })
    .to_string())
}

/// 保存云存储配置。secret 为空表示不改动已存的授权码。
#[tauri::command]
pub fn cloud_config_save(
    app: AppHandle,
    enabled: Option<bool>,
    email: Option<String>,
    secret: Option<String>,
    folder: Option<String>,
    interval_min: Option<u32>,
) -> Result<String, String> {
    let mut cfg = read_cloud_cfg(&app);
    if let Some(v) = enabled {
        cfg.enabled = v;
    }
    if let Some(v) = email {
        cfg.email = v.trim().to_string();
    }
    if let Some(v) = folder {
        cfg.folder = v.trim().to_string();
    }
    if let Some(v) = interval_min {
        cfg.interval_min = v;
    }
    if let Some(s) = secret {
        let s = s.trim().to_string();
        if !s.is_empty() {
            cfg.secret_enc = crypto::dpapi_protect_b64(&s).map_err(|e| e.to_string())?;
        }
    }
    write_cloud_cfg(&app, &cfg)?;
    cloud_config(app)
}

/// 测试连接：登录并列出邮箱文件夹
#[tauri::command]
pub async fn cloud_test(app: AppHandle) -> Result<String, String> {
    let cfg = read_cloud_cfg(&app);
    if cfg.email.trim().is_empty() {
        return Err("请先填写 QQ 邮箱地址".into());
    }
    let secret = cloud::decrypt_secret(&cfg)?;
    let version = crate::update::app_version(app.clone());
    let email = cfg.email.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut c = CloudClient::connect(&email, &secret, &version)?;
        let folders = c.folders()?;
        Ok::<_, String>(folders)
    })
    .await
    .map_err(|e| format!("后台任务失败：{}", e))?;
    let folders = result?;
    Ok(json!({
        "ok": true,
        "folders": folders,
        "folder": cfg.folder_name(),
    })
    .to_string())
}

/// 同步的核心逻辑（阻塞，须在后台线程调用）。返回（结果, 下载方向时为云端数据）。
/// force: Some("upload") 强制上传，Some("download") 强制下载，None 自动判断。
fn sync_once_blocking(
    app: &AppHandle,
    force: Option<String>,
) -> Result<(SyncOutcome, Option<Value>), String> {
    let cfg = read_cloud_cfg(app);
    if cfg.email.trim().is_empty() {
        return Err("请先配置 QQ 邮箱".into());
    }
    let secret = cloud::decrypt_secret(&cfg)?;
    let version = crate::update::app_version(app.clone());
    let local = read_local_notes(app).map_err(|e| e.to_string())?;
    let folder = cfg.folder_name().to_string();
    let email = cfg.email.clone();

    let mut c = CloudClient::connect(&email, &secret, &version)?;
    let cloud_env = c.fetch_latest(&folder)?;
    let local_updated = cloud::local_updated(&local);
    let local_count = local_has_count(&local);
    let local_has = local_count > 0;

    let action = match force.as_deref() {
        Some("upload") => "upload",
        Some("download") => "download",
        _ => cloud::decide_action(
            local_updated,
            local_has,
            cloud_env.as_ref().map(|e| e.updated),
        ),
    };

    if action == "download" {
        let env = cloud_env.ok_or("云端还没有任何数据，无法下载")?;
        let count = env.notes["notes"].as_array().map(|a| a.len()).unwrap_or(0);
        let out = SyncOutcome {
            action: "downloaded".into(),
            message: format!("已从云端恢复 {} 条备忘", count),
            cloud_updated: env.updated,
            local_updated,
            note_count: count,
        };
        Ok((out, Some(env.notes)))
    } else if action == "uptodate" {
        let out = SyncOutcome {
            action: "uptodate".into(),
            message: "云端与本地一致，无需同步".into(),
            cloud_updated: cloud_env.as_ref().map(|e| e.updated).unwrap_or(0),
            local_updated,
            note_count: local_count,
        };
        Ok((out, None))
    } else {
        let env = Envelope {
            updated: if local_updated > 0 { local_updated } else { now_ms() },
            version: 1,
            notes: local.clone(),
        };
        c.push(&folder, &env)?;
        let out = SyncOutcome {
            action: "uploaded".into(),
            message: format!("已上传 {} 条备忘到云端", local_count),
            cloud_updated: env.updated,
            local_updated,
            note_count: local_count,
        };
        Ok((out, None))
    }
}

/// 同步结果落盘（写回本地 + 更新状态）。下载方向时调用。
fn finish_sync(app: &AppHandle, outcome: &SyncOutcome, payload: Option<Value>) -> Result<(), String> {
    if let Some(p) = payload {
        write_local_notes(app, &p)?;
    }
    let mut cfg = read_cloud_cfg(app);
    cfg.last_sync = now_ms();
    cfg.last_status = outcome.message.clone();
    let _ = write_cloud_cfg(app, &cfg);
    Ok(())
}

/// 立即同步一次。force: "upload" 强制上传，"download" 强制下载，None 自动判断。
#[tauri::command]
pub async fn cloud_sync(app: AppHandle, force: Option<String>) -> Result<String, String> {
    // 整段网络操作放到后台线程，主界面不会被阻塞
    let app2 = app.clone();
    let (outcome, payload) = tauri::async_runtime::spawn_blocking(move || {
        sync_once_blocking(&app2, force)
    })
    .await
    .map_err(|e| format!("后台任务失败：{}", e))??;

    finish_sync(&app, &outcome, payload)?;
    Ok(outcome.to_json().to_string())
}

/// 「关闭软件时同步」：退出前在后台把新数据端同步到旧数据端。
/// 由 quit_app 在退出前调用；带硬超时，网络卡死也不能挡住退出。
pub fn sync_on_exit(app: &AppHandle) {
    let cfg = read_cloud_cfg(app);
    let enabled = cfg.enabled
        && cfg.interval_min == EXIT_SYNC
        && !cfg.email.trim().is_empty()
        && !cfg.secret_enc.is_empty();
    if !enabled {
        return;
    }
    let app2 = app.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let r = (|| -> Result<(), String> {
            let (outcome, payload) = sync_once_blocking(&app2, None)?;
            finish_sync(&app2, &outcome, payload)?;
            Ok(())
        })();
        let _ = tx.send(r);
    });
    // 最多等 15 秒；超时直接退出（下次打开软件时会自动补齐方向）
    let _ = rx.recv_timeout(std::time::Duration::from_secs(15));
}

/// 特殊「同步频次」模式：打开软件时同步（事件触发，不走定时）
pub const OPEN_SYNC: u32 = 1001;
/// 特殊「同步频次」模式：关闭软件时同步（事件触发，不走定时）
pub const EXIT_SYNC: u32 = 1002;

fn local_has_count(local: &Value) -> usize {
    local
        .get("notes")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 供自动同步使用的轻量检查：判断是否该同步（由界面定时调用）
#[tauri::command]
pub fn cloud_status(app: AppHandle) -> Result<String, String> {
    let cfg = read_cloud_cfg(&app);
    let due = cfg.enabled
        && cfg.interval_min > 0
        && cfg.interval_min < crate::cloud_cmd::OPEN_SYNC /* 1001/1002 是事件触发模式，不按时间判定 */
        && !cfg.email.trim().is_empty()
        && !cfg.secret_enc.is_empty()
        && now_ms() - cfg.last_sync > (cfg.interval_min as i64) * 60_000;
    Ok(json!({
        "enabled": cfg.enabled,
        "intervalMin": cfg.interval_min,
        "lastSync": cfg.last_sync,
        "lastStatus": cfg.last_status,
        "due": due,
    })
    .to_string())
}
