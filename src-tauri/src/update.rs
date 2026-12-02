// 轻记 · 在线更新（GitHub Releases）
// 检测：api.github.com/repos/<repo>/releases/latest
// 下载：Release 资产（本机到 GitHub 约 40KB/s，故带进度事件）
// 安装：安装版 → 运行新安装程序就地覆盖；便携版 → 退出后用新版覆盖自身再重启
//
// 重要（v1.1.x 的两个 bug 修复）：
//  1) 检测/下载是阻塞的网络 IO，必须放到后台线程（spawn_blocking），否则会卡死主线程
//     导致「主界面未响应」。
//  2) 更新落地不能把带引号的路径拼进 `cmd /c "<脚本>"`——Rust 会把内嵌引号转义成 \"，
//     而 cmd.exe 不认这种转义，会把路径解析成 UNC `\\` 报「找不到网络路径」。
//     改为：把脚本写成 .bat 文件，路径以独立参数（%~1..%~3）传入，绝不进入脚本正文。
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use serde_json::json;
use tauri::{AppHandle, Emitter};

const REPO: &str = "maples66/qingji-desktop";
/// 二进制 CDN 分发：仓库的 binaries 孤儿分支按版本打 tag（bin-vX.Y.Z），
/// 通过 jsDelivr CDN 拉取（国内可达且快）；失败自动回退 GitHub Release 直连。
const CDN_BASE: &str = "https://cdn.jsdelivr.net/gh/maples66/qingji-desktop";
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
pub(crate) fn portable_mode() -> bool {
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

/// 便携版主程序的规范命名：QingJi.exe 或 QingJi_vX.Y.Z.exe（不含 install/setup/安装）。
pub fn is_portable_canonical(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    if !(n.ends_with(".exe") || n.ends_with(".exe.bin")) {
        return false;
    }
    let base = n.trim_end_matches(".bin");
    let core = base.strip_suffix(".exe").unwrap_or(base);
    (core == "qingji" || is_qingji_versioned(core)) && !core.contains("install") && !core.contains("setup") && !name.contains("安装")
}

/// 判断 "qingji_v1.2.3" 这种「前缀 + _v + 纯数字点分」的形式
fn is_qingji_versioned(core: &str) -> bool {
    match core.strip_prefix("qingji_v") {
        Some(v) => !v.is_empty() && v.chars().all(|c| c.is_ascii_digit() || c == '.'),
        None => false,
    }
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
        /* 先认规范命名：QingJi.exe 与带版本号的 QingJi_vX.Y.Z.exe */
        if let Some(i) = cands
            .iter()
            .position(|(n, _, _)| is_exe(n) && is_portable_canonical(n))
        {
            return Some(cands[i].clone());
        }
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
pub async fn update_check(app: AppHandle) -> Result<serde_json::Value, String> {
    // 网络请求放到后台线程，避免阻塞主线程导致界面卡顿
    tauri::async_runtime::spawn_blocking(move || do_check(app))
        .await
        .map_err(|e| format!("检测任务异常：{}", e))?
}

fn do_check(app: AppHandle) -> Result<serde_json::Value, String> {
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
        /* 下载候选（按优先级）：jsDelivr CDN → GitHub Release 直连 */
        "urls": picked.as_ref().map(|p| download_candidates(&latest, &p.0, &p.1)).unwrap_or_default(),
        "channels": picked.as_ref().map(|p| channels_label(&download_candidates(&latest, &p.0, &p.1))).unwrap_or_else(|| "GitHub 直连".to_string()),
        "sumsUrl": cdn_sums_url(&latest),
    }))
}

