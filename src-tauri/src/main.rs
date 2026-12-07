// 轻记 · Windows 桌面版后端（Tauri v2）
// 存储：应用数据目录下单个 JSON 文件；双窗口通过事件同步
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, UserAttentionType, WebviewWindow};
use tauri::{WebviewUrl, WebviewWindowBuilder};
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem};

mod update;
use update::{app_version, open_url, update_apply, update_check, update_download};

mod cloud;
mod cloud_cmd;
mod crypto;
mod imap;
mod remind;
use cloud::{CloudConfig, CloudClient, Envelope, SyncOutcome};
use cloud_cmd::{cloud_config, cloud_config_save, cloud_status, cloud_sync, cloud_test};

/// 钉屏便签是否处于「置顶」：决定桌面感知如何判定前台，以及鼠标能否点到下层窗口
static STICK_TOP: AtomicBool = AtomicBool::new(false);
const STICK_WIN_TITLE: &str = "轻钉便签";

#[cfg(windows)]
fn set_stick_on_top(on_top: bool) {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowExW, SetWindowPos, HWND_TOPMOST, HWND_NOTOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    };
    let to_w = |s: &str| -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() };
    let title = to_w(STICK_WIN_TITLE);
    unsafe {
        // 标题唯一，按标题查找钉屏便签的原生窗口（类名交给系统匹配）
        let hwnd: HWND = FindWindowExW(std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null(), title.as_ptr());
        if !hwnd.is_null() {
            let insert = if on_top { HWND_TOPMOST } else { HWND_NOTOPMOST };
            let _ = SetWindowPos(hwnd, insert, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        }
    }
}
#[cfg(not(windows))]
fn set_stick_on_top(_on_top: bool) {}

#[tauri::command]
fn set_stick_on_top_cmd(app: AppHandle, on_top: bool) -> Result<(), String> {
    STICK_TOP.store(on_top, Ordering::Relaxed);
    if let Some(w) = app.get_webview_window("stick") {
        let _ = w.set_ignore_cursor_events(!on_top);
    }
    set_stick_on_top(on_top);
    Ok(())
}

/// 用户数据目录（备忘/配置/去重/日志/云快照统一放这里）。
/// - 安装版：沿用系统目录 %APPDATA%\com.qingji.desktop（多用户各一份，升级保留）。
/// - 便携版（绿色版）：数据随程序走，放在 exe 同级目录下的 `data` 文件夹——
///   首次运行没有就创建、有就直接读取，「删掉解压的文件夹 = 卸载且清空数据」，
///   不再把数据与软件分离。
pub(crate) fn app_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = if update::portable_mode() {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let base = exe.parent().ok_or_else(|| "无法定位程序所在目录".to_string())?;
        base.join("data")
    } else {
        app.path().app_data_dir().map_err(|e| e.to_string())?
    };
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}
/// 备忘数据文件（notes/cats）
fn store_path(app: &AppHandle) -> Result<PathBuf, String> { Ok(app_dir(app)?.join("qingji.json")) }
/// 用户习惯配置文件（浮窗位置、钉屏透明度/位置、主题等）
fn config_path(app: &AppHandle) -> Result<PathBuf, String> { Ok(app_dir(app)?.join("qingji.config.json")) }

/// 把当前浮窗模式写进配置文件（保留其它字段）。
/// 从磁盘配置里读当前的 activeMode，用于「切换前」的快照（v1.4.5-alpha8）。
fn read_active_mode(app: &AppHandle) -> Option<String> {
    let path = config_path(app).ok()?;
    let raw = fs::read_to_string(&path).ok()?;
    let root: serde_json::Value = serde_json::from_str(&raw).ok()?;
    root.get("activeMode").and_then(|v| v.as_str()).map(String::from)
}

