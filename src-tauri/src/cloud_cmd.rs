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
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};

/* 云同步策略（v1.4.2）：
 *  - 打开软件期间没有任何修改 → 关闭时不同步（退出无延迟）；
 *  - 有修改时：后台每 30 分钟自动上传一次；若在两次自动同步之间关闭，则关闭前立即补同步一次。
 *  CLOUD_DIRTY：自上次成功同步后是否有本地改动；任一成功同步（含手动/启动/退出/后台）都会清零。 */
static CLOUD_DIRTY: AtomicBool = AtomicBool::new(false);
/* 串行化所有同步，避免后台 30min 同步与退出/手动同步并发开多个 IMAP 会话 */
static SYNC_LOCK: Mutex<()> = Mutex::new(());

/// 标记「自上次同步后本地有改动」。由备忘保存 / 恢复触发。
pub fn mark_dirty() {
    CLOUD_DIRTY.store(true, Ordering::Relaxed);
}
/// 云存储是否已配置可用（开启 + 邮箱 + 授权码）。
fn cloud_ready(app: &AppHandle) -> bool {
    let c = read_cloud_cfg(app);
    c.enabled && !c.email.trim().is_empty() && !c.secret_enc.is_empty()
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::app_dir(app)?.join("qingji.config.json"))
}

fn data_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::app_dir(app)?.join("qingji.json"))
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

/// 上次同步的共同快照（三方合并的 base）。Rust 独占读写，前端不会碰到。
fn base_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::app_dir(app)?.join("qingji-cloud-base.json"))
}

fn read_base(app: &AppHandle) -> Option<Value> {
    let p = base_path(app).ok()?;
    let raw = fs::read_to_string(p).ok()?;
    if raw.trim().is_empty() {
        return None;
    }
    serde_json::from_str(&raw).ok()
}

