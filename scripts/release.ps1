<#
.SYNOPSIS
  QingJi release pipeline: bump version -> build exe + installer -> package -> git commit + tag -> push.

.USAGE
  powershell -ExecutionPolicy Bypass -File scripts\release.ps1 -Version 1.1.0
  powershell -ExecutionPolicy Bypass -File scripts\release.ps1 -Version 1.1.0 -NoPush     # local only

.NOTES
  - Release asset names are ASCII on purpose (QingJi.exe / QingJi-install_vX.zip) so PowerShell 5.1
    encoding and the GitHub updater never trip over CJK paths.
  - Pushing a TAG does NOT publish a Release. After this script finishes you still need to click
    "Publish release" on GitHub and drag the files from release\ into it. The in-app updater only
    sees PUBLISHED releases (api /releases/latest).
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Version,
  [switch]$NoPush,
  [string]$Summary = ""
)

$ErrorActionPreference = "Stop"
# PS 5.1 下 $PSScriptRoot 在部分调用方式中为空；用显式 if 语句推导（不用 `变量 = if(...)` 形式）
if ($PSScriptRoot) { $scriptsDir = $PSScriptRoot } else { $scriptsDir = (Get-Location).Path + "\scripts" }
if ($PSScriptRoot) { $root = Split-Path -Parent $PSScriptRoot } else { $root = Split-Path -Parent $scriptsDir }
Set-Location $root

if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "Version must be like 1.1.0" }
Write-Host "== QingJi release $Version ==" -ForegroundColor Cyan

# ---------- 1. bump version in the three manifests ----------
# These files contain Chinese text: must be read/written as UTF-8 (see scripts/utf8ver.ps1 for why).
. ($scriptsDir + "\utf8ver.ps1")

$conf = Join-Path $root "src-tauri\tauri.conf.json"
$cargo = Join-Path $root "src-tauri\Cargo.toml"
$pkg = Join-Path $root "package.json"

# "version": "x.y.z"  (the top-level field is the first one in both JSON files)
Set-FirstVersion $conf '("version"\s*:\s*"[^"]*")' $Version
Set-FirstVersion $pkg   '("version"\s*:\s*"[^"]*")' $Version
# Cargo.toml: only the first line-start `version = "x.y.z"` (the [package] one), never a dependency's.
# Installer wizard shows its own version string; keep it in sync.
$installerCs = Join-Path $root "installer\QingJiInstaller.cs"
if (Test-Path $installerCs) {
  $txt = [System.IO.File]::ReadAllText($installerCs, [System.Text.UTF8Encoding]::new($false))
  $txt2 = $txt -replace 'Version = "\d+\.\d+\.\d+"', ('Version = "' + $Version + '"')
  if ($txt2 -ne $txt) {
    [System.IO.File]::WriteAllText($installerCs, $txt2, [System.Text.UTF8Encoding]::new($false))
    Write-Host "  bumped: installer/QingJiInstaller.cs"
  }
}
Set-FirstVersion $cargo '(?m)^version = "[^"]*"' $Version

Write-Host "  bumped: tauri.conf.json / package.json / Cargo.toml -> $Version"

# ---------- 2. build the app (touch main.rs so ui/ assets get re-embedded) ----------
$cargoBin = Join-Path $env:USERPROFILE ".cargo\bin"
if (Test-Path $cargoBin) { $env:Path = "$cargoBin;$env:Path" }
$env:CARGO_TERM_COLOR = "never"

(Get-Item (Join-Path $root "src-tauri\src\main.rs")).LastWriteTime = Get-Date
Write-Host "  cargo build --release ..."
& cargo build --release --manifest-path "src-tauri\Cargo.toml"
if ($LASTEXITCODE -ne 0) { throw "cargo build failed" }

$appExe = Join-Path $root "src-tauri\target\release\qingji.exe"
$relDir = Join-Path $root "release"
New-Item -ItemType Directory -Force -Path $relDir | Out-Null

# 便携版文件名带版本号（更新器同时识别 QingJi.exe 与 QingJi_vX.Y.Z.exe）
$portableName = "QingJi_v${Version}.exe"
$portableOut = Join-Path $relDir $portableName
Copy-Item $appExe $portableOut -Force
Write-Host ("  portable exe: " + $portableName + "  " + [math]::Round((Get-Item $portableOut).Length / 1MB, 2) + " MB")

# ---------- 3. build the installer with csc (no network needed) ----------
$csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) { throw "csc.exe not found: $csc" }

$installerName = "QingJi-install_v$Version.exe"
$installerOut = Join-Path $relDir $installerName
$iconIco = Join-Path $root "src-tauri\icons\icon.ico"
$iconPng = Join-Path $root "src-tauri\icons\icon.png"