/// 托盘菜单切换模式时前端窗口可能处于隐藏状态、收不到广播，
/// 因此由后端统一落盘，保证「配置 = 实际模式」。
fn persist_active_mode(app: &AppHandle, mode: &str) -> Result<(), String> {
    let path = config_path(app)?;
    let raw = fs::read_to_string(&path).unwrap_or_default();
    let mut root: serde_json::Value =
        serde_json::from_str(&raw).unwrap_or_else(|_| serde_json::json!({}));
    if !root.is_object() {
        root = serde_json::json!({});
    }
    root["activeMode"] = serde_json::json!(mode);
    fs::write(&path, serde_json::to_string(&root).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn data_load(app: AppHandle) -> Result<String, String> {
    Ok(fs::read_to_string(store_path(&app)?).unwrap_or_default())
}

/// 并发编辑冲突合并（纯函数，便于单测）：
/// 以 (rev, updated) 的先后判断谁更新：
/// - 磁盘版本更新 → 保留磁盘版本；rev 严格更大时算「真冲突」，提示用户；
/// - 版本相同则以 updated 更晚者为准（本地刚输入的内容 updated 更新，不会被顶掉）。
/// 返回 (真冲突标题列表, 需要界面采用的磁盘版本列表)。
/// 采用磁盘版本后界面必须同步 rev，否则同一��冲突会在每次自动保存时反复提示。
fn merge_notes(
    incoming: &mut serde_json::Value,
    disk: &serde_json::Value,
) -> (Vec<String>, Vec<serde_json::Value>) {
    let mut conflicts: Vec<String> = Vec::new();
    let mut resolved: Vec<serde_json::Value> = Vec::new();
    let dnotes = disk["notes"].as_array().cloned().unwrap_or_default();
    if let Some(mv) = incoming.get_mut("notes").and_then(|v| v.as_array_mut()) {
        for n in mv.iter_mut() {
            let id = n["id"].as_str().unwrap_or("").to_string();
            if let Some(old) = dnotes.iter().find(|x| x["id"].as_str() == Some(id.as_str())) {
                let old_rev = old["rev"].as_i64().unwrap_or(0);
                let new_rev = n["rev"].as_i64().unwrap_or(0);
                let old_up = old["updated"].as_i64().unwrap_or(0);
                let new_up = n["updated"].as_i64().unwrap_or(0);
                /* 只有内容真的不同才算冲突：updated 单独不同（例如外部脚本改过数据文件、
                   或两边只是保存时间先后）不应弹提示 */
                let content_changed = old["title"] != n["title"]
                    || old["text"] != n["text"]
                    || old["images"] != n["images"]
                    || old["tasks"] != n["tasks"]
                    || old["done"] != n["done"]
                    || old["deleted"] != n["deleted"]
                    || old["pinned"] != n["pinned"]
                    || old["fav"] != n["fav"]
                    || old["purged"] != n["purged"];
                /* 磁盘版本不早于本地 → 采用磁盘版本 */
                if content_changed && (new_rev, new_up) <= (old_rev, old_up) {
                    if old_rev > new_rev {
                        conflicts.push(old["title"].as_str().unwrap_or("（无标题）").to_string());
                    }
                    /* 图片并入：磁盘旧版本胜出时，把本地多出来的图片按 id 并回，
                       防止「刚插入的图片被冲突合并吞掉」（图片是只增的附加数据） */
                    let mut kept = old.clone();
                    if let (Some(k_obj), Some(i_obj)) = (kept.as_object_mut(), n.as_object()) {
                        if let (Some(ka), Some(ia)) = (k_obj.get_mut("images").and_then(|v| v.as_array_mut()), i_obj.get("images").and_then(|v| v.as_array())) {
                            for im in ia {
                                let id = im["id"].as_str().unwrap_or("");
                                if !id.is_empty() && !ka.iter().any(|x| x["id"].as_str() == Some(id)) {
                                    ka.push(im.clone());
                                }
                            }
                        }
                    }
                    resolved.push(kept.clone());
                    *n = kept;
                } else if !content_changed && old_rev > new_rev {
                    /* 内容相同、只是本窗口版本号落后：静默对齐版本号，避免 rev 被写回旧值 */
                    resolved.push(old.clone());
                    *n = old.clone();
                }
            }
        }
        /* 磁盘上本窗口没有的条目（其它窗口新建的备忘）必须保留：
           写入是整文件覆盖，否则旧快照保存会把新建备忘整条删掉。
           已清空回收站（purged）的条目除外——那是有意的永久删除。 */
        for d in &dnotes {
            let id = d["id"].as_str().unwrap_or("");
            if id.is_empty() || d["purged"] == true { continue; }
            if !mv.iter().any(|n| n["id"].as_str() == Some(id)) {
                mv.push(d.clone());
            }
        }
    }
    (conflicts, resolved)
}

/// 写入备忘数据。带版本戳（note.rev）的并发冲突检测：
/// 若磁盘上的同一条备忘版本更新（rev 更大）且内容不同，则不静默覆盖先写，
/// 而是保留磁盘版本、继续写入其余内容，并把冲突条目返回给界面提示。
/// 同时把需要界面采用的磁盘版本一并返回，让界面同步版本号，避免同一冲突反复提示。
#[tauri::command]
fn data_save(app: AppHandle, window: WebviewWindow, payload: String, force: Option<bool>) -> Result<String, String> {
    let path = store_path(&app)?;
    let disk_raw = fs::read_to_string(&path).unwrap_or_default();
    let mut incoming: serde_json::Value = serde_json::from_str(&payload).map_err(|e| e.to_string())?;
    let disk: Option<serde_json::Value> = serde_json::from_str(&disk_raw).ok();
    let mut conflicts: Vec<String> = Vec::new();
    let mut resolved: Vec<serde_json::Value> = Vec::new();
    if !force.unwrap_or(false) {
        if let Some(d) = &disk {
            let (c, r) = merge_notes(&mut incoming, d);
            conflicts = c;
            resolved = r;
        }
    }
    let out = serde_json::to_string(&incoming).map_err(|e| e.to_string())?;
    // 内容无变化：不写盘、不标脏、不广播（修复「没改东西也提示已保存 / 关闭时延迟同步」）
    if out == disk_raw {
        return Ok(serde_json::json!({ "ok": true, "conflicts": conflicts, "resolved": resolved }).to_string());
    }
    fs::write(&path, out.clone()).map_err(|e| e.to_string())?;
    cloud_cmd::mark_dirty(); // 备忘确有改动：标记待同步（退出/30min 后台同步据此决定是否上云）
    for w in app.webview_windows().values() {
        if w.label() != window.label() {
            let _ = w.emit("data-changed", &out);
        }
    }
    Ok(serde_json::json!({ "ok": true, "conflicts": conflicts, "resolved": resolved }).to_string())
}

#[cfg(test)]
mod revive_tests {
    use super::needs_revive;

    #[test]
    fn 最小化占位坐标需要复活() {
        assert!(needs_revive(-32000, -32000, 160, 28));
        assert!(needs_revive(-30001, 100, 1080, 624));
        assert!(needs_revive(100, -30001, 1080, 624));
    }

    #[test]
    fn 尺寸退化需要复活() {
        assert!(needs_revive(100, 100, 0, 0));
        assert!(needs_revive(100, 100, 60, 400));
        assert!(needs_revive(100, 100, 400, 60));
    }

    #[test]
    fn 正常几何不需要复活() {
        assert!(!needs_revive(120, 80, 1080, 640));
        assert!(!needs_revive(0, 0, 380, 440));
        /* 负坐标副屏（合法）不该被判定为异常 */
        assert!(!needs_revive(-1920, 100, 380, 440));
    }
}

#[cfg(test)]
mod merge_tests {
    use super::merge_notes;

    fn note(id: &str, rev: i64, text: &str, updated: i64) -> serde_json::Value {
        serde_json::json!({ "id": id, "rev": rev, "title": "T", "text": text, "updated": updated })
    }

    #[test]
    fn 冲突时保留磁盘版本并返回条目名() {
        let mut incoming = serde_json::json!({ "notes": [note("a", 1, "本地旧内容", 100)] });
        let disk = serde_json::json!({ "notes": [note("a", 5, "对方新内容", 200)] });
        let (c, r) = merge_notes(&mut incoming, &disk);
        assert_eq!(c.len(), 1);
        assert_eq!(r.len(), 1);
        assert_eq!(incoming["notes"][0]["text"], "对方新内容");
        assert_eq!(incoming["notes"][0]["rev"], 5);
    }

    #[test]
    fn 磁盘独有的条目在整文件覆盖时被保留() {
        /* 旧快照窗口（例如悬浮窗启动较早）保存时不包含其它窗口新建的备忘：
           不应把那条备忘从磁盘上删掉 */
        let mut incoming = serde_json::json!({ "notes": [note("a", 1, "A", 100)] });
        let disk = serde_json::json!({ "notes": [
            note("a", 1, "A", 100),
            serde_json::json!({ "id": "new", "rev": 2, "title": "新备忘", "text": "带图片", "updated": 200,
                "images": [{ "id": "im1", "mode": "embed", "src": "data:image/png;base64,xxx" }] })
        ] });
        let (c, r) = merge_notes(&mut incoming, &disk);
        assert!(c.is_empty() && r.is_empty());
        let ids: Vec<&str> = incoming["notes"].as_array().unwrap().iter().filter_map(|x| x["id"].as_str()).collect();
        assert!(ids.contains(&"new"), "磁盘独有的新建备忘被丢了");
    }

    #[test]
    fn 已清空回收站的条目不会被旧快照复活() {
        let mut incoming = serde_json::json!({ "notes": [note("a", 1, "A", 100)] });
        let disk = serde_json::json!({ "notes": [
            note("a", 1, "A", 100),
            serde_json::json!({ "id": "dead", "rev": 3, "title": "已清空", "text": "", "updated": 300, "deleted": true, "purged": true })
        ] });
        let _ = merge_notes(&mut incoming, &disk);
        let ids: Vec<&str> = incoming["notes"].as_array().unwrap().iter().filter_map(|x| x["id"].as_str()).collect();
        assert!(!ids.contains(&"dead"), "purged 条目被复活了");
    }

    #[test]
    fn 版本更高时正常写入() {
        let mut incoming = serde_json::json!({ "notes": [note("a", 9, "本地新内容", 300)] });
        let disk = serde_json::json!({ "notes": [note("a", 5, "对方旧内容", 200)] });
        let (c, r) = merge_notes(&mut incoming, &disk);
        assert!(c.is_empty());
        assert!(r.is_empty());
        assert_eq!(incoming["notes"][0]["text"], "本地新内容");
    }

    #[test]
    fn 新建条目不受影响() {
        let mut incoming = serde_json::json!({ "notes": [note("new", 0, "新备忘", 10)] });
        let disk = serde_json::json!({ "notes": [note("a", 5, "对方", 20)] });
        let (c, _) = merge_notes(&mut incoming, &disk);
        assert!(c.is_empty());
        /* 磁盘独有的条目会被保留（防止旧快照整文件覆盖丢数据），新建条目本身不受影响 */
        assert_eq!(incoming["notes"].as_array().unwrap().len(), 2);
        assert_eq!(incoming["notes"][0]["id"], "new");
        assert_eq!(incoming["notes"][0]["text"], "新备忘");
    }

    /* 回归：版本号相同、内容时间戳不同（例如外部脚本改过数据文件）时不应报冲突，
       否则同一冲突会在每次自动保存时反复弹提示 */
    #[test]
    fn 版本相同但时间戳不同不报冲突() {
        let mut incoming = serde_json::json!({ "notes": [note("a", 3, "同样的内容", 100)] });
        let disk = serde_json::json!({ "notes": [note("a", 3, "同样的内容", 999)] });
        let (c, r) = merge_notes(&mut incoming, &disk);
        assert!(c.is_empty(), "版本相同不应算冲突");
        assert!(r.is_empty(), "内容一致且版本相同，无需回传磁盘版本");
        assert_eq!(incoming["notes"][0]["updated"], 100, "内容一致时保留本地版本");
    }

    /* 回归：内容相同但本窗口版本号落后 → 静默对齐版本号，且不弹提示 */
    #[test]
    fn 内容相同版本落后时静默对齐版本号() {
        let mut incoming = serde_json::json!({ "notes": [note("a", 0, "同样的内容", 100)] });
        let disk = serde_json::json!({ "notes": [note("a", 4, "同样的内容", 900)] });
        let (c, r) = merge_notes(&mut incoming, &disk);
        assert!(c.is_empty(), "内容相同不应算冲突");
        assert_eq!(r.len(), 1, "需回传磁盘版本供界面同步 rev");
        assert_eq!(incoming["notes"][0]["rev"], 4, "版本号对齐到磁盘");
    }

    /* 回归：磁盘版本 rev 更大、内容不同 → 判为真冲突并回传磁盘版本供界面同步 */
    #[test]
    fn 磁盘版本更新时回传权威版本() {
        let mut incoming = serde_json::json!({ "notes": [note("a", 1, "本地旧内容", 100)] });
        let disk = serde_json::json!({ "notes": [note("a", 7, "对方新内容", 900)] });
        let (c, r) = merge_notes(&mut incoming, &disk);
        assert_eq!(c.len(), 1);
        assert_eq!(r.len(), 1);
        assert_eq!(r[0]["rev"], 7);
        assert_eq!(incoming["notes"][0]["text"], "对方新内容");
    }

    /* 回归：采用磁盘版本后再次保存不应再冲突（rev 已对齐） */
    #[test]
    fn 采用磁盘版本后不再重复冲突() {
        let disk = serde_json::json!({ "notes": [note("a", 5, "对方新内容", 200)] });
        let mut first = serde_json::json!({ "notes": [note("a", 1, "本地旧内容", 100)] });
        let (c1, r1) = merge_notes(&mut first, &disk);
        assert_eq!(c1.len(), 1);
        // 界面按 resolved 同步后，本地版本 = 磁盘版本，再次保存不应再冲突
        let mut second = serde_json::json!({ "notes": [r1[0].clone()] });
        let (c2, _) = merge_notes(&mut second, &disk);
        assert!(c2.is_empty());
    }

    /* 回归：删除后版本号必须前进，否则旧副本会把它「复活」 */
    #[test]
    fn 删除后旧版本不会复活备忘() {
        let mut del = note("a", 6, "内容", 500);
        del["deleted"] = serde_json::json!(true);
        let disk = serde_json::json!({ "notes": [del.clone()] });   // 磁盘上已是「已删除」
        let mut stale = serde_json::json!({ "notes": [note("a", 5, "内容", 400)] }); // 另一个窗口的旧副本
        let (c, r) = merge_notes(&mut stale, &disk);
        assert_eq!(r.len(), 1, "应采用磁盘上的已删除版本");
        assert_eq!(stale["notes"][0]["deleted"], true, "删除状态不能被旧副本复活");
        assert_eq!(c.len(), 1, "旧副本会被告知对方已更新");
    }

    /* 回归：删除动作自己保存时（版本号已前进），必须以本地为准、不算冲突 */
    #[test]
    fn 删除动作自身保存以本地为准() {
        let mut del = note("a", 6, "内容", 500);
        del["deleted"] = serde_json::json!(true);
        let disk = serde_json::json!({ "notes": [note("a", 5, "内容", 400)] }); // 磁盘上还没删
        let mut mine = serde_json::json!({ "notes": [del.clone()] });
        let (c, r) = merge_notes(&mut mine, &disk);
        assert!(c.is_empty(), "本地版本更新，不应报冲突");
        assert!(r.is_empty(), "本地版本更新，不应被回滚");
        assert_eq!(mine["notes"][0]["deleted"], true, "删除应被写入");
    }
}

#[cfg(test)]

#[cfg(test)]
mod image_union_tests {
    use super::merge_notes;

    fn jn(id: &str, rev: i64, text: &str, updated: i64, imgs: serde_json::Value) -> serde_json::Value {
        serde_json::json!({ "id": id, "rev": rev, "title": "T", "text": text, "updated": updated, "images": imgs })
    }

    /* 回归：磁盘旧版本胜出时，本地刚插入的图片不能被吞 */
    #[test]
    fn 磁盘胜出时本地新图片被并入() {
        let mut incoming = serde_json::json!({ "notes": [
            jn("a", 9, "新文本+图片", 300, serde_json::json!([{ "id": "im1", "mode": "embed", "src": "data:image/png;base64,AAA" }]))
        ] });
        let disk = serde_json::json!({ "notes": [
            jn("a", 10, "旧文本（另一窗口的编辑）", 250, serde_json::json!([]))
        ] });
        let (c, _) = merge_notes(&mut incoming, &disk);
        assert_eq!(c.len(), 1);
        let n = &incoming["notes"][0];
        assert_eq!(n["images"].as_array().unwrap().len(), 1);
        assert_eq!(n["images"][0]["id"], "im1");
        assert_eq!(n["text"], "旧文本（另一窗口的编辑）");
    }

    #[test]
    fn 磁盘本就有图片时不重复并入() {
        let img = serde_json::json!([{ "id": "im1", "mode": "embed", "src": "data:image/png;base64,AAA" }]);
        let mut incoming = serde_json::json!({ "notes": [jn("a", 9, "同文本", 300, img.clone())] });
        let disk = serde_json::json!({ "notes": [jn("a", 10, "同文本", 250, img)] });
        let (c, _) = merge_notes(&mut incoming, &disk);
        assert!(c.is_empty());
        assert_eq!(incoming["notes"][0]["images"].as_array().unwrap().len(), 1);
    }
}

mod panel_geometry_tests {
    use super::panel_geometry;

    /* 主屏 100%：贴工作区右缘，半露 12px */
    #[test]
    fn 主屏贴右缘() {
        let (w, h, x, y) = panel_geometry(0.0, 0.0, 2560.0, 1392.0, 1.0, 62.0, 104.0, 12.0);
        assert_eq!((w, h), (62, 104));
        assert_eq!(x, 2560 - 62 + 12);
        assert_eq!(y, 644);
    }

    /* 左侧副屏（负坐标）：贴的是副屏自己的右缘，不受主屏影响 */
    #[test]
    fn 负坐标副屏贴副屏右缘() {
        let (w, _h, x, _y) = panel_geometry(-1920.0, 0.0, 1920.0, 1080.0, 1.0, 62.0, 104.0, 12.0);
        assert_eq!(w, 62);
        assert_eq!(x, -1920 + 1920 - 62 + 12);
        assert!(x < 0, "副屏贴边后应仍在负坐标区域内");
    }

    /* 150% 缩放：逻辑尺寸按比例放大，且不超出工作区右缘 */
    #[test]
    fn 混合缩放按比例放大() {
        let (w, h, x, _y) = panel_geometry(0.0, 0.0, 2560.0, 1392.0, 1.5, 62.0, 104.0, 12.0);
        assert_eq!(w, 93);
        assert_eq!(h, 156);
        assert_eq!(x, 2560 - 93 + 18);
    }

    /* 工作区过窄：至少保留可见部分，不整体跑到屏幕外 */
    #[test]
    fn 窄工作区保留可见部分() {
        let (w, _h, x, _y) = panel_geometry(0.0, 0.0, 50.0, 800.0, 1.0, 62.0, 104.0, 0.0);
        assert_eq!(w, 62);
        assert_eq!(x, -14, "窄屏时窗口右缘回退到工作区右缘内侧 64px 处");
        assert!(x + 62 >= 50 - 64, "不整体跑出屏幕");
    }
}

#[tauri::command]
fn config_load(app: AppHandle) -> Result<String, String> {
    Ok(fs::read_to_string(config_path(&app)?).unwrap_or_default())
}

/// 界面上的配置保存。
/// 重要：`cloud`（云存储邮箱与 DPAPI 授权码）只由 Rust 侧写入，前端内存里的 settings
/// 并不持有它；若直接整文件覆盖，任何一次界面设置变更（换主题、拖钉屏位置、切模式…）
/// 都会把云存储配置抹掉，用户就得重新配置。这里把磁盘上的受保护段合并回来再写。
#[tauri::command]
fn config_save(app: AppHandle, window: WebviewWindow, payload: String) -> Result<(), String> {
    let merged = {
        let disk: serde_json::Value = fs::read_to_string(config_path(&app)?)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_else(|| serde_json::json!({}));
        let mut incoming: serde_json::Value =
            serde_json::from_str(&payload).unwrap_or_else(|_| serde_json::json!({}));
        if !incoming.is_object() {
            incoming = serde_json::json!({});
        }
        protect_config_sections(&mut incoming, &disk);
        serde_json::to_string(&incoming).map_err(|e| e.to_string())?
    };
    fs::write(config_path(&app)?, merged.clone()).map_err(|e| e.to_string())?;
    for w in app.webview_windows().values() {
        if w.label() != window.label() {
            let _ = w.emit("config-changed", &merged);
        }
    }
    Ok(())
}

/// 受保护段：由 Rust 独占维护，前端保存时不得丢失
const PROTECTED_CONFIG_KEYS: [&str; 1] = ["cloud"];

fn protect_config_sections(incoming: &mut serde_json::Value, disk: &serde_json::Value) {
    for k in PROTECTED_CONFIG_KEYS {
        if let Some(v) = disk.get(k) {
            if !v.is_null() && incoming.get(k).map(|x| x.is_null()).unwrap_or(true) {
                incoming[k] = v.clone();
            }
        }
    }
}

#[cfg(test)]
mod config_protect_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn 前端保存不会抹掉云存储配置() {
        let disk = json!({ "theme": "light", "cloud": { "enabled": true, "email": "a@qq.com", "secretEnc": "x" } });
        let mut incoming = json!({ "theme": "dark" });
        protect_config_sections(&mut incoming, &disk);
        assert_eq!(incoming["cloud"]["email"], "a@qq.com");
        assert_eq!(incoming["theme"], "dark");
    }

    #[test]
    fn 前端显式带cloud时以本次为准() {
        let disk = json!({ "cloud": { "enabled": true } });
        let mut incoming = json!({ "cloud": { "enabled": false } });
        protect_config_sections(&mut incoming, &disk);
        assert_eq!(incoming["cloud"]["enabled"], false);
    }

    #[test]
    fn 磁盘没有cloud时不凭空造字段() {
        let disk = json!({ "theme": "light" });
        let mut incoming = json!({ "theme": "dark" });
        protect_config_sections(&mut incoming, &disk);
        assert!(incoming.get("cloud").is_none());
    }
}

/// 悬浮窗几何：w/h 逻辑像素，overflow 为露出屏幕右缘外的比例（半露态），由 Rust 计算物理坐标。
/// 多显示器 / 混合 DPI 适配：
/// - 目标显示器默认取「鼠标当前所在屏幕」（用户此刻的工作屏），可强制主屏；
/// - 使用该显示器的 work area（自动隐藏任务栏时为正确的可用区）；
/// - 支持负坐标副屏（工作区位于主屏左侧时 px 为负也能正确贴边）。
#[tauri::command]
fn dock_layout(
    app: AppHandle,
    label: String,
    w: f64,
    h: f64,
    overflow: f64,
    visible: bool,
    prefer_primary: Option<bool>,
) -> Result<(), String> {
    let win = app.get_webview_window(&label).ok_or("window missing")?;
    if !visible {
        let _ = win.hide();
        return Ok(());
    }
    #[cfg(windows)]
    let (wa_x, wa_y, wa_w, wa_h, scale) = {
        use windows_sys::Win32::Foundation::POINT;
        use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;
        // 鼠标所在的物理屏幕坐标（用于判断用户当前工作屏）
        let cursor: Option<(i32, i32)> = unsafe {
            let mut pt: POINT = std::mem::zeroed();
            if GetCursorPos(&mut pt) != 0 { Some((pt.x, pt.y)) } else { None }
        };
        let fallback = win.current_monitor().map_err(|e| e.to_string())?.ok_or("no monitor".to_string())?;
        let monitors = win.available_monitors().unwrap_or_default();
        let chosen = if prefer_primary.unwrap_or(false) {
            win.primary_monitor().ok().flatten().unwrap_or_else(|| fallback.clone())
        } else {
            cursor
                .and_then(|(cx, cy)| {
                    monitors.iter().find(|m| {
                        let p = m.position();
                        let s = m.size();
                        cx >= p.x && cx < p.x + s.width as i32 && cy >= p.y && cy < p.y + s.height as i32
                    }).cloned()
                })
                .unwrap_or_else(|| fallback.clone())
        };
        let wa = chosen.work_area();
        let sc = chosen.scale_factor();
        (wa.position.x as f64, wa.position.y as f64, wa.size.width as f64, wa.size.height as f64, sc)
    };
    #[cfg(not(windows))]
    let (wa_x, wa_y, wa_w, wa_h, scale) = {
        let m = win.current_monitor().map_err(|e| e.to_string())?.ok_or("no monitor".to_string())?;
        let wa = m.work_area();
        (wa.position.x as f64, wa.position.y as f64, wa.size.width as f64, wa.size.height as f64, m.scale_factor())
    };
    /* 贴右缘；若工作区放不下，至少留 64px 可见 */
    let (w_phys, h_phys, px, py) = panel_geometry(wa_x, wa_y, wa_w, wa_h, scale, w, h, overflow);
    win.set_size(PhysicalSize::new(w_phys, h_phys)).map_err(|e| e.to_string())?;
    win.set_position(PhysicalPosition::new(px, py)).map_err(|e| e.to_string())?;
    let _ = win.show();
    Ok(())
}

/// 悬浮窗几何计算（纯函数，便于单测覆盖多显示器 / 混合 DPI）。
/// 输入为显示器的物理 work area 与缩放比，输出为窗口物理尺寸与物理位置。
/// - 支持负坐标副屏（工作区位于主屏左侧时贴的是副屏右缘）；
/// - 支持 125% / 150% 等混合缩放；
/// - 工作区放不下时至少保留 64px 可见，避免整块跑到屏幕外。
#[allow(clippy::too_many_arguments)]
fn panel_geometry(
    wa_x: f64,
    wa_y: f64,
    wa_w: f64,
    wa_h: f64,
    scale: f64,
    w: f64,
    h: f64,
    overflow: f64,
) -> (u32, u32, i32, i32) {
    let w_phys = (w * scale).min(wa_w.max(64.0));
    let h_phys = (h * scale).max(1.0);
    let overflow_phys = (overflow * scale).max(0.0);
    let mut px = wa_x + wa_w - w_phys + overflow_phys;
    if px + w_phys < wa_x + 64.0 {
        px = wa_x + wa_w - 64.0;
    }
    let py = wa_y + (wa_h - h_phys) / 2.0;
    (
        w_phys.round().max(1.0) as u32,
        h_phys.round().max(1.0) as u32,
        px.round() as i32,
        py.round() as i32,
    )
}

/// 判断窗口是否处在「看不见」的异常几何：停在最小化占位坐标 (-32000)，或尺寸退化。
/// 纯函数，便于单测。
fn needs_revive(x: i32, y: i32, w: u32, h: u32) -> bool {
    x <= -30000 || y <= -30000 || w < 80 || h < 80
}

/// 把窗口恢复到「屏幕上、有正常尺寸」的可见状态。
/// 背景：窗口被最小化后再 hide()/show()，Windows 会留下 WS_VISIBLE 但位置停在
/// (-32000,-32000)、尺寸 160x28 的夹缝状态；此时 SW_RESTORE（Tauri 的 unminimize）
/// 是空操作，托盘「显示主界面」看似成功却永远唤不出来。
fn revive_window(win: &tauri::WebviewWindow) {
    let _ = win.unminimize();
    let _ = win.show();
    let bad = match (win.outer_position(), win.outer_size()) {
        (Ok(pos), Ok(size)) => needs_revive(pos.x, pos.y, size.width, size.height),
        _ => false,
    };
    if bad {
        if let Ok(Some(m)) = win.primary_monitor() {
            let wa = m.work_area();
            let (aw, ah) = (wa.size.width as i32, wa.size.height as i32);
            /* 尺寸仍合理就保留原尺寸，只把位置搬回来 */
            let (sw, sh) = match win.outer_size() {
                Ok(sz) if sz.width >= 80 && sz.height >= 80 => (sz.width as i32, sz.height as i32),
                _ => (900.min(aw), 600.min(ah)),
            };
            let sw = sw.clamp(200, aw.max(200));
            let sh = sh.clamp(160, ah.max(160));
            let x = wa.position.x + (aw - sw) / 2;
            let y = wa.position.y + (ah - sh) / 2;
            let _ = win.set_size(tauri::PhysicalSize::new(sw as u32, sh as u32));
            let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
        }
    }
    let _ = win.set_focus();
}

/// ── 浮窗按需创建 / 销毁（内存优化核心）──
///
/// 这三个窗口原本在 `tauri.conf.json` 里静态声明，Tauri 会在启动时就把
/// 4 个 WebView2 全部建好并**一直存活**（`hide()` 不会释放渲染进程）：
/// 每个 renderer 约 30~50 MB 私有内存，整机常驻因此逼近 280 MB。
/// 现在改为「用到才创建、不用立即 destroy」，只看主界面时只剩 1 个 renderer。
///
/// 参数必须与原先的窗口声明逐一对应，尤其是 `stick` 的标题：
/// 桌面感知靠 `FindWindowExW` 按标题定位便签窗口（见 STICK_WIN_TITLE）。
fn ensure_window(app: &AppHandle, label: &str) -> Result<(WebviewWindow, bool), String> {
    ensure_window_with(app, label, None, None)
}

/// 同上，但可注入一段初始化脚本（新窗口的页面在加载前就能拿到上下文，
/// 不用等「窗口建好 → 事件送达」这种有时序竞态的传递方式），
/// 并可指定「页面加载完成后要做什么」（例如把窗口显示出来）。
fn ensure_window_with(
    app: &AppHandle,
    label: &str,
    init_script: Option<String>,
    on_loaded: Option<Box<dyn Fn(WebviewWindow) + Send + Sync>>,
) -> Result<(WebviewWindow, bool), String> {
    if let Some(w) = app.get_webview_window(label) {
        return Ok((w, false));
    }
    struct Spec {
        title: &'static str,
        url: &'static str,
        w: f64,
        h: f64,
        min: Option<(f64, f64)>,
        on_top: bool,
        resizable: bool,
        center: bool,
    }
    let spec = match label {
        "panel" => Spec {
            title: "轻记悬浮窗", url: "panel.html", w: 62.0, h: 104.0,
            min: None, on_top: true, resizable: false, center: false,
        },
        "stick" => Spec {
            title: STICK_WIN_TITLE, url: "stick.html", w: 380.0, h: 440.0,
            min: Some((320.0, 260.0)), on_top: false, resizable: true, center: true,
        },
        "timer" => Spec {
            title: "轻记计时", url: "timer.html", w: 268.0, h: 140.0,
            min: Some((268.0, 140.0)), on_top: true, resizable: false, center: false,
        },
        other => return Err(format!("未知的浮窗 label: {other}")),
    };

    let mut b = WebviewWindowBuilder::new(app, label, WebviewUrl::App(spec.url.into()))
        .title(spec.title)
        .inner_size(spec.w, spec.h)
        .decorations(false)
        .transparent(true)
        .always_on_top(spec.on_top)
        .skip_taskbar(true)
        .resizable(spec.resizable)
        .shadow(false)
        .focused(false)
        .visible(false);
    if let Some((mw, mh)) = spec.min {
        b = b.min_inner_size(mw, mh);
    }
    if spec.center {
        b = b.center();
    }
    if let Some(js) = init_script {
        b = b.initialization_script(js);
    }
    if let Some(cb) = on_loaded {
        b = b.on_page_load(move |win, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                cb(win);
            }
        });
    }
    let win = b.build().map_err(|e| e.to_string())?;
    /* 新建的窗口一律先隐藏：位置与显隐交给它自己的页面决定
       （面板用 dock_layout 贴右缘、便签用 restore() 恢复上次位置），
       Rust 这里抢先 show 会让窗口先在默认位置闪一下再跳走。 */
    Ok((win, true))
}