fn write_base(app: &AppHandle, v: &Value) {
    if let Ok(p) = base_path(app) {
        if let Ok(s) = serde_json::to_string(v) {
            let _ = fs::write(p, s);
        }
    }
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

/// 同步的核心逻辑（阻塞，须在后台线程调用）。
/// force: Some("upload") 强制上传本地，Some("download") 强制用云端覆盖本地，
/// None → 三方合并：两端各自的变化都保留，同一条记录新者胜。
fn sync_once_blocking(app: &AppHandle, force: Option<String>) -> Result<SyncOutcome, String> {
    /* 串行化：同一时刻只允许一个同步在跑（后台/启动/退出/手动共用） */
    let _serial = SYNC_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    /* 退出路径（force="exit"）：拿到锁后再核对一次改动标记——
       如果保存触发的手动同步刚已完成（标记已清零），这里直接跳过，避免退出时二次连 IMAP 造成延迟 */
    if force.as_deref() == Some("exit") && !CLOUD_DIRTY.load(Ordering::Relaxed) {
        return Ok(SyncOutcome {
            action: "uptodate".into(),
            message: "无未同步改动，跳过".into(),
            cloud_updated: 0,
            local_updated: 0,
            note_count: 0,
        });
    }
    let cfg = read_cloud_cfg(app);
    if cfg.email.trim().is_empty() {
        return Err("请先配置 QQ 邮箱".into());
    }
    let secret = cloud::decrypt_secret(&cfg)?;
    let version = crate::update::app_version(app.clone());
    let local = read_local_notes(app)?;
    let base = read_base(app);
    let folder = cfg.folder_name().to_string();
    let email = cfg.email.clone();

    let local_updated = cloud::local_updated(&local);
    let local_count = local_has_count(&local);

    let mut c = CloudClient::connect(&email, &secret, &version)?;
    let cloud_env = c.fetch_latest(&folder)?;
    let cloud_updated = cloud_env.as_ref().map(|e| e.updated).unwrap_or(0);

    /* 强制方向：不做合并，按用户明确意图执行 */
    match force.as_deref() {
        Some("upload") => {
            let env = Envelope {
                updated: if local_updated > 0 { local_updated } else { now_ms() },
                version: 1,
                notes: local.clone(),
            };
            c.push(&folder, &env)?;
            write_base(app, &local);
            return Ok(SyncOutcome {
                action: "uploaded".into(),
                message: format!("已上传 {} 条备忘到云端", local_count),
                cloud_updated: env.updated,
                local_updated,
                note_count: local_count,
            });
        }
        Some("download") => {
            let env = cloud_env.ok_or("云端还没有任何数据，无法下载")?;
            let count = env.notes["notes"].as_array().map(|a| a.len()).unwrap_or(0);
            write_local_notes(app, &env.notes)?;
            write_base(app, &env.notes);
            return Ok(SyncOutcome {
                action: "downloaded".into(),
                message: format!("已从云端恢复 {} 条备忘", count),
                cloud_updated: env.updated,
                local_updated,
                note_count: count,
            });
        }
        _ => {}
    }

    /* 首次同步（没有共同快照）时按方向判定；之后一律逐条合并 */
    let cloud_has = cloud_env.is_some();
    let first_action = if cloud_has {
        cloud::initial_action(local_has_count(&local) > 0, true)
    } else {
        "upload"
    };
    if !cloud_has {
        let env = Envelope {
            updated: if local_updated > 0 { local_updated } else { now_ms() },
            version: 1,
            notes: local.clone(),
        };
        c.push(&folder, &env)?;
        write_base(app, &local);
        return Ok(SyncOutcome {
            action: "uploaded".into(),
            message: format!("已上传 {} 条备忘到云端", local_count),
            cloud_updated: env.updated,
            local_updated,
            note_count: local_count,
        });
    }

    let cloud_data = cloud_env.as_ref().unwrap().notes.clone();

    /* 本地完全没数据且无共同快照（新机器/刚清理）：直接取云端，避免把空集合合并上去 */
    if base.is_none() && first_action == "download" {
        let count = cloud_data["notes"].as_array().map(|a| a.len()).unwrap_or(0);
        write_local_notes(app, &cloud_data)?;
        write_base(app, &cloud_data);
        return Ok(SyncOutcome {
            action: "downloaded".into(),
            message: format!("已从云端恢复 {} 条备忘", count),
            cloud_updated,
            local_updated,
            note_count: count,
        });
    }

    /* 三方合并 */
    let m = cloud::merge_pack(base.as_ref(), &local, &cloud_data);
    let merged_count = m.data["notes"].as_array().map(|a| a.len()).unwrap_or(0);
    let merged_updated = cloud::local_updated(&m.data);

    if m.changed_local {
        write_local_notes(app, &m.data)?;
    }
    let mut message = if m.changed_cloud {
        format!("已合并同步，共 {} 条备忘", merged_count)
    } else if m.changed_local {
        format!("已取回云端较新的内容，共 {} 条备忘", merged_count)
    } else {
        "云端与本地一致，无需同步".into()
    };
    if m.conflicts > 0 {
        message.push_str(&format!("（{} 条记录两端都改过，已保留较新的一版）", m.conflicts));
    }
    if m.changed_cloud {
        let env = Envelope {
            updated: if merged_updated > 0 { merged_updated } else { now_ms() },
            version: 1,
            notes: m.data.clone(),
        };
        c.push(&folder, &env)?;
    }
    write_base(app, &m.data);

    let action = if !m.changed_local && !m.changed_cloud {
        "uptodate"
    } else if m.changed_local && m.changed_cloud {
        "merged"
    } else if m.changed_cloud {
        "uploaded"
    } else {
        "downloaded"
    };
    Ok(SyncOutcome {
        action: action.into(),
        message,
        cloud_updated,
        local_updated,
        note_count: merged_count,
    })
}

/// 同步结果收尾：更新配置里的状态（数据写入已在同步过程中完成）
fn finish_sync(app: &AppHandle, outcome: &SyncOutcome) -> Result<(), String> {
    let mut cfg = read_cloud_cfg(app);
    cfg.last_sync = now_ms();
    cfg.last_status = outcome.message.clone();
    let _ = write_cloud_cfg(app, &cfg);
    CLOUD_DIRTY.store(false, Ordering::Relaxed); // 已成功同步，清零改动标记
    Ok(())
}

/// 立即同步一次。force: "upload" 强制上传，"download" 强制下载，None 自动合并。
#[tauri::command]
pub async fn cloud_sync(app: AppHandle, force: Option<String>) -> Result<String, String> {
    // 整段网络操作放到后台线程，主界面不会被阻塞
    let app2 = app.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || sync_once_blocking(&app2, force))
        .await
        .map_err(|e| format!("后台任务失败：{}", e))??;

    finish_sync(&app, &outcome)?;
    Ok(outcome.to_json().to_string())
}

