#requires -Version 7.2
param([switch]$Repackage)
$ErrorActionPreference = 'Stop'
$sign = "$HOME/.codex/tools/cloudlight-signing/CloudLight.ps1"
if ($env:CLOUDLIGHT_SIGN_TOOL) { $sign = $env:CLOUDLIGHT_SIGN_TOOL }
$sign = (Resolve-Path -LiteralPath $sign).Path
$oldTool = $env:CLOUDLIGHT_SIGN_TOOL
$oldShell = $env:CLOUDLIGHT_PWSH
Push-Location "$PSScriptRoot/.."
try {
    $env:CLOUDLIGHT_SIGN_TOOL = $sign
    $env:CLOUDLIGHT_PWSH = (Get-Process -Id $PID).Path
    if ($Repackage) {
        node scripts/run-electron-builder.cjs win
    } else {
        npm.cmd run build:win
    }
    if ($LASTEXITCODE -ne 0) { throw 'Windows build failed' }
    $pkg = Get-Content -Raw -LiteralPath package.json | ConvertFrom-Json
    $name = $pkg.build.productName
    $setup = "release/$name-$($pkg.version)-Setup.exe"
    & $sign Verify "release/win-unpacked/$name.exe"
    & $sign Verify $setup
    $dir = New-Item -ItemType Directory -Path "release/signed-$($pkg.version)-$(Get-Date -Format yyyyMMdd-HHmmss)"
    Copy-Item -LiteralPath $setup -Destination $dir.FullName
    & $sign Release $dir.FullName
    & $sign CheckRelease $dir.FullName
} finally {
    Pop-Location
    $env:CLOUDLIGHT_SIGN_TOOL = $oldTool
    $env:CLOUDLIGHT_PWSH = $oldShell
}