/// 销毁浮窗，释放它的 WebView2 渲染进程。
/// 钉屏在销毁前由 Rust 兜底保存几何：前端记位置带防抖，
/// 「刚拖动完就关闭」时可能来不及落盘。
///
/// 销毁被推迟到本轮命令返回之后（run_on_main_thread 排队执行）：
/// 触发销毁的往往就是这个窗口自己（面板点「关闭悬浮窗」），
/// 立刻 destroy 会让它的 IPC 响应发不出去、后续指令也随窗口一起消失。
fn close_window(app: &AppHandle, label: &str) {
    let Some(w) = app.get_webview_window(label) else { return };
    if label == "stick" {
        save_stick_geo(app, &w);
    }
    /* 销毁推迟到下一轮事件循环之后：
       触发销毁的往往就是这个窗口自己（面板点「关闭悬浮窗」），
       立刻 destroy 会让它的 IPC 响应发不出去、后续指令也随窗口一起消失。
       这里用「后台线程 + 短暂延时」而不是 run_on_main_thread，
       因为后者在主线程调用时会立即执行（见 wry 的 send_user_message）。 */
    let app2 = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(120));
        let _ = app2.run_on_main_thread(move || {
            let _ = w.destroy();
        });
    });
}

/// 把钉屏当前物理位置/尺寸写回配置文件的 stick 段（保留其它字段）。
fn save_stick_geo(app: &AppHandle, win: &WebviewWindow) {
    let (Ok(p), Ok(sz)) = (win.outer_position(), win.outer_size()) else { return };
    let Some(path) = config_path(app).ok() else { return };
    let mut root = read_config(app);
    if !root.is_object() {
        root = serde_json::json!({});
    }
    if let Some(obj) = root.as_object_mut() {
        let s = obj
            .entry("stick")
            .or_insert_with(|| serde_json::json!({}));
        if let Some(so) = s.as_object_mut() {
            so.insert("x".into(), serde_json::json!(p.x));
            so.insert("y".into(), serde_json::json!(p.y));
            so.insert("w".into(), serde_json::json!(sz.width));
            so.insert("h".into(), serde_json::json!(sz.height));
        }
    }
    let _ = fs::write(&path, serde_json::to_string(&root).unwrap_or_default());
}