Push-Location $root
& $csc /nologo /target:winexe "/out:$installerName" "/win32icon:$iconIco" `
  /r:System.Windows.Forms.dll /r:System.Drawing.dll `
  "/resource:$appExe,qingji.exe" "/resource:$iconIco,app.ico" "installer\QingJiInstaller.cs"
$code = $LASTEXITCODE
Pop-Location
if ($code -ne 0 -or -not (Test-Path $installerName)) { throw "installer build failed (csc exit=$code)" }
Move-Item (Join-Path $root $installerName) $installerOut -Force
Write-Host ("  installer: " + [math]::Round((Get-Item $installerOut).Length / 1MB, 2) + " MB")

# installer self-checks (no system changes)
foreach ($flag in @("/selftest", "/dryrun")) {
  $p = Start-Process -FilePath $installerOut -ArgumentList $flag -PassThru -Wait
  if ($p.ExitCode -ne 0) { throw "installer $flag failed (exit=$($p.ExitCode))" }
}
Write-Host "  installer selftest + dryrun OK"

# ---------- 4. zip the deliverables ----------
$zipName = "QingJi_v${Version}_win64.zip"
$zip = Join-Path $relDir $zipName
# Prune ONLY previous release archives (never the exe/installer just built above).
Get-ChildItem $relDir -Filter "QingJi_v*_win64.zip" | Remove-Item -Force
Get-ChildItem $relDir -Filter "QingJi-install_v*.exe" | Where-Object { $_.FullName -ne $installerOut } | Remove-Item -Force
Get-ChildItem $relDir -Filter "QingJi_v*.exe" | Where-Object { $_.FullName -ne $portableOut } | Remove-Item -Force
Get-ChildItem $relDir -Filter "QingJi.exe" | Remove-Item -Force

$notes = Join-Path $relDir "release-notes.txt"
$zipItems = @($portableOut), $installerOut
if (Test-Path $notes) { $zipItems += $notes }
Compress-Archive -Path $zipItems -DestinationPath $zip -CompressionLevel Optimal
if (-not (Test-Path $zip)) { throw "zip creation failed" }
Write-Host ("  zip: " + [math]::Round((Get-Item $zip).Length / 1MB, 2) + " MB")

# ---------- 3.5 publish binaries to the CDN branch (jsDelivr) ----------
# 在线更新优先走 CDN：binaries 分支 + tag bin-vX.Y.Z（.exe 以 <名>.bin 存放，含 SHA256SUMS.txt）
if (-not $scriptsDir) { $scriptsDir = $root + "\scripts" }   # PS 5.1 下 $PSScriptRoot 可能为空
$pubBin = $scriptsDir + "\publish-binaries.ps1"
if (Test-Path $pubBin) {
  if ($NoPush) { & $pubBin -Version $Version -NoPush } else { & $pubBin -Version $Version }
  if ($LASTEXITCODE -ne 0) { throw "publish-binaries failed" }
} else {
  Write-Warning "scripts\publish-binaries.ps1 missing - updater will fall back to GitHub direct only"
}

# ---------- 5. commit + tag + push ----------
$branch = (git rev-parse --abbrev-ref HEAD).Trim()
$msg = if ($Summary) { "release: v$Version - $Summary" } else { "release: v$Version" }
git add -A
if (git status --porcelain) {
  git commit -m $msg | Out-Null
  Write-Host "  committed: $msg"
} else {
  Write-Host "  nothing to commit (tree already clean)" -ForegroundColor Yellow
}
if (git tag -l "v$Version") { throw "tag v$Version already exists locally" }
git tag -a "v$Version" -m "QingJi v$Version"
Write-Host "  tagged v$Version"

if ($NoPush) {
  Write-Host "  -NoPush: skipped git push" -ForegroundColor Yellow
} else {
  git push origin $branch
  if ($LASTEXITCODE -ne 0) { throw "git push branch failed" }
  git push origin "v$Version"
  if ($LASTEXITCODE -ne 0) { throw "git push tag failed" }
  Write-Host "  pushed $branch + tag v$Version"
}

Write-Host ""
Write-Host "NEXT (manual, ~30s):" -ForegroundColor Green
Write-Host "  1) Open  https://github.com/maples66/qingji-desktop/releases/new?tag=v$Version"
Write-Host "  2) Drag in: $relDir"
  Write-Host "       - $portableName    (portable)"
Write-Host "       - $installerName    (installer)"
Write-Host "       - $zipName           (all three)"
Write-Host "  3) Publish release  -> users on older versions now get prompted in-app."
