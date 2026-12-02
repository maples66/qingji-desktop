# 轻记 QingJi

低占用 Windows 桌面备忘录。Tauri v2（Rust 后端 + 纯静态 HTML/CSS/JS 前端，无打包器）。
当前版本：**v1.4.0**，标识 `com.qingji.desktop`。

## 目录结构（已整理，无重复目录）
```
qingji-desktop-src/
├─ src-tauri/          Rust 后端（main.rs、update.rs、Cargo.toml、tauri.conf.json）
│  └─ icons/           应用/托盘图标（唯一来源，打包用）
├─ ui/                 前端源码（纯静态，编译时嵌入 exe）
│  └─ icons/           界面图标 SVG + logo.png（唯一来源）
├─ installer/          自包含安装程序源码（C#，csc 编译）
├─ scripts/            发布流水线（release.ps1 + utf8ver.ps1）
├─ release/            交付物（唯一）：QingJi.exe、安装向导、zip、release-notes.txt
├─ docs/               文档：使用说明、设计文档、图标清单、设计参考/
├─ package.json        tauri CLI 依赖
└─ node_modules/       依赖（npx tauri build 用）
```

## 日常开发 / 打包
前端是纯静态文件，由 Rust 在编译时嵌入。**只改了 `ui/` 里的文件时，`cargo build` 可能判定无需重编而漏掉新界面**，
因此先 touch 一下 Rust 源文件强制重编：

```powershell
cd src-tauri/..
(Get-Item src-tauri\src\main.rs).LastWriteTime = Get-Date
$env:Path = "C:\Users\Administrator\.cargo\bin;" + $env:Path
cargo build --release --manifest-path src-tauri/Cargo.toml
Copy-Item src-tauri\target\release\qingji.exe release\QingJi.exe -Force
```

安装程序（需 .NET Framework csc，无需联网）—— 日常不用手敲，见下方「发布新版本」：

```powershell
$csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
& $csc /nologo /target:winexe /out:"release\QingJi-install_v1.1.0.exe" `
  /win32icon:src-tauri\icons\icon.ico /r:System.Windows.Forms.dll /r:System.Drawing.dll `
  /resource:"src-tauri\target\release\qingji.exe,qingji.exe" `
  /resource:"src-tauri\icons\icon.ico,app.ico" installer\QingJiInstaller.cs
```

安装程序自检（不改动系统）：`QingJi-install_vX.exe /dryrun`、`/selftest`、`/shot <png>`（真实截屏预览向导界面）。

官方 NSIS/MSI 打包：`npx tauri build`（需能访问 GitHub 下载 NSIS/WiX 工具集；本机该 CDN 不稳定，故改用上面的自研安装程序）。

## 发布新版本（一条命令）
```powershell
powershell -ExecutionPolicy Bypass -File scripts\release.ps1 -Version 1.2.0 -Summary "what changed"
# 只想本地验证、不推 GitHub：加 -NoPush
```
脚本会依次：改三处版本号 → `cargo build --release`（自动 touch main.rs 确保新界面被嵌入）→ 复制便携版 →
csc 编译安装向导 → `/selftest` + `/dryrun` 自检 → 打 zip → `git commit` + `git tag vX.Y.Z` → `git push`（分支与标签）。

**推送标签不等于发布 Release**，还需在网页完成（约 30 秒）：
1. 打开 `https://github.com/maples66/qingji-desktop/releases/new?tag=vX.Y.Z`
2. 把 `release/` 里的 `QingJi.exe`、`QingJi-install_vX.Y.Z.exe`（可选 zip）拖进 Attach binaries
3. Publish release —— 旧版本用户随即能在软件内检测到更新

> 发布产物一律用 ASCII 文件名（`QingJi.exe` / `QingJi-install_*.exe`）：内置更新器按名称挑选安装包，
> 且可避开 PowerShell 5.1 与 zip 的中文编码问题。

## 内置在线更新（v1.1.0 起；v1.2.1 起走 CDN）
- 入口：设置 → 关于 → 检查更新；有新版本可「下载更新」，完成后自动重启新版本。
- 后端 `src-tauri/src/update.rs`：`app_version` / `update_check` / `update_download` / `update_apply` / `open_url`。
  版本信息走 `api.github.com/repos/maples66/qingji-desktop/releases/latest`；下载写入 `%TEMP%\qingji-update\`，进度通过 `update-progress` 事件（`{done,total,phase,source}`）回传。
- **下载通道（按优先级自动换源）**：
  1. `jsDelivr CDN`：`https://cdn.jsdelivr.net/gh/maples66/qingji-desktop@bin-vX.Y.Z/<资产名>.bin`
  2. `GitHub Release 直连`（国内经常被重置，作为兜底）
  实测（本机）：GitHub 资产直连常失败/约 42 KB/s；CDN 冷缓存约 110 KB/s、命中缓存约 423 KB/s。