/// 读配置文件（失败返回空对象，调用方按缺省处理）。
fn read_config(app: &AppHandle) -> serde_json::Value {
    let Ok(path) = config_path(app) else {
        return serde_json::json!({});
    };
    let raw = fs::read_to_string(&path).unwrap_or_default();
    serde_json::from_str(&raw).unwrap_or_else(|_| serde_json::json!({}))
}

#[tauri::command]
fn show_main(app: AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("main") {
        revive_window(&w);
    }
    Ok(())
}

#[tauri::command]
async fn win_show(app: AppHandle, label: String, visible: bool) -> Result<(), String> {
    let (w, created) = match app.get_webview_window(&label) {
        Some(w) => (w, false),
        None => {
            /* 窗口已按需销毁：要显示就重建；要求隐藏而它本就不存在，无事可做 */
            if !visible {
                return Ok(());
            }
            ensure_window(&app, &label)?
        }
    };
    if visible {
        revive_window(&w);
        let _ = w.emit("win-shown", "");
    } else {
        /* 先取消最小化再隐藏：避免留下「可见但停在 -32000」的夹缝状态 */
        let _ = w.unminimize();
        let _ = w.hide();
    }
    let _ = created;
    Ok(())
}

/// Alt + 拖拽移动窗口（窄窗口下标题栏可拖区域不足时的备用方式）。
/// 由前端在 mousedown（Alt 键 + 非输入区）时调用，start_dragging 需要处于用户手势上下文。
#[tauri::command]
fn drag_window(app: AppHandle, label: String) -> Result<(), String> {
    let w = app.get_webview_window(&label).ok_or("window missing".to_string())?;
    let _ = w.unminimize();
    let _ = w.start_dragging();
    Ok(())
}

