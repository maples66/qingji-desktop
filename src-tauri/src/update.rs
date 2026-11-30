// 轻记 · 在线更新（GitHub Releases）
// 检测：api.github.com/repos/<repo>/releases/latest
// 下载：Release 资产（本机到 GitHub 约 40KB/s，故带进度事件）
// 安装：安装版 → 运行新安装程序就地覆盖；便携版 → 覆盖自身 exe 后重启
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use serde_json::json;
use tauri::{AppHandle, Emitter};

const REPO: &str = "maples66/qingji-desktop";
const PROGRESS_EVERY: u64 = 196_608; // 约 192KB 广播一次进度

/// 解析 "v1.2.3" / "1.2" / "1.2.3-beta" → (major, minor, patch)
fn parse_ver(s: &str) -> (u64, u64, u64) {
    let t = s.trim().trim_start_matches('v').trim_start_matches('V');
    let head = t.split(|c| c == '-' || c == '+').next().unwrap_or("");
    let mut it = head.split('.');
    let g = |it: &mut std::str::Split<'_, char>| -> u64 {
        it.next().unwrap_or("0").parse::<u64>().unwrap_or(0)
    };
    (g(&mut it), g(&mut it), g(&mut it))
}

fn newer(latest: &str, current: &str) -> bool {
    parse_ver(latest) > parse_ver(current)
}

/// 当前是否「便携版」运行：exe 不在 %LOCALAPPDATA%\Programs\轻记 下
fn portable_mode() -> bool {
    let exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(_) => return true,
    };
    let local = match std::env::var("LOCALAPPDATA") {
        Ok(v) => v,
        Err(_) => return true,
    };
    let installed_dir = PathBuf::from(local).join("Programs").join("轻记");
    match (exe.parent(), installed_dir.canonicalize()) {
        (Some(p), Ok(canon)) => !paths_eq(p, &canon),
        _ => true,
    }
}

#[cfg(windows)]
fn paths_eq(a: &std::path::Path, b: &std::path::Path) -> bool {
    a.canonicalize()
        .map(|x| x.to_string_lossy().to_lowercase().trim_end_matches('\\') == b.to_string_lossy().to_lowercase().trim_end_matches('\\'))
        .unwrap_or(false)
}
#[cfg(not(windows))]
fn paths_eq(a: &std::path::Path, b: &std::path::Path) -> bool {
    a == b
}

fn sanitize(name: &str) -> String {
    name.chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            _ => c,
        })
        .collect()
}

/// 从资产里挑一个适合当前安装形态的下载地址。
/// 资产命名不强制中文，故同时接受 install / setup / 安装 等写法。
fn pick_asset(assets: &[serde_json::Value], portable: bool) -> Option<(String, String, u64)> {
    let name_of = |v: &serde_json::Value| v.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let url_of = |v: &serde_json::Value| {
        v.get("browser_download_url")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string()
    };
    let size_of = |v: &serde_json::Value| v.get("size").and_then(|x| x.as_u64()).unwrap_or(0);

    let cands: Vec<(String, String, u64)> = assets
        .iter()
        .filter(|a| url_of(a).starts_with("https://"))
        .map(|a| (name_of(a), url_of(a), size_of(a)))
        .collect();
    if cands.is_empty() {
        return None;
    }
    let lower = |s: &str| s.to_lowercase();
    let is_exe = |n: &str| lower(n).ends_with(".exe");

    if portable {
        // 便携版：必须是「可直接运行的主程序」，绝不能选到安装程序
        if let Some(i) = cands.iter().position(|(n, _, _)| lower(n) == "qingji.exe") {
            return Some(cands[i].clone());
        }
        if let Some(i) = cands
            .iter()
            .position(|(n, _, _)| is_exe(n) && !(lower(n).contains("install") || lower(n).contains("setup") || n.contains("安装")))
        {
            return Some(cands[i].clone());
        }
        return None; // 没有便携版主程序，宁可提示手动下载
    }

    // 安装版：优先安装程序
    if let Some(i) = cands
        .iter()
        .position(|(n, _, _)| is_exe(n) && (lower(n).contains("install") || lower(n).contains("setup") || n.contains("安装")))
    {
        return Some(cands[i].clone());
    }
    // 退化：任意 .exe（排除 zip），再退化为任意资产
    if let Some(i) = cands.iter().position(|(n, _, _)| is_exe(n)) {
        return Some(cands[i].clone());
    }
    cands.into_iter().next()
}

