# 轻记 QingJi

低占用 Windows 桌面备忘录。Tauri v2（Rust 后端 + 纯静态 HTML/CSS/JS 前端，无打包器）。
当前版本：**v1.0.0（正式版）**，标识 `com.qingji.desktop`。

## 目录结构（已整理，无重复目录）
```
qingji-desktop-src/
├─ src-tauri/          Rust 后端（main.rs、Cargo.toml、tauri.conf.json）
│  └─ icons/           应用/托盘图标（唯一来源，打包用）
├─ ui/                 前端源码（纯静态，编译时嵌入 exe）
│  └─ icons/           界面图标 SVG + logo.png（唯一来源）
├─ installer/          自包含安装程序源码（C#，csc 编译）
├─ release/            交付物（唯一）：便携版 exe、安装向导、zip、发布说明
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

安装程序（需 .NET Framework csc，无需联网）：

```powershell
$csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
& $csc /nologo /target:winexe /out:"release\轻记安装程序_v1.0.0.exe" 
  /win32icon:src-tauri\icons\icon.ico /r:System.Windows.Forms.dll /r:System.Drawing.dll 
  /resource:"src-tauri\target\release\qingji.exe,qingji.exe" 
  /resource:"src-tauri\icons\icon.ico,app.ico" installer\QingJiInstaller.cs
```

安装程序自检（不改动系统）：`轻记安装程序_v1.0.0.exe /dryrun`、`/selftest`、`/shot <png>`（真实截屏预览向导界面）。

官方 NSIS/MSI 打包：`npx tauri build`（需能访问 GitHub 下载 NSIS/WiX 工具集）。

## 数据位置
- 备忘数据：`%APPDATA%\com.qingji.desktop\qingji.json`
- 用户配置：`%APPDATA%\com.qingji.desktop\qingji.config.json`
- 单实例：命名互斥量 `Local\QingJi.SingleInstance`（重复启动只会唤起已有窗口）

## 校验方式（无 GUI 环境）
用 jsdom 写临时 harness 加载 `ui/*.html` 并模拟点击，可验证模式互斥、筛选、右键菜单、排序、备份流程等交互；
注意给 document 一个真实 URL（opaque origin 下 localStorage 会抛 SecurityError）、polyfill `matchMedia`、
`runScripts: "outside-only"`；`bridge.js` 在无 `window.__TAURI__` 时会自动降级到 localStorage。