/// 打开软件时同步：不阻塞启动，失败静默记入状态（下次仍会再试）
pub fn sync_on_start(app: &AppHandle) {
    let cfg = read_cloud_cfg(app);
    if !cfg.enabled || cfg.email.trim().is_empty() || cfg.secret_enc.is_empty() {
        return;
    }
    let app2 = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(4));
        match sync_once_blocking(&app2, None) {
            Ok(o) => {
                let _ = finish_sync(&app2, &o);
                let _ = app2.emit("cloud-status", o.to_json());
            }
            Err(e) => {
                let mut cfg = read_cloud_cfg(&app2);
                cfg.last_status = format!("启动同步未完成：{}", e);
                let _ = write_cloud_cfg(&app2, &cfg);
                let _ = app2.emit(
                    "cloud-status",
                    json!({ "action": "error", "message": cfg.last_status.clone() }),
                );
            }
        }
    });
}

/// 关闭软件时同步：仅在「上次同步后确有改动」时才同步，否则立即返回（退出无延迟）。带硬超时。
pub fn sync_on_exit(app: &AppHandle) {
    if !CLOUD_DIRTY.load(Ordering::Relaxed) {
        return; // 本次运行没有改动，直接退出
    }
    let cfg = read_cloud_cfg(app);
    if !cfg.enabled || cfg.email.trim().is_empty() || cfg.secret_enc.is_empty() {
        CLOUD_DIRTY.store(false, Ordering::Relaxed);
        return;
    }
    let app2 = app.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let r = (|| -> Result<(), String> {
            let outcome = sync_once_blocking(&app2, Some("exit".to_string()))?;
            finish_sync(&app2, &outcome)?;
            Ok(())
        })();
        let _ = tx.send(r);
    });
    // 最多等 20 秒；超时直接退出（下次打开软件时会自动补齐）
    let _ = rx.recv_timeout(std::time::Duration::from_secs(20));
}

/// 后台自动同步：每 5 分钟检查一次；距上次成功同步≥30 分钟且有未同步改动时静默上传。
pub fn spawn_cloud_autosync(app: &AppHandle) {
    let app2 = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs(5 * 60));
        if !CLOUD_DIRTY.load(Ordering::Relaxed) || !cloud_ready(&app2) {
            continue;
        }
        let c = read_cloud_cfg(&app2);
        // 距上次同步不足 30 分钟则跳过，等待合适的自动上传时机
        if c.last_sync > 0 && now_ms() - c.last_sync < 30 * 60 * 1000 {
            continue;
        }
        if let Ok(o) = sync_once_blocking(&app2, None) {
            let _ = finish_sync(&app2, &o);
            let _ = app2.emit("cloud-status", o.to_json());
        }
    });
}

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

/// 云存储当前状态（同步已固定为「打开软件时 + 关闭软件时」，不再按时间轮询）
#[tauri::command]
pub fn cloud_status(app: AppHandle) -> Result<String, String> {
    let cfg = read_cloud_cfg(&app);
    Ok(json!({
        "enabled": cfg.enabled,
        "lastSync": cfg.last_sync,
        "lastStatus": cfg.last_status,
        "ready": !cfg.email.trim().is_empty() && !cfg.secret_enc.is_empty(),
    })
    .to_string())
}