- **为什么 CDN 上是 `<资产名>.bin`**：jsDelivr 会按扩展名封杀 `.exe`（直接放 `QingJi.exe` 返回 403），`.bin`/`.zip` 可正常分发。更新器下载后按原名落盘。
- **完整性校验**：`binaries` 分支带 `SHA256SUMS.txt`（`<hash>  <原名>` 格式），下载后算 SHA-256 比对；不匹配自动换下一个源；拿不到清单则标注「未做哈希校验」。
- 每个源最多两次尝试，第二次带 `Range` 断点续传；全部失败才报错。
- `scripts/publish-binaries.ps1 -Version X.Y.Z [-NoPush]`：用 git 管道命令（hash-object + update-index --cacheinfo + commit-tree + update-ref）把 `release\` 产物以 `<名>.bin` 提交到 **binaries 孤儿分支**（只保留最新版，不累积体积），并打不可变 tag `bin-vX.Y.Z` 供 CDN 长期缓存。`release.ps1` 已自动调用它。
- 安装形态自动判定（看 exe 是否位于 `%LOCALAPPDATA%\Programs\轻记`）：安装版静默运行新安装程序就地覆盖；便携版用新版 `QingJi.exe` 覆盖自身后重启。两者都不动数据目录。
- `open_url` 只允许打开本项目 GitHub 域内地址；下载文件名会被 `sanitize()` 过滤路径分隔符。
- 生效边界：**只有装了带 CDN 逻辑的版本（v1.2.1 及以后）才走新通道**；更早的客户端代码无法远程改变，需手动升级一次。

## 常见坑
- **只改 `ui/` 时务必 touch `src-tauri/src/main.rs`**，否则 `cargo build` 判定无需重编，新界面不会进 exe。
  （曾据此验证过：往 `ui/panel.css` 加标记重编，exe 体积与哈希会变，确认嵌入有效。）
- **不要用 PowerShell 5.1 的 `Get-Content` / `Set-Content` 读写含中文的源文件**：5.1 按 ANSI(GBK) 解码
  UTF-8，回写即成乱码，会直接搞坏 `Cargo.toml`（报 `error: invalid basic string`）。
  统一走 `scripts/utf8ver.ps1` 的 `Read-Utf8` / `Write-Utf8` / `Set-FirstVersion`。
- **`Start-Process -ArgumentList` 会把带空格的值拆成多个参数**：给脚本传 `-Summary` 时用无空格字符串，
  或自行加内嵌引号。
- 控制台输出中文乱码是代码页问题，不代表文件损坏；需要精确匹配 CJK 文本时用 Node 读写。
- 删除一律走回收站（可恢复），不要硬删。

## 数据位置
- 安装版：`%APPDATA%\com.qingji.desktop\qingji.json` 与 `qingji.config.json`（升级/覆盖安装保留）。
- 便携版（绿色版，v1.4.0 起）：数据随程序走，位于 exe 同级的 `data\` 目录（首次运行自动创建，
  有则读取）；删掉整个解压目录即彻底卸载并清空数据。判定依据 exe 是否在 `%LOCALAPPDATA%\Programs\轻记`。
- 单实例：命名互斥量 `Local\QingJi.SingleInstance`（重复启动只会唤起已有窗口）

## 校验方式（无 GUI 环境）
用 jsdom 写临时 harness 加载 `ui/*.html` 并模拟点击，可验证模式互斥、筛选、右键菜单、排序、备份流程等交互；
注意给 document 一个真实 URL（opaque origin 下 localStorage 会抛 SecurityError）、polyfill `matchMedia`、
`runScripts: "outside-only"`；`bridge.js` 在无 `window.__TAURI__` 时会自动降级到 localStorage。


## 内存占用（v1.3.2 起）

悬浮窗 / 钉屏 / 计时窗改为**按需创建、用完即毁**：启动时不再预建这三个 WebView2 窗口，
模式切走或关闭时真正销毁窗口、回收其渲染进程。

> 隐藏的 WebView2 窗口**不会**释放内存——它仍占一个独立渲染进程（约 30~50 MB 私有内存）。
> 这是此前「只开主界面也吃掉上百 MB」的根因。

实测（同一机器 A/B）：

| 场景 | 改前（私有内存） | 改后 |
|---|---|---|
| 关闭到托盘空闲 | 249 MB | **145 MB** |
| 悬浮窗模式 | 263 MB | **166 MB** |
| 钉屏模式 | ~250 MB | **182 MB** |

工作集同步下降（623 MB → 410 MB）。Tauri 单窗口应用的私有内存下限约 90~120 MB
（Chromium 内核 + 一个渲染进程 + GPU 合成），这是 WebView2 技术栈的固有成本。