/// 前台是否为「可用桌面态」：桌面本体 / 我方自有窗口 / 悬浮窗所在副屏。
/// 自有窗口判定避免钉屏或主界面获得焦点时被误隐藏造成自我隐藏死循环。
#[cfg(windows)]
fn is_desktop_foreground(app: &AppHandle) -> bool {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTOPRIMARY};
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetClassNameW, GetForegroundWindow, GetWindowRect};
    unsafe {
        let hw = GetForegroundWindow();
        if hw.is_null() {
            return true; // 偶发取不到前台，保守不隐藏
        }
        // 我方窗口（主界面 / 悬浮窗 / 钉屏）持有前台 → 视为可用，交互时不自我隐藏
        for label in ["main", "panel", "stick"] {
            if let Some(w) = app.get_webview_window(label) {
                if let Ok(h) = w.hwnd() {
                    if h.0 as isize == hw as isize {
                        return true;
                    }
                }
            }
        }
        // 副屏特例：前台落在主屏左侧的另一显示器时，悬浮窗应留在副屏
        if let Some(panel) = app.get_webview_window("panel") {
            if panel.hwnd().is_ok() {
                let mut rect = std::mem::zeroed();
                if GetWindowRect(hw as HWND, &mut rect) == 1 && rect.left >= 0 {
                    let mi = MonitorFromWindow(hw as HWND, MONITOR_DEFAULTTOPRIMARY);
                    let mut info: MONITORINFO = std::mem::zeroed();
                    info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
                    if GetMonitorInfoW(mi, &mut info) == 1 && info.rcWork.left < 0 {
                        return true;
                    }
                }
            }
        }
        // 桌面本体
        let mut buf = [0u16; 128];
        let n = GetClassNameW(hw as HWND, buf.as_mut_ptr(), 128);
        if n <= 0 {
            return false;
        }
        let cls = String::from_utf16_lossy(&buf[..n as usize]);
        cls == "Progman" || cls.starts_with("WorkerW")
    }
}
#[cfg(not(windows))]
fn is_desktop_foreground(_app: &AppHandle) -> bool { true }

/// 心跳：每 20 秒向所有窗口发一次 `app-tick`。
/// 提醒检测与「已逾期」文案原本只靠主窗口的 setInterval，而窗口被隐藏/最小化后
/// WebView2 会对隐藏页面做后台定时器节流甚至冻结，导致到点不提醒、界面显示旧时间。
/// Rust 线程不受节流影响，事件送达后页面的回调会正常执行。
fn spawn_heartbeat(app: &AppHandle) {
    let handle = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(20_000));
        for w in handle.webview_windows().values() {
            let _ = w.emit("app-tick", "");
        }
    });
}

/// 本地时区相对 UTC 的偏移（分钟，东为正）。用于把 epoch ms 换算成本地日历。
#[cfg(windows)]
fn tz_bias_min() -> i64 {
        use windows_sys::Win32::System::Time::{GetTimeZoneInformation, TIME_ZONE_INFORMATION};
        const TIME_ZONE_ID_DAYLIGHT: u32 = 2;
    unsafe {
        let mut tz: TIME_ZONE_INFORMATION = std::mem::zeroed();
        let kind = GetTimeZoneInformation(&mut tz);
        let bias = if kind == TIME_ZONE_ID_DAYLIGHT {
            tz.Bias + tz.DaylightBias
        } else {
            tz.Bias + tz.StandardBias
        };
        // Windows 的 Bias 定义：UTC = 本地时间 + bias，故东八区为 -480
        -(bias as i64)
    }
}

#[cfg(not(windows))]
fn tz_bias_min() -> i64 {
    0
}

/// 到点提醒线程：判定与触发都在 Rust 侧完成。
/// 之所以不放在前端定时器里 —— 主窗口隐藏到托盘后 Chromium 会节流甚至挂起该页面的
/// JS 定时器，90 秒的判定窗口很容易被整段跨过，表现就是「到点没反应、打开才看到逾期」。
fn spawn_reminders(app: &AppHandle) {
    let handle = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(15_000));
        let _ = check_reminders(&handle);
    });
}

fn fired_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_dir(app)?.join("qingji-fired.json"))
}

fn load_fired(app: &AppHandle) -> std::collections::HashSet<String> {
    let raw = fired_path(app).ok().and_then(|p| fs::read_to_string(p).ok()).unwrap_or_default();
    let v: serde_json::Value = serde_json::from_str(&raw).unwrap_or_else(|_| serde_json::json!([]));
    v.as_array()
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default()
}

fn save_fired(app: &AppHandle, fired: &mut std::collections::HashSet<String>) {
    if fired.len() > 300 {
        // 集合无序，直接保留一半，够覆盖数天的提醒实例
        let keep: Vec<String> = fired.iter().take(150).cloned().collect();
        fired.clear();
        fired.extend(keep);
    }
    if let Ok(p) = fired_path(app) {
        let list: Vec<&String> = fired.iter().collect();
        if let Ok(s) = serde_json::to_string(&list) {
            let _ = fs::write(p, s);
        }
    }
}

/// 跑一次到点检查（供线程与单元测试调用）。返回本次触发的条数。
fn check_reminders(app: &AppHandle) -> Result<usize, String> {
    let raw = fs::read_to_string(store_path(app)?).unwrap_or_default();
    if raw.trim().is_empty() {
        return Ok(0);
    }
    let data: serde_json::Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let tz = tz_bias_min();
    let mut fired = load_fired(app);
    let due = remind::due_reminders(&data, now, tz, &fired);
    let mut fired_any = 0usize;
    for d in due {
        let key = remind::fire_key(&d);
        if fired.contains(&key) {
            continue;
        }
        fired.insert(key);
        fired_any += 1;
        let title = format!(
            "轻记 · {}{}",
            if d.title.is_empty() { "（无标题）" } else { d.title.as_str() },
            if d.late { "（补发）" } else { "" }
        );
        let body: String = if d.text.trim().is_empty() { "到点了".into() } else { d.text.chars().take(120).collect() };
        match d.style.as_str() {
            "popup" => {
                /* 消息提示：主窗口在前台聚焦 → 弹应用内提醒卡片；否则（隐藏/最小化/失焦）让任务栏图标
                   闪烁橙红色边框，类似新消息提醒，且不抢当前应用的焦点 */
                let focused = app
                    .get_webview_window("main")
                    .map(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false))
                    .unwrap_or(false);
                if focused {
                    let _ = app.emit(
                        "reminder-fire",
                        serde_json::json!({ "id": d.id, "title": d.title, "text": d.text, "late": d.late }),
                    );
                } else if let Some(w) = app.get_webview_window("main") {
                    let _ = w.request_user_attention(Some(UserAttentionType::Critical));
                }
            }
            _ => {
                /* 系统弹框（toast）以及任何兜底：始终走 Windows 通知中心 */
                let _ = notify_balloon(app.clone(), title, body, Some(d.id.clone()));
            }
        }
    }
    if fired_any > 0 {
        save_fired(app, &mut fired);
    }
    Ok(fired_any)
}

fn spawn_desktop_watch(app: &AppHandle) {
    let handle = app.clone();
    std::thread::spawn(move || {
        let mut last = true; // 事件只在变化时推送，稳态下近零开销
        loop {
            std::thread::sleep(std::time::Duration::from_millis(700));
            let vis = is_desktop_foreground(&handle);
            if vis != last {
                last = vis;
                let _ = handle.emit("desktop-visible", vis);
            }
        }
    });
}

/// 查询窗口物理位置/尺寸/缩放（钉住模式记忆位置用）
/// 窗口当前是否真的可见（既没被隐藏也没被最小化）。
/// 提醒通道选择用：主界面被隐藏/最小化时，「界面提醒」必须走系统通知或先把窗口唤回，
/// 否则提醒只弹在看不见的窗口里。
#[tauri::command]
fn win_visible(app: AppHandle, label: String) -> bool {
    match app.get_webview_window(&label) {
        Some(w) => w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false),
        None => false,
    }
}

#[tauri::command]
fn win_geo(app: AppHandle, label: String) -> Result<String, String> {
    let w = app.get_webview_window(&label).ok_or("window missing".to_string())?;
    let p = w.outer_position().map_err(|e| e.to_string())?;
    let s = w.outer_size().map_err(|e| e.to_string())?;
    let sf = w.scale_factor().map_err(|e| e.to_string())?;
    Ok(format!(
        "{{\"x\":{},\"y\":{},\"w\":{},\"h\":{},\"s\":{}}}",
        p.x, p.y, s.width, s.height, sf
    ))
}

/// 权威地切换浮窗模式（悬浮窗 / 钉屏 互斥）。
/// 用与托盘相同的「定向 emit」直接通知目标窗口，避免广播在隐藏窗口上不可靠；
/// 同时由 Rust 直接隐藏非活动窗口，保证「关得掉」与互斥。
fn apply_mode_inner(app: &AppHandle, mode: &str) {
    /* 模式必须先落盘再建窗：新建窗口的 JS 可能来不及收事件，它会从配置里读模式自举。
       另外托盘切换时前端窗口可能隐藏、收不到广播，落盘保证「配置 = 实际模式」 */
    let prev = read_active_mode(app).unwrap_or_else(|| "none".to_string());
    let _ = persist_active_mode(app, mode);
    /* v1.4.5-alpha8：切换前的模式快照。两个浮窗互斥替换（dock↔stick）或任一→none 时，
       新出现（或仍存活）的窗口会据此提示「已从 X 切到 Y」，不再静默关掉另一个窗口。
       同时通过初始化脚本 + 事件双通道送达，覆盖「窗口被销毁重建」与「窗口已存在被唤回」两种情形 */
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let hint = serde_json::json!({ "from": prev, "to": mode, "at": now_ms });
    let hint_js = format!("window.__QJ_MODE_HINT={};", hint);
    // 先通知仍然存活的窗口（含被隐藏的主界面，它靠这个同步按钮状态）
    if let Some(p) = app.get_webview_window("panel") {
        let _ = p.emit("mode-changed", mode);
        let _ = p.emit("mode-switch-hint", &hint);
    }
    if let Some(s) = app.get_webview_window("stick") {
        let _ = s.emit("mode-changed", mode);
        let _ = s.emit("mode-switch-hint", &hint);
    }
    if let Some(m) = app.get_webview_window("main") {
        let _ = m.emit("mode-changed", mode);
        let _ = m.emit("mode-switch-hint", &hint);
    }
    // 再销毁不该存在的浮窗，回收它们的 WebView2 渲染进程（互斥 + 省内存）
    match mode {
        "dock" => {
            close_window(app, "stick");
            let (p, created) = match ensure_window_with(app, "panel", Some(hint_js.clone()), None) {
                Ok(v) => v,
                Err(_) => return,
            };
            if !created {
                /* 已存在的面板：直接唤回（位置由它自己的 dock_layout 负责） */
                revive_window(&p);
            }
            /* 新建的面板：隐藏着等它的页面 boot() → reload() → syncWants()
               → dock_layout 贴到右缘并显示；这里抢先 show 会闪一下 */
        }
        "stick" => {
            close_window(app, "panel");
            let (s, created) = match ensure_window_with(app, "stick", Some(hint_js.clone()), None) {
                Ok(v) => v,
                Err(_) => return,
            };
            if !created {
                revive_window(&s);
            }
            /* 新建的便签：页面 boot() 会读配置自举（activeMode=stick），
               先 restore() 恢复上次位置再显示，避免在默认位置闪一下 */
        }
        _ => {
            close_window(app, "panel");
            close_window(app, "stick");
        }
    }
}

