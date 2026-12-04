<#
.SYNOPSIS
  Publish release binaries to the orphan branch `binaries` (+ tag bin-vX.Y.Z) so the
  in-app updater can fetch them from the jsDelivr CDN, which is reachable in CN.

.USAGE
  powershell -ExecutionPolicy Bypass -File scripts\publish-binaries.ps1 -Version 1.2.1 [-NoPush]

.NOTES
  - Uses git plumbing (hash-object / mktree / commit-tree / update-ref) so the working
    tree is never switched; safe to run with the repo checked out on main.
  - The branch keeps ONLY the latest binaries (each run replaces the tree), so the repo
    does not accumulate every version's bytes. The tag bin-vX.Y.Z pins each version's
    commit for jsDelivr's immutable caching.
  - SHA256SUMS.txt is generated here and verified by the updater before installing.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Version,
  [switch]$NoPush
)

$ErrorActionPreference = "Stop"
# PS 5.1 下 $PSScriptRoot 可能为空（被其它脚本调用时），做兜底推导
$scriptsDir = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path + "\scripts" }
$root = if ($PSScriptRoot) { Split-Path -Parent $PSScriptRoot } else { Split-Path -Parent $scriptsDir }
Set-Location $root
if ($Version -notmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$') { throw "Version must be like 1.2.1 or 1.4.5-p3" }

$relDir = Join-Path $root "release"
$files = @("QingJi_v${Version}.exe", "QingJi-install_v$Version.exe", "release-notes.txt") |
  Where-Object { Test-Path (Join-Path $relDir $_) }
if (-not $files) { throw "no binaries found in release\ for v$Version" }

Write-Host "== publish binaries for v$Version ==" -ForegroundColor Cyan

# ---------- 1. SHA256SUMS.txt (sha256sum style: "<hash>  <name>") ----------
$sumsPath = Join-Path $relDir "SHA256SUMS.txt"
$lines = foreach ($f in $files) {
  $h = (Get-FileHash (Join-Path $relDir $f) -Algorithm SHA256).Hash.ToLower()
  "$h  $f"
}
# Write as UTF-8 without BOM, LF endings (parse_sums tolerates CRLF too)
[System.IO.File]::WriteAllText($sumsPath, (($lines -join "`n") + "`n"), (New-Object System.Text.UTF8Encoding($false)))
Write-Host ("  sums: " + ($lines -join " | "))

# ---------- 2. build a tree containing release\ files + sums, on branch `binaries` ----------
$idx = Join-Path $env:TEMP ("qingji-bin-idx-" + [guid]::NewGuid().ToString("N"))
try {
  Remove-Item $idx -ErrorAction SilentlyContinue
  $env:GIT_INDEX_FILE = $idx
  # 用 hash-object + cacheinfo 把文件放进「分支根目录」，并以 <原名>.bin 存放
  # （jsDelivr 会按扩展名封杀 .exe：直接放 QingJi.exe 会 403；.bin 可正常分发）。
  # 校验清单 SHA256SUMS.txt 里记录的仍是「原始文件名」，更新器按原名查哈希、按原名落盘。
  foreach ($f in ($files + "SHA256SUMS.txt")) {
    $sha = (git hash-object -w -t blob -- ("release/" + $f))
    if ($LASTEXITCODE -ne 0 -or -not $sha) { throw "git hash-object failed for $f" }
    $inTree = if ($f -eq "SHA256SUMS.txt") { $f } else { $f + ".bin" }
    git update-index --add --cacheinfo ("100644," + $sha.Trim() + "," + $inTree) | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "git update-index failed for $f" }
    Write-Host ("  blob " + $sha.Trim().Substring(0,7) + "  " + $inTree)
  }
  $tree = (git write-tree).Trim()
  if (-not $tree) { throw "git write-tree failed" }
  Write-Host ("  tree: " + $tree)

  $parent = git rev-parse --verify -q refs/heads/binaries
  if ($LASTEXITCODE -eq 0 -and $parent) {
    $commit = (git commit-tree $tree -p $parent.Trim() -m "binaries: v$Version").Trim()
  } else {
    $commit = (git commit-tree $tree -m "binaries: v$Version").Trim()
  }
  if (-not $commit) { throw "git commit-tree failed" }
  git update-ref refs/heads/binaries $commit
  git tag -f "bin-v$Version" $commit | Out-Null
  Write-Host ("  branch binaries -> " + $commit.Substring(0,7) + " ; tag bin-v$Version")
}
finally {
  Remove-Item Env:\GIT_INDEX_FILE -ErrorAction SilentlyContinue
  Remove-Item $idx -Force -ErrorAction SilentlyContinue
}

# ---------- 3. push ----------
if ($NoPush) {
  Write-Host "  -NoPush: skipped push (local refs created only)" -ForegroundColor Yellow
} else {
  git push origin binaries
  if ($LASTEXITCODE -ne 0) { throw "push binaries branch failed" }
  git push -f origin "bin-v$Version"
  if ($LASTEXITCODE -ne 0) { throw "push bin tag failed" }
  Write-Host "  pushed binaries branch + tag bin-v$Version"
  Write-Host "  CDN root: https://cdn.jsdelivr.net/gh/maples66/qingji-desktop@bin-v$Version/"
}