/// 只允许打开本项目在 GitHub 上的页面，避免任意 URL 被执行
#[tauri::command]
pub fn open_url(url: String) -> Result<(), String> {
    if !url.starts_with("https://github.com/maples66/qingji-desktop") {
        return Err("仅允许打开本项目的 GitHub 页面".into());
    }
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        use std::os::windows::process::CommandExt;
        Command::new("cmd.exe")
            .args(["/C", "start", "", &url])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
pub fn update_check(app: AppHandle) -> Result<serde_json::Value, String> {
    let current = app.package_info().version.to_string();
    let url = format!("https://api.github.com/repos/{}/releases/latest", REPO);
    let body = ureq::get(&url)
        .timeout(Duration::from_secs(40))
        .set("User-Agent", "qingji-updater")
        .set("Accept", "application/vnd.github+json")
        .call()
        .map_err(|e| format!("无法连接 GitHub：{}", e))?
        .into_string()
        .map_err(|e| format!("读取响应失败：{}", e))?;

    let v: serde_json::Value = serde_json::from_str(&body).map_err(|e| format!("解析版本信息失败：{}", e))?;
    if let Some(msg) = v.get("message").and_then(|m| m.as_str()) {
        if msg.eq_ignore_ascii_case("Not Found") {
            return Err("该项目还没有发布任何版本".into());
        }
        return Err(format!("GitHub 返回：{}", msg));
    }

    let latest = v.get("tag_name").and_then(|x| x.as_str()).unwrap_or("").to_string();
    if latest.is_empty() {
        return Err("GitHub 上没有可用的版本标签".into());
    }
    let portable = portable_mode();
    let assets = v.get("assets").and_then(|x| x.as_array()).cloned().unwrap_or_default();
    let picked = pick_asset(&assets, portable);

    Ok(json!({
        "current": current,
        "latest": latest,
        "available": newer(&latest, &current),
        "title": v.get("name").and_then(|x| x.as_str()).unwrap_or(&latest),
        "notes": v.get("body").and_then(|x| x.as_str()).unwrap_or(""),
        "page": v.get("html_url").and_then(|x| x.as_str()).unwrap_or(""),
        "portable": portable,
        "assetName": picked.as_ref().map(|p| p.0.clone()).unwrap_or_default(),
        "assetUrl": picked.as_ref().map(|p| p.1.clone()).unwrap_or_default(),
        "assetSize": picked.as_ref().map(|p| p.2).unwrap_or(0),
        "assetCount": assets.len(),
    }))
}

#[tauri::command]
pub fn update_download(app: AppHandle, url: String, filename: String) -> Result<String, String> {
    if !(url.starts_with("https://")) {
        return Err("下载地址不合法".into());
    }
    let dir = std::env::temp_dir().join("qingji-update");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let dest = dir.join(sanitize(if filename.is_empty() { "qingji-update.bin" } else { &filename }));

    let resp = ureq::get(&url)
        .set("User-Agent", "qingji-updater")
        .call()
        .map_err(|e| format!("连接失败：{}", e))?;
    let total: u64 = resp
        .header("content-length")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0);

    let mut reader = resp.into_reader();
    let mut f = std::fs::File::create(&dest).map_err(|e| format!("无法写入临时文件：{}", e))?;
    let mut buf = vec![0u8; 65_536];
    let mut done: u64 = 0;
    let mut last_emit: u64 = 0;

    let _ = app.emit(
        "update-progress",
        json!({ "done": 0u64, "total": total, "phase": "start" }),
    );

    loop {
        let n = reader.read(&mut buf).map_err(|e| format!("下载中断：{}", e))?;
        if n == 0 {
            break;
        }
        f.write_all(&buf[..n]).map_err(|e| format!("写入失败：{}", e))?;
        done += n as u64;
        if done - last_emit >= PROGRESS_EVERY {
            last_emit = done;
            let _ = app.emit(
                "update-progress",
                json!({ "done": done, "total": total, "phase": "downloading" }),
            );
        }
    }
    f.flush().ok();
    drop(f);

    if total > 0 && done != total {
        let _ = std::fs::remove_file(&dest);
        return Err(format!("下载不完整（{} / {} 字节），请重试", done, total));
    }

    let _ = app.emit(
        "update-progress",
        json!({ "done": done, "total": if total > 0 { total } else { done }, "phase": "done" }),
    );
    Ok(dest.to_string_lossy().to_string())
}