#[tauri::command]
async fn apply_mode(app: AppHandle, mode: String) -> Result<(), String> {
    apply_mode_inner(&app, &mode);
    Ok(())
}

/// 鼠标所在屏幕的工作区（物理坐标 + 缩放比），用于贴边定位浮窗。
#[cfg(windows)]
fn cursor_work_area(app: &AppHandle) -> (i32, i32, i32, i32, f64) {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let cursor: Option<(i32, i32)> = unsafe {
        let mut pt: POINT = std::mem::zeroed();
        if GetCursorPos(&mut pt) != 0 { Some((pt.x, pt.y)) } else { None }
    };
    let fallback = app
        .get_webview_window("main")
        .and_then(|w| w.current_monitor().ok().flatten())
        .or_else(|| {
            app.get_webview_window("panel")
                .and_then(|w| w.current_monitor().ok().flatten())
        });
    let monitors = app
        .get_webview_window("main")
        .map(|w| w.available_monitors().unwrap_or_default())
        .unwrap_or_default();
    let chosen = cursor
        .and_then(|(cx, cy)| {
            monitors
                .iter()
                .find(|m| {
                    let p = m.position();
                    let s = m.size();
                    cx >= p.x && cx < p.x + s.width as i32 && cy >= p.y && cy < p.y + s.height as i32
                })
                .cloned()
        })
        .or(fallback);
    match chosen {
        Some(m) => {
            let wa = m.work_area();
            (
                wa.position.x as i32,
                wa.position.y as i32,
                wa.size.width as i32,
                wa.size.height as i32,
                m.scale_factor(),
            )
        }
        None => (0, 0, 1920, 1080, 1.0),
    }
}

/// 计时浮窗位置单独存一个文件：避免与主窗口共用的配置文件互相覆盖
fn timer_pos_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = store_path(app)?;
    Ok(dir.parent().unwrap_or(std::path::Path::new(".")).join("timer-window.json"))
}

fn saved_timer_pos(app: &AppHandle) -> Option<(i32, i32)> {
    let p = timer_pos_path(app).ok()?;
    let raw = fs::read_to_string(p).ok()?;
    let v: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let x = v.get("x")?.as_i64()? as i32;
    let y = v.get("y")?.as_i64()? as i32;
    Some((x, y))
}

/// 记录计时浮窗当前的位置（拖动后调用）
#[tauri::command]
fn timer_save_pos(app: AppHandle) -> Result<(), String> {
    let w = app.get_webview_window("timer").ok_or("window missing".to_string())?;
    let p = w.outer_position().map_err(|e| e.to_string())?;
    let path = timer_pos_path(&app)?;
    let out = serde_json::json!({ "x": p.x, "y": p.y });
    fs::write(&path, out.to_string()).map_err(|e| e.to_string())?;
    Ok(())
}

/// 计时悬浮窗：开始计时后隐藏主界面 / 悬浮窗 / 钉屏，只留计时浮窗浮在最上层。
/// origin 记录计时是从哪个界面开始的，结束后回到那个界面。
#[tauri::command]
async fn timer_start(app: AppHandle, note_id: String, title: String, origin: String) -> Result<(), String> {
    for label in ["main", "panel", "stick"] {
        if let Some(w) = app.get_webview_window(label) {
            let _ = w.hide();
        }
    }
    let payload = serde_json::json!({ "id": note_id, "title": title, "origin": origin });
    /* 计时窗按需创建（不再常驻）：上下文通过初始化脚本注入，
       页面在加载前就能拿到，不依赖「建窗 → 发事件」的时序。
       窗口先隐藏着，等页面加载完成再摆位置并显示，避免白闪。 */
    let js = format!(
        "window.__QINGJI_TIMER_CTX = {};",
        payload.to_string()
    );
    let app2 = app.clone();
    let place = move |t: WebviewWindow| {
        let _ = t.set_always_on_top(true);
        /* 贴到鼠标所在屏幕的右下角，避开任务栏；用户拖动过的位置优先 */
        let (wx, wy, ww, wh, scale) = cursor_work_area(&app2);
        let w_phys = (268.0 * scale).round() as i32;
        let h_phys = (140.0 * scale).round() as i32;
        let (x, y) = match saved_timer_pos(&app2) {
            Some((sx, sy)) => (sx, sy),
            None => (
                wx + ww - w_phys - (24.0 * scale) as i32,
                wy + wh - h_phys - (24.0 * scale) as i32,
            ),
        };
        let _ = t.set_size(PhysicalSize::new(w_phys as u32, h_phys as u32));
        let _ = t.set_position(PhysicalPosition::new(x, y));
        let _ = t.show();
        let _ = t.set_focus();
    };
    if let Ok((t, created)) = ensure_window_with(&app, "timer", Some(js), Some(Box::new(place))) {
        let _ = t.emit("timer-show", payload.to_string());
        if !created {
            /* 窗口已存在（复用）：直接摆好位置显示 */
            let (wx, wy, ww, wh, scale) = cursor_work_area(&app);
            let w_phys = (268.0 * scale).round() as i32;
            let h_phys = (140.0 * scale).round() as i32;
            let (x, y) = match saved_timer_pos(&app) {
                Some((sx, sy)) => (sx, sy),
                None => (
                    wx + ww - w_phys - (24.0 * scale) as i32,
                    wy + wh - h_phys - (24.0 * scale) as i32,
                ),
            };
            let _ = t.set_size(PhysicalSize::new(w_phys as u32, h_phys as u32));
            let _ = t.set_position(PhysicalPosition::new(x, y));
            let _ = t.set_always_on_top(true);
            let _ = t.show();
            let _ = t.set_focus();
        }
    }
    Ok(())
}

/// 结束计时：销毁计时浮窗（回收它的渲染进程），回到计时开始的界面。
#[tauri::command]
async fn timer_end(app: AppHandle, origin: String) -> Result<(), String> {
    close_window(&app, "timer");
    match origin.as_str() {
        "panel" => {
            if let Ok((p, _)) = ensure_window(&app, "panel") {
                revive_window(&p);
                let _ = p.emit("win-shown", "");
            }
        }
        "stick" => {
            if let Ok((s, _)) = ensure_window(&app, "stick") {
                revive_window(&s);
                let _ = s.emit("win-shown", "");
            }
        }
        _ => {
            if let Some(m) = app.get_webview_window("main") {
                revive_window(&m);
                let _ = m.emit("win-shown", "");
            }
        }
    }
    Ok(())
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    /* 「关闭软件时同步」：退出前把新数据端同步到旧数据端（最多等 15 秒） */
    cloud_cmd::sync_on_exit(&app);
    app.exit(0)
}

/// 应用数据目录（供设置界面显示数据路径）
/// 列出某个文件夹里的轻记备份文件（qingji-data-* / qingji-config-* / 导出的 JSON）。
/// 返回 JSON 数组：[{ name, path, kind, mtime }]，按修改时间从新到旧。
#[tauri::command]
fn list_backups(dir: String) -> Result<String, String> {
    let base = std::path::Path::new(dir.trim().trim_matches('"'));
    if !base.is_dir() {
        return Err("文件夹不存在".into());
    }
    let mut out: Vec<serde_json::Value> = Vec::new();
    let rd = fs::read_dir(base).map_err(|e| format!("读取文件夹失败：{}", e))?;
    for entry in rd.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = match path.file_name().and_then(|n| n.to_str()) {
            Some(n) => n.to_string(),
            None => continue,
        };
        let low = name.to_ascii_lowercase();
        if !low.ends_with(".json") {
            continue;
        }
        let kind = if low.starts_with("qingji-config-") {
            "config"
        } else if low.starts_with("qingji-data-") {
            "data"
        } else {
            /* 其它 json：只有内容里确实有 notes 数组才算备份，避免把无关文件列出来 */
            let head = fs::read_to_string(&path).unwrap_or_default();
            if head.contains("\"notes\"") { "export" } else { continue }
        };
        let mtime = path
            .metadata()
            .and_then(|m| m.modified())
            .map(|t| {
                t.duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0)
            })
            .unwrap_or(0);
        out.push(serde_json::json!({
            "name": name,
            "path": path.to_string_lossy(),
            "kind": kind,
            "mtime": mtime,
        }));
    }
    out.sort_by(|a, b| {
        let ma = a.get("mtime").and_then(|v| v.as_i64()).unwrap_or(0);
        let mb = b.get("mtime").and_then(|v| v.as_i64()).unwrap_or(0);
        mb.cmp(&ma)
    });
    Ok(serde_json::Value::Array(out).to_string())
}

/// 从备份文件恢复：把选中的备份写回本机数据/配置文件，并通知所有窗口刷新。
/// 返回一句可读的结果说明。
#[tauri::command]
fn restore_backup(app: AppHandle, path: String) -> Result<String, String> {
    let src = std::path::Path::new(path.trim().trim_matches('"'));
    if !src.is_file() {
        return Err("备份文件不存在".into());
    }
    let raw = fs::read_to_string(src).map_err(|e| format!("读取备份失败：{}", e))?;
    let name = src
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut wrote: Vec<&str> = Vec::new();

    if name.starts_with("qingji-config-") {
        let dst = config_path(&app)?;
        fs::write(&dst, &raw).map_err(|e| format!("写入配置失败：{}", e))?;
        wrote.push("配置");
        notify_config(&app, &raw);
    } else if name.starts_with("qingji-data-") {
        let dst = store_path(&app)?;
        fs::write(&dst, &raw).map_err(|e| format!("写入数据失败：{}", e))?;
        wrote.push("备忘数据");
        notify_data(&app, &raw);
    } else {
        /* 「导出数据」的格式：{ app:"qingji", version, notes, cats } → 转成本机数据文件 */
        let v: serde_json::Value =
            serde_json::from_str(&raw).map_err(|e| format!("备份内容不是合法 JSON：{}", e))?;
        let notes = v.get("notes").and_then(|x| x.as_array()).cloned();
        match notes {
            Some(list) => {
                let cats = v.get("cats").and_then(|x| x.as_array()).cloned().unwrap_or_default();
                let out = serde_json::json!({ "version": 2, "notes": list, "cats": cats });
                let text = out.to_string();
                let dst = store_path(&app)?;
                fs::write(&dst, &text).map_err(|e| format!("写入数据失败：{}", e))?;
                wrote.push("备忘数据");
                notify_data(&app, &text);
            }
            None => return Err("这个文件里没有备忘数据，无法恢复".into()),
        }
    }
    if wrote.iter().any(|s| *s == "备忘数据") {
        cloud_cmd::mark_dirty(); // 恢复了备忘数据：标记待同步
    }
    Ok(format!("已恢复{}", wrote.join("与")))
}