/// binaries 分支上对应版本 tag 的 ref 名：v1.2.0 → bin-v1.2.0
fn bin_ref(tag: &str) -> String {
    format!("bin-{}", tag)
}
/// jsDelivr CDN 上某文件的地址（tag 不可变，CDN 可长期缓存）。
/// 注意：jsDelivr 会按扩展名封杀 .exe（403），所以 binaries 分支里一律以 `<原名>.bin` 存放，
/// 下载后按原名落盘并做 SHA-256 校验。
pub fn cdn_url(tag: &str, name: &str) -> String {
    format!("{}@{}/{}.bin", CDN_BASE, bin_ref(tag), name)
}
pub fn cdn_sums_url(tag: &str) -> String {
    format!("{}@{}/SHA256SUMS.txt", CDN_BASE, bin_ref(tag))
}
/// 下载候选列表：CDN 在前、GitHub 直连在后
pub fn download_candidates(tag: &str, name: &str, github_url: &str) -> Vec<String> {
    let mut v = Vec::new();
    if !name.is_empty() {
        v.push(cdn_url(tag, name));
    }
    if !github_url.is_empty() {
        v.push(github_url.to_string());
    }
    v
}
/// 解析 sha256sum 格式："<hash>  <filename>"（两个空格分隔，也兼容一个空格）
pub fn parse_sums(text: &str, name: &str) -> Option<String> {
    text.lines().find_map(|l| {
        let l = l.trim();
        if l.is_empty() {
            return None;
        }
        let (h, f) = l.split_once("  ").or_else(|| l.split_once(' '))?;
        let f = f.trim().trim_start_matches('*');
        if f == name {
            Some(h.trim().to_lowercase())
        } else {
            None
        }
    })
}
/// 计算文件 SHA-256（流式，不整块载入内存）
pub fn sha256_of(path: &std::path::Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let mut f = std::fs::File::open(path).map_err(|e| format!("打开文件失败：{}", e))?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 65_536];
    loop {
        let n = std::io::Read::read(&mut f, &mut buf).map_err(|e| format!("读取失败：{}", e))?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|b| format!("{:02x}", b)).collect::<String>())
}

#[tauri::command]
pub async fn update_download(
    app: AppHandle,
    url: String,
    filename: String,
    urls: Option<Vec<String>>,
    sums_url: Option<String>,
) -> Result<String, String> {
    // 阻塞式下载放到后台线程，主线程保持响应（下载期间界面不再卡死）
    tauri::async_runtime::spawn_blocking(move || do_download(app, url, filename, urls, sums_url))
        .await
        .map_err(|e| format!("下载任务异常：{}", e))?
}

/// 依次尝试候选地址；下载成功后按 SHA256SUMS 校验，校验不过换下一个源。
/// 返回 JSON：{ path, sha256, verified, source, note }
fn do_download(
    app: AppHandle,
    url: String,
    filename: String,
    urls: Option<Vec<String>>,
    sums_url: Option<String>,
) -> Result<String, String> {
    let mut cands: Vec<String> = urls.unwrap_or_default();
    if cands.is_empty() && !url.is_empty() {
        cands.push(url);
    }
    cands.retain(|u| u.starts_with("https://"));
    if cands.is_empty() {
        return Err("下载地址不合法".into());
    }
    let name = sanitize(if filename.is_empty() { "qingji-update.bin" } else { &filename });
    let dir = std::env::temp_dir().join("qingji-update");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let dest = dir.join(&name);

    /* 期望哈希：从 CDN 的 SHA256SUMS.txt 获取（拿不到则跳过校验并明确标注） */
    let expected = sums_url
        .as_deref()
        .and_then(|su| fetch_text(su).ok())
        .and_then(|t| parse_sums(&t, &name));

    let mut last_err = String::new();
    for (i, cu) in cands.iter().enumerate() {
        let _ = app.emit(
            "update-progress",
            json!({ "done": 0u64, "total": 0u64, "phase": "start", "source": source_label(cu, i == 0) }),
        );
        /* 每个源最多两次机会：第二次带 Range 断点续传，避免偶发中断就得整包重来 */
        let mut got_size: u64 = 0;
        for attempt in 0..2u8 {
            match stream_to(&app, cu, &dest, attempt > 0) {
                Ok(total) => {
                    got_size = total;
                    break;
                }
                Err(e) => {
                    last_err = format!("{}：{}", source_label(cu, i == 0), e);
                    if attempt == 0 {
                        let _ = app.emit(
                            "update-progress",
                            json!({ "done": 0u64, "total": 0u64, "phase": "retry", "source": source_label(cu, i == 0) }),
                        );
                        std::thread::sleep(std::time::Duration::from_millis(800));
                        continue;
                    }
                }
            }
        }
        if got_size > 0 {
            let total = got_size;
            let got = sha256_of(&dest).unwrap_or_default();
            if let Some(exp) = &expected {
                if !got.is_empty() && got != *exp {
                    let _ = std::fs::remove_file(&dest);
                    last_err = format!("{} 校验失败（SHA-256 不匹配），换源重试", source_label(cu, i == 0));
                    continue;
                }
            }
            let verified = expected.as_deref() == Some(got.as_str());
            let _ = app.emit(
                "update-progress",
                json!({ "done": total, "total": total, "phase": "done" }),
            );
            return Ok(json!({
                "path": dest.to_string_lossy(),
                "sha256": got,
                "verified": verified,
                "source": source_label(cu, i == 0),
                "note": if expected.is_none() { "未能获取校验文件，已跳过哈希校验" } else { "" },
            })
            .to_string());
        }
    }
    Err(format!("所有下载源均失败（{}）", last_err))
}

