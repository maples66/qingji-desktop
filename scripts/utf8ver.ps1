# UTF-8-safe version helpers for the release pipeline.
#
# WHY THIS EXISTS: PowerShell 5.1's Get-Content decodes a UTF-8 file using the ANSI codepage
# (GBK on zh-CN Windows), and Set-Content then writes that mojibake back. Our Cargo.toml /
# tauri.conf.json contain Chinese, so the naive round-trip silently corrupts them and cargo then
# fails with `error: invalid basic string`. Always go through these helpers instead.

$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Read-Utf8 {
  param([string]$Path)
  return [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
}

function Write-Utf8 {
  param([string]$Path, [string]$Text)
  [System.IO.File]::WriteAllText($Path, $Text, $script:Utf8NoBom)
}

# Replace only the FIRST regex match (so a dependency's version line can never be clobbered).
function Set-FirstVersion {
  param([string]$Path, [string]$Pattern, [string]$Version)
  $raw = Read-Utf8 $Path
  $script:vhit = 0
  $ver = $Version
  $out = [regex]::Replace($raw, $Pattern, {
    param($m)
    $script:vhit++
    if ($script:vhit -eq 1) { return ($m.Value -replace '[0-9]+\.[0-9]+\.[0-9]+', $ver) }
    return $m.Value
  })
  if ($script:vhit -lt 1) { throw "${Path}: no version field matched pattern ${Pattern}" }
  Write-Utf8 $Path $out
  return $true
}