/// 把新数据广播给所有窗口（与 data_save 的广播方式一致）
fn notify_data(app: &AppHandle, payload: &str) {
    for w in app.webview_windows().values() {
        let _ = w.emit("data-changed", payload);
    }
}

/// 把新配置广播给所有窗口
fn notify_config(app: &AppHandle, payload: &str) {
    for w in app.webview_windows().values() {
        let _ = w.emit("config-changed", payload);
    }
}

#[tauri::command]
fn data_dir(app: AppHandle) -> Result<String, String> {
    let p = store_path(&app)?;
    Ok(p.parent().map(|x| x.display().to_string()).unwrap_or_default())
}

/// 读取本机图片文件，返回 `data:` URL。
/// 仅用于「仅保存本机路径」模式下的显示：备忘里存的是绝对路径，渲染时按需读回字节
/// 转成内联图片（不复制进应用数据，故只在当前这台机器有效）。
#[tauri::command]
fn read_image_b64(path: String) -> Result<String, String> {
    const MAX: u64 = 40 * 1024 * 1024; // 40MB 上限，异常大文件直接拒绝，避免拖垮界面
    let meta = fs::metadata(&path).map_err(|e| format!("读取失败：{}", e))?;
    if meta.len() > MAX {
        return Err("图片过大（超过 40MB）".to_string());
    }
    let bytes = fs::read(&path).map_err(|e| format!("读取失败：{}", e))?;
    let mime = image_mime(&path, &bytes);
    Ok(format!("data:{};base64,{}", mime, crate::imap::utf7::b64_encode(&bytes)))
}

/// 依据魔数（优先）与扩展名判断图片 MIME；无法识别时返回 octet-stream，由前端按加载失败处理。
fn image_mime(path: &str, bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) { return "image/png"; }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) { return "image/jpeg"; }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") { return "image/gif"; }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" { return "image/webp"; }
    if bytes.starts_with(b"BM") { return "image/bmp"; }
    match std::path::Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        _ => "application/octet-stream",
    }
}

/// 把数据文件与配置文件各复制一份带时间戳的备份到指定目录，返回备份目录
#[tauri::command]
fn export_backup(app: AppHandle, dir: String) -> Result<String, String> {
    let d = PathBuf::from(&dir);
    fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|e| e.to_string())?.as_secs();
    let data = store_path(&app).ok().and_then(|p| fs::read_to_string(p).ok());
    let conf = config_path(&app).ok().and_then(|p| fs::read_to_string(p).ok());
    if let Some(c) = data {
        fs::write(d.join(format!("qingji-data-{}.json", secs)), c).map_err(|e| e.to_string())?;
    }
    if let Some(c) = conf {
        fs::write(d.join(format!("qingji-config-{}.json", secs)), c).map_err(|e| e.to_string())?;
    }
    Ok(d.display().to_string())
}

/// 导出一份可迁移的 JSON（备忘+分类）到指定目录，返回写入的文件路径
#[tauri::command]
fn export_json(dir: String, filename: String, payload: String) -> Result<String, String> {
    let d = PathBuf::from(&dir);
    fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    let name = if filename.trim().is_empty() { "轻记备份.json".to_string() } else { filename };
    let p = d.join(name);
    fs::write(&p, payload).map_err(|e| e.to_string())?;
    Ok(p.display().to_string())
}

/// 在系统文件管理器中打开某个文件夹
#[tauri::command]
fn open_folder(path: String) -> Result<(), String> {
    #[cfg(windows)]
    let mut cmd = { let mut c = std::process::Command::new("explorer"); c.arg(path); c };
    #[cfg(target_os = "macos")]
    let mut cmd = { let mut c = std::process::Command::new("open"); c.arg(path); c };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = { let mut c = std::process::Command::new("xdg-open"); c.arg(path); c };
    cmd.spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// 读取上次保存的浮窗模式，决定开机是否直接显示主界面（避免闪一下再隐藏）
fn active_mode(app: &AppHandle) -> String {
    let raw = match config_path(app) {
        Ok(p) => fs::read_to_string(p).unwrap_or_default(),
        Err(_) => return "none".to_string(),
    };
    serde_json::from_str::<serde_json::Value>(&raw)
        .ok()
        .and_then(|v| v["activeMode"].as_str().map(|s| s.to_string()))
        .unwrap_or_else(|| "none".to_string())
}

fn toggle_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        if w.is_visible().unwrap_or(false) {
            let _ = w.hide();
        } else {
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
        }
    }
}

/// 单例检测：用一个命名互斥体占位，第二个实例发现已存在即直接退出，
/// 并尝试把已有实例的主界面唤到前台，避免同时开出多个窗口。
#[cfg(windows)]
fn claim_single_instance() -> bool {
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::CreateMutexW;
    let name: Vec<u16> = "Local\\QingJi.SingleInstance".encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let h = CreateMutexW(std::ptr::null(), 1, name.as_ptr());
        if h.is_null() {
            return true; // 创建失败时保守放行，不影响使用
        }
        GetLastError() != ERROR_ALREADY_EXISTS
    }
}
#[cfg(not(windows))]
fn claim_single_instance() -> bool { true }

/// 把已存在实例的主界面窗口唤到前台（仅当它本来就可见时）
#[cfg(windows)]
fn activate_existing_main() {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowW, IsWindowVisible, SetForegroundWindow, ShowWindow, SW_RESTORE,
    };
    let title: Vec<u16> = "轻记".encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let hwnd = FindWindowW(std::ptr::null(), title.as_ptr());
        if !hwnd.is_null() && IsWindowVisible(hwnd) != 0 {
            let _ = ShowWindow(hwnd, SW_RESTORE);
            let _ = SetForegroundWindow(hwnd);
        }
    }
}
#[cfg(not(windows))]
fn activate_existing_main() {}

/// 系统弹框提醒：Windows 右下角气泡通知（Shell_NotifyIcon 的 NIF_INFO）。
/// 用一个隐藏的托盘图标承载气泡，几秒后自动移除，不打扰常驻托盘本体。
/// 点击气泡会通过消息窗口回调打开主窗口并定位到对应备忘（note_id）。
#[tauri::command]
fn notify_balloon(app: AppHandle, title: String, body: String, note_id: Option<String>) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::Shell::{
            Shell_NotifyIconW, NOTIFYICONDATAW, NIF_ICON, NIF_INFO, NIF_TIP, NIIF_INFO, NIM_ADD, NIM_DELETE,
        };
        use windows_sys::Win32::UI::WindowsAndMessaging::{LoadIconW, IDI_INFORMATION};

        const UID: u32 = 0x5147;
        const WM_BALLOON_CLICK: u32 = 0x0400 + 1;

        fn to_w(s: &str) -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() }
        fn put(dst: &mut [u16], src: &[u16]) {
            let n = dst.len().min(src.len());
            dst[..n].copy_from_slice(&src[..n]);
            if n < dst.len() { dst[n] = 0; }
        }

        /* 气泡要挂在能收到回调的窗口上才会显示 */
        let hwnd: HWND = match ensure_balloon_window(app.clone()) {
            Some(h) => h as HWND,
            None => app
                .get_webview_window("main")
                .and_then(|w| w.hwnd().ok())
                .map(|h| h.0 as HWND)
                .unwrap_or(std::ptr::null_mut()),
        };
        if let Some(id) = note_id {
            set_pending_note(Some(id));
        }

        unsafe {
            let mut data: NOTIFYICONDATAW = std::mem::zeroed();
            data.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
            data.hWnd = hwnd;
            data.uID = UID;
            data.uCallbackMessage = WM_BALLOON_CLICK;
            data.uFlags = NIF_INFO | NIF_ICON | NIF_TIP;
            data.hIcon = LoadIconW(std::ptr::null_mut(), IDI_INFORMATION);
            put(&mut data.szTip, &to_w("轻记"));
            put(&mut data.szInfo, &to_w(&body));
            put(&mut data.szInfoTitle, &to_w(&title));
            data.dwInfoFlags = NIIF_INFO;
            Shell_NotifyIconW(NIM_ADD, &data as *const NOTIFYICONDATAW);
            /* 气泡显示几秒后移除隐藏图标（结构体含裸指针，不可跨线程传，这里就地重建） */
            let hwnd_v = hwnd as isize;
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(8));
                let mut d: NOTIFYICONDATAW = std::mem::zeroed();
                d.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
                d.hWnd = hwnd_v as HWND;
                d.uID = UID;
                Shell_NotifyIconW(NIM_DELETE, &d as *const NOTIFYICONDATAW);
            });
        }
    }
    Ok(())
}

/// 写入诊断日志（提醒发送失败等），保留最近 500 行
#[tauri::command]
fn append_log(app: AppHandle, line: String) -> Result<(), String> {
    let path = app_dir(&app)?.join("qingji.log");
    let mut lines: Vec<String> = fs::read_to_string(&path)
        .unwrap_or_default()
        .lines()
        .map(|s| s.to_string())
        .collect();
    lines.push(format!("[{}] {}", now_hms(), line));
    if lines.len() > 500 {
        lines = lines.split_off(lines.len() - 500);
    }
    fs::write(&path, lines.join("\n")).map_err(|e| e.to_string())?;
    Ok(())
}