/// 应用更新：延迟到本程序退出后再执行，避免文件占用
#[tauri::command]
pub fn update_apply(app: AppHandle, path: String, portable: bool) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if !p.exists() {
        return Err("下载文件不存在".into());
    }
    let own = std::env::current_exe().map_err(|e| e.to_string())?;

    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        use std::os::windows::process::CommandExt;
        let script = if portable {
            // 便携版：用新 exe 覆盖自身，再启动
            format!(
                "ping -n 4 127.0.0.1 >nul & copy /y \"{}\" \"{}\" & del /q \"{}\" & start \"\" \"{}\"",
                path,
                own.to_string_lossy(),
                path,
                own.to_string_lossy()
            )
        } else {
            // 安装版：运行新安装程序静默覆盖，完成后拉起新版本
            let dir = own.parent().map(|d| d.to_string_lossy().to_string()).unwrap_or_default();
            format!(
                "ping -n 4 127.0.0.1 >nul & \"{}\" /silent & start \"\" \"{}\"",
                path,
                dir + "\\QingJi.exe"
            )
        };
        Command::new("cmd.exe")
            .args(["/C", &script])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("无法启动更新程序：{}", e))?;
    }
    #[cfg(not(windows))]
    {
        return Err("当前平台不支持在线更新".into());
    }

    // 让上面的延迟脚本有机会接手
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(600));
        handle.exit(0);
    });
    Ok(())
}


#[cfg(test)]
mod tests {
    use super::*;

    fn asset(name: &str) -> serde_json::Value {
        json!({ "name": name, "browser_download_url": format!("https://github.com/x/y/download/v1/{}", name), "size": 100 })
    }

    #[test]
    fn version_compare_is_numeric_not_lexicographic() {
        assert!(newer("v1.0.1", "1.0.0"));
        assert!(newer("v1.10.0", "v1.9.0"));      // 字符串比较会在这里出错
        assert!(newer("v2.0.0", "1.99.99"));
        assert!(!newer("v1.0.0", "1.0.0"));
        assert!(!newer("0.9.0", "1.0.0"));
        assert_eq!(parse_ver("v1.2.3-beta"), (1, 2, 3));
    }

    #[test]
    fn installed_mode_picks_installer_regardless_of_order() {
        let real = vec![
            asset("QingJi-install._v1.0.0.exe"),
            asset("QingJi.exe"),
            asset("QingJi_v1.0.0_win64.zip"),
        ];
        assert_eq!(pick_asset(&real, false).unwrap().0, "QingJi-install._v1.0.0.exe");

        // 顺序颠倒也必须选中安装程序
        let swapped = vec![
            asset("QingJi.exe"),
            asset("QingJi_v1.0.0_win64.zip"),
            asset("QingJi-install._v1.0.0.exe"),
        ];
        assert_eq!(pick_asset(&swapped, false).unwrap().0, "QingJi-install._v1.0.0.exe");
    }

    #[test]
    fn portable_mode_picks_main_exe_never_installer() {
        let real = vec![
            asset("QingJi-install._v1.0.0.exe"),
            asset("QingJi.exe"),
            asset("QingJi_v1.0.0_win64.zip"),
        ];
        assert_eq!(pick_asset(&real, true).unwrap().0, "QingJi.exe");

        // 只有安装程序与 zip 时，宁可返回 None 也不要装错文件
        let no_portable = vec![asset("QingJi-setup.exe"), asset("a.zip")];
        assert!(pick_asset(&no_portable, true).is_none());
    }

    #[test]
    fn chinese_asset_name_still_works() {
        let cn = vec![asset("QingJi.exe"), asset("轻记安装程序_v1.0.1.exe")];
        assert_eq!(pick_asset(&cn, false).unwrap().0, "轻记安装程序_v1.0.1.exe");
    }

    #[test]
    fn empty_assets_returns_none() {
        assert!(pick_asset(&[], false).is_none());
        assert!(pick_asset(&[], true).is_none());
    }

    #[test]
    fn sanitize_strips_unsafe_chars() {
        assert_eq!(sanitize("a/b\\c:d.exe"), "a_b_c_d.exe");
    }
}