fn source_label(u: &str, _first: bool) -> String {
    if u.contains("jsdelivr") {
        "jsDelivr CDN".to_string()
    } else if u.contains("github.com") {
        "GitHub 直连".to_string()
    } else {
        "镜像".to_string()
    }
}

/// 下载通道的人类可读概览（给界面显示）
pub fn channels_label(urls: &[String]) -> String {
    if urls.is_empty() {
        return "GitHub 直连".to_string();
    }
    let mut seen: Vec<String> = Vec::new();
    for u in urls {
        let lab = source_label(u, false);
        if !seen.iter().any(|s| s == &lab) {
            seen.push(lab);
        }
    }
    if seen.len() == 1 {
        seen.join("")
    } else {
        seen.join(" → ")
    }
}

fn fetch_text(u: &str) -> Result<String, String> {
    ureq::get(u)
        .timeout(Duration::from_secs(30))
        .set("User-Agent", "qingji-updater")
        .call()
        .map_err(|e| format!("{}", e))?
        .into_string()
        .map_err(|e| format!("{}", e))
}

/// 流式下载到一个文件；resume=true 时若已有部分文件，用 Range 续传。
/// 返回文件最终字节数
fn stream_to(app: &AppHandle, u: &str, dest: &std::path::Path, resume: bool) -> Result<u64, String> {
    let have: u64 = if resume {
        std::fs::metadata(dest).map(|m| m.len()).unwrap_or(0)
    } else {
        0
    };
    let mut req = ureq::get(u).timeout(Duration::from_secs(300)).set("User-Agent", "qingji-updater");
    if have > 0 {
        req = req.set("Range", &format!("bytes={}-", have));
    }
    let resp = req.call().map_err(|e| format!("连接失败：{}", e))?;
    /* 206 = 服务器支持续传；200 = 不支持（或文件已完整），从头下载 */
    let partial = resp.status() == 206 && have > 0;
    let remain: u64 = resp
        .header("content-length")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0);
    let total = if partial { have + remain } else { remain };
    let mut reader = resp.into_reader();
    let mut f = if partial {
        std::fs::OpenOptions::new()
            .append(true)
            .open(dest)
            .map_err(|e| format!("无法续写临时文件：{}", e))?
    } else {
        std::fs::File::create(dest).map_err(|e| format!("无法写入临时文件：{}", e))?
    };
    let mut buf = vec![0u8; 65_536];
    let mut done: u64 = if partial { have } else { 0 };
    let mut last_emit: u64 = done;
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
        if !partial {
            let _ = std::fs::remove_file(dest);
        }
        return Err(format!("下载不完整（{} / {} 字节）", done, total));
    }
    Ok(done)
}

/// 把更新落地脚本写成 .bat 文件（脚本正文只含 %~1..%~3，不含任何实际路径），
/// 真实路径通过命令行参数传入，彻底避开 cmd 的引号转义问题。
#[cfg(windows)]
fn write_apply_bat(portable: bool) -> std::io::Result<PathBuf> {
    let dir = std::env::temp_dir().join("qingji-update");
    std::fs::create_dir_all(&dir)?;
    let bat = dir.join("apply_update.bat");
    // 统一用 CRLF，cmd 批处理更稳妥
    let body: &str = if portable {
        "@echo off\r\n\
         ping -n 6 127.0.0.1 >nul\r\n\
         move /y \"%~2\" \"%~1\" >nul 2>&1\r\n\
         if not exist \"%~1\" exit /b 1\r\n\
         del /q \"%~3\" >nul 2>&1\r\n\
         start \"\" \"%~1\"\r\n"
    } else {
        "@echo off\r\n\
         ping -n 6 127.0.0.1 >nul\r\n\
         call \"%~1\" /silent\r\n\
         start \"\" \"%~2\"\r\n"
    };
    std::fs::write(&bat, body)?;
    Ok(bat)
}