/// 当前本地时间 HH:MM:SS
fn now_hms() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0) as i64;
    let local = secs + 8 * 3600; /* 固定按 UTC+8 展示，避免额外依赖时区库 */
    let h = (local / 3600) % 24;
    let m = (local % 3600) / 60;
    let s = local % 60;
    format!("{:02}:{:02}:{:02}", h, m, s)
}

/// ── 系统气泡点击 → 打开主窗口并定位备忘 ──
#[cfg(windows)]
mod balloon_click {
    use super::*;
    use std::sync::{Mutex, OnceLock};
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, RegisterClassW, TranslateMessage,
        HWND_MESSAGE, MSG, WNDCLASSW,
    };

    const WM_BALLOON_CLICK: u32 = 0x0400 + 1;

    static PENDING: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    static APP: OnceLock<Mutex<Option<AppHandle>>> = OnceLock::new();
    static WIN: OnceLock<Mutex<Option<isize>>> = OnceLock::new();

    fn pending() -> &'static Mutex<Option<String>> { PENDING.get_or_init(|| Mutex::new(None)) }
    fn app() -> &'static Mutex<Option<AppHandle>> { APP.get_or_init(|| Mutex::new(None)) }
    fn win() -> &'static Mutex<Option<isize>> { WIN.get_or_init(|| Mutex::new(None)) }

    pub fn set_pending(v: Option<String>) {
        if let Ok(mut g) = pending().lock() { *g = v; }
    }

    unsafe extern "system" fn wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if msg == WM_BALLOON_CLICK {
            let id = { pending().lock().ok().and_then(|mut g| g.take()) };
            let handle = { app().lock().ok().and_then(|g| g.clone()) };
            if let (Some(handle), Some(id)) = (handle, id) {
                let _ = handle.emit_to("main", "open-note", id);
                if let Some(w) = handle.get_webview_window("main") {
                    revive_window(&w);
                }
            }
            return 0;
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    /// 创建一个消息专用窗口（只收消息、不显示），用于接收气泡点击回调
    pub fn ensure(app_handle: AppHandle) -> Option<isize> {
        if let Ok(g) = win().lock() {
            if let Some(h) = *g { return Some(h); }
        }
        let class_name: Vec<u16> = "QingJiBalloonWnd".encode_utf16().chain(std::iter::once(0)).collect();
        unsafe {
            let hinst = GetModuleHandleW(std::ptr::null());
            let mut wc: WNDCLASSW = std::mem::zeroed();
            wc.lpfnWndProc = Some(wnd_proc);
            wc.hInstance = hinst;
            wc.lpszClassName = class_name.as_ptr();
            RegisterClassW(&wc);
            let hwnd = CreateWindowExW(
                0,
                class_name.as_ptr(),
                std::ptr::null(),
                0,
                0, 0, 0, 0,
                HWND_MESSAGE,
                std::ptr::null_mut(),
                hinst,
                std::ptr::null(),
            );
            if hwnd.is_null() { return None; }
            let hv = hwnd as isize;
            if let Ok(mut g) = win().lock() { *g = Some(hv); }
            if let Ok(mut g) = app().lock() { *g = Some(app_handle); }
            std::thread::spawn(move || {
                let mut msg: MSG = std::mem::zeroed();
                loop {
                    let r = GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0);
                    if r <= 0 { break; }
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            });
            Some(hv)
        }
    }
}

#[cfg(windows)]
fn ensure_balloon_window(app: AppHandle) -> Option<isize> {
    balloon_click::ensure(app)
}
#[cfg(not(windows))]
fn ensure_balloon_window(_app: AppHandle) -> Option<isize> {
    None
}
#[cfg(windows)]
fn set_pending_note(v: Option<String>) {
    balloon_click::set_pending(v);
}
#[cfg(not(windows))]
fn set_pending_note(_v: Option<String>) {}

/// Windows 托盘「僵尸图标」清理。
/// 背景：被任务管理器强制结束进程时不会执行析构，Explorer 会留下指向已死窗口的托盘图标（需鼠标碰到
/// 隐藏图标区才消失）。这里用「可靠显示 + 死窗口回收」替代此前脆弱的固定 GUID 方案——GUID 方案会让
/// NIM_ADD 偶发返回 E_FAIL，导致整个托盘图标不显示。
/// 做法：每次启动把本进程托盘 owner 窗口句柄记到数据目录；下次启动若该句柄已失效（上个进程没正常退出），
/// 就按 (hwnd, uID) 把这些僵尸图标 NIM_DELETE 掉。正常退出时图标本就会被析构删除，回收只是无害兜底。
#[cfg(windows)]
fn tray_id_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_dir(app)?.join("qingji.tray.id"))
}

#[cfg(windows)]
fn reap_stale_tray(app: &AppHandle) {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::Shell::{Shell_NotifyIconW, NOTIFYICONDATAW, NIM_DELETE};
    use windows_sys::Win32::UI::WindowsAndMessaging::IsWindow;
    let Ok(path) = tray_id_file(app) else { return };
    let Ok(raw) = fs::read_to_string(&path) else { return };
    let Ok(hwnd) = raw.trim().parse::<isize>() else { return };
    if hwnd == 0 {
        return;
    }
    // 仅当 owner 窗口确实已死才回收，避免误删仍存活窗口（含 HWND 值被复用）的图标
    if unsafe { IsWindow(hwnd as HWND) } == 0 {
        for uid in 1..=8u32 {
            let mut d: NOTIFYICONDATAW = unsafe { std::mem::zeroed() };
            d.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
            d.hWnd = hwnd as HWND;
            d.uID = uid;
            unsafe {
                let _ = Shell_NotifyIconW(NIM_DELETE, &d as *const NOTIFYICONDATAW);
            }
        }
    }
}

#[cfg(windows)]
fn save_tray_identity(app: &AppHandle, hwnd: isize) {
    if let Ok(p) = tray_id_file(app) {
        let _ = fs::write(&p, hwnd.to_string());
    }
}
#[cfg(not(windows))]
fn reap_stale_tray(_app: &AppHandle) {}
#[cfg(not(windows))]
fn save_tray_identity(_app: &AppHandle, _hwnd: isize) {}

const TRAY_ID: &str = "qingji-tray";

fn main() {
    // 单例：已有实例在运行 → 唤起它并退出本次启动
    if !claim_single_instance() {
        activate_existing_main();
        return;
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            data_load, data_save, config_load, config_save, dock_layout, show_main, win_show, win_geo, quit_app,
            set_stick_on_top_cmd, data_dir, export_backup, export_json, open_folder, apply_mode, notify_balloon, append_log, drag_window,
            timer_start, timer_end, timer_save_pos,
            app_version, update_check, update_download, update_apply, open_url,
            cloud_config, cloud_config_save, cloud_test, cloud_sync, cloud_status,
            list_backups, restore_backup, win_visible, read_image_b64
        ])
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => { let _ = show_main(app.clone()); }
            "dock" => { apply_mode_inner(app, "dock"); }
            "stick" => { apply_mode_inner(app, "stick"); }
            /* 托盘退出：交给前端草稿确认（未保存时弹 保存/丢弃），确认后前端调用 quit */
            "quit" => {
                if let Some(w) = app.get_webview_window("main") { let _ = w.emit("quit-requested", ""); }
                else { app.exit(0); }
            }
            _ => {}
        })
        .on_tray_icon_event(|app, event| {
            if event.id().as_ref() == TRAY_ID {
                if let TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } = event
                {
                    toggle_main(app);
                }
            }
        })
        .setup(|app| {
            // 系统托盘：常驻、低占用。先回收上次强杀可能残留的僵尸图标，再用 Tauri 内建托盘（可靠显示）。
            reap_stale_tray(app.handle());
            let show_item = MenuItemBuilder::with_id("show", "显示主界面").build(app)?;
            let dock_item = MenuItemBuilder::with_id("dock", "显示悬浮窗").build(app)?;
            let stick_item = MenuItemBuilder::with_id("stick", "显示钉屏便签").build(app)?;
            let quit_item = MenuItemBuilder::with_id("quit", "退出 轻记").build(app)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let menu = MenuBuilder::new(app)
                .items(&[&show_item, &dock_item, &stick_item, &sep, &quit_item])
                .build()?;
            let tray_img = tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))
                .ok()
                .or_else(|| app.default_window_icon().cloned());
            let tray = TrayIconBuilder::with_id(TRAY_ID)
                .menu(&menu)
                .show_menu_on_left_click(false)
                .tooltip("轻记 · 桌面备忘录")
                .icon(match tray_img { Some(i) => i, None => app.default_window_icon().cloned().unwrap() })
                .build(app)?;
            // 记录本进程托盘 owner 窗口句柄，供下次启动回收（Tauri 托盘的底层窗口）
            #[cfg(windows)]
            if let Ok(hwnd) = tray.with_inner_tray_icon(|t| t.window_handle() as isize) {
                save_tray_identity(app.handle(), hwnd);
            }
            let _tray = tray;

            // 主窗口首次显示 + 启动桌面感知线程
            // 上次若处于悬浮窗/钉屏模式，则开机不弹主界面，直接由浮窗承接。
            // 浮窗现在不再于配置里静态声明（否则 4 个 WebView2 从启动起常驻），
            // 所以这里必须按上次的模式把它们重建出来，否则重启后浮窗会消失。
            let boot_mode = active_mode(app.handle());
            if boot_mode == "none" {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                }
            } else {
                apply_mode_inner(app.handle(), &boot_mode);
            }
            spawn_desktop_watch(app.handle());
            spawn_heartbeat(app.handle());
            spawn_reminders(app.handle());
            /* 打开软件时自动同步云存储（若已启用）：不阻塞启动 */
            cloud_cmd::sync_on_start(app.handle());
            /* 后台每 30 分钟自动上传有改动的数据；退出时仅在有未同步改动时才补同步 */
            cloud_cmd::spawn_cloud_autosync(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            // 无边框主窗口点关闭：隐藏到托盘，不退出进程，保持常驻低占用
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    /* 先取消最小化再隐藏，避免留下「可见但停在 -32000」的夹缝状态 */
                    let _ = window.unminimize();
                    let _ = window.hide();
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("轻记启动失败");
}