/// 应用更新：先退出本程序，再由独立 .bat 完成替换/安装并拉起新版本。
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
        let bat = write_apply_bat(portable).map_err(|e| e.to_string())?;

        // 关键：脚本正文里没有路径；own/staged/path/newexe 全部作为独立参数传给 cmd，
        // 由 Rust 逐个安全加引号，不会再出现把 \" 误当路径导致的 UNC「找不到网络路径」。
        let mut cmd = Command::new("cmd.exe");
        cmd.args(["/d", "/c", bat.to_string_lossy().as_ref()]);
        if portable {
            // 便携版：等本进程退出后，用新 exe（path）move 覆盖自身（own），再启动。
            // 用 move 而非 copy，规避「覆盖正在运行的 exe」被锁；own 路径不变。
            // bat 参数：%~1=own(目标) %~2=path(新文件) %~3=path(用完删除)
            cmd.args([own.to_string_lossy().as_ref(), path.as_str(), path.as_str()]);
        } else {
            // 安装版：等本进程退出后运行安装程序静默覆盖，再启动安装目录里的新 exe。
            // bat 参数：%~1=安装程序 %~2=安装目录下的 QingJi.exe（即 own）
            cmd.args([path.as_str(), own.to_string_lossy().as_ref()]);
        }
        cmd.creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("无法启动更新程序：{}", e))?;
    }
    #[cfg(not(windows))]
    {
        return Err("当前平台不支持在线更新".into());
    }

    // 让上面的 .bat 有机会接手：稍后退出本程序，释放文件占用
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(400));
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
    fn 空资产返回None() {
        assert!(pick_asset(&[], false).is_none());
    }

    #[test]
    fn 带版本号的便携版命名被识别() {
        assert!(is_portable_canonical("QingJi.exe"));
        assert!(is_portable_canonical("QingJi_v1.2.3.exe"));
        assert!(is_portable_canonical("QingJi_v1.2.3.exe.bin"));
        assert!(!is_portable_canonical("QingJi-install_v1.2.3.exe"));
        assert!(!is_portable_canonical("QingJi_v1.2.3_win64.zip"));
        assert!(!is_portable_canonical("轻记安装程序_v1.2.3.exe"));
        let list = vec![
            asset("QingJi_v1.2.3.exe"),
            asset("QingJi-install_v1.2.3.exe"),
            asset("QingJi_v1.2.3_win64.zip"),
        ];
        assert_eq!(pick_asset(&list, true).unwrap().0, "QingJi_v1.2.3.exe");
        assert_eq!(pick_asset(&list, false).unwrap().0, "QingJi-install_v1.2.3.exe");
    }

    #[test]
    fn cdn_地址按版本tag构造() {
        /* jsDelivr 封 .exe，所以统一加 .bin 后缀 */
        assert_eq!(
            cdn_url("v1.2.1", "QingJi-install_v1.2.1.exe"),
            "https://cdn.jsdelivr.net/gh/maples66/qingji-desktop@bin-v1.2.1/QingJi-install_v1.2.1.exe.bin"
        );
        assert_eq!(
            cdn_sums_url("v1.2.1"),
            "https://cdn.jsdelivr.net/gh/maples66/qingji-desktop@bin-v1.2.1/SHA256SUMS.txt"
        );
    }

    #[test]
    fn 下载候选_CDN优先GitHub回退() {
        let c = download_candidates(
            "v1.2.1",
            "QingJi.exe",
            "https://github.com/maples66/qingji-desktop/releases/download/v1.2.1/QingJi.exe",
        );
        assert_eq!(c.len(), 2);
        assert!(c[0].contains("jsdelivr"));
        assert!(c[1].contains("github.com"));
        /* 资产名为空时只剩 GitHub 直连 */
        let only = download_candidates("v1.2.1", "", "https://github.com/x/y");
        assert_eq!(only, vec!["https://github.com/x/y".to_string()]);
    }

    #[test]
    fn 通道概览去重保序() {
        let both = download_candidates("v1.2.1", "QingJi.exe", "https://github.com/a/b");
        assert_eq!(channels_label(&both), "jsDelivr CDN → GitHub 直连");
        assert_eq!(channels_label(&[]), "GitHub 直连");
        let only_gh = vec!["https://github.com/a/b".to_string()];
        assert_eq!(channels_label(&only_gh), "GitHub 直连");
    }

    #[test]
    fn 校验文件解析() {        let sums = "abc123  QingJi.exe\r\ndef456  QingJi-install_v1.2.1.exe\r\n# 注释\r\n\r\n";
        assert_eq!(parse_sums(sums, "QingJi.exe").as_deref(), Some("abc123"));
        assert_eq!(parse_sums(sums, "QingJi-install_v1.2.1.exe").as_deref(), Some("def456"));
        assert_eq!(parse_sums(sums, "missing.exe"), None);
        /* 单空格与 * 前缀（sha256sum -b 格式）也兼容 */
        assert_eq!(parse_sums("aaa QingJi.exe", "QingJi.exe").as_deref(), Some("aaa"));
        assert_eq!(parse_sums("aaa *QingJi.exe", "QingJi.exe").as_deref(), Some("aaa"));
    }

    #[test]
    fn sanitize_strips_unsafe_chars() {
        assert_eq!(sanitize("a/b\\c:d.exe"), "a_b_c_d.exe");
    }
}
