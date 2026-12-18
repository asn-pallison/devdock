#!/usr/bin/env bash
# Create "DevDock" shortcuts in the Windows Start Menu and on the Desktop.
# The shortcut starts bin/devdock.sh in WSL with no console window left open.

set -euo pipefail
ROOT="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
DISTRO="${WSL_DISTRO_NAME:?Run this from inside WSL}"

# powershell (hidden) -> Start-Process wsl.exe (hidden) -> bin/devdock.sh
export DD_ARGS="-NoProfile -WindowStyle Hidden -Command \"Start-Process -WindowStyle Hidden -FilePath wsl.exe -ArgumentList '-d','${DISTRO}','--','bash','${ROOT}/bin/devdock.sh'\""
# /p makes WSL give PowerShell the icon's Windows path (\\wsl.localhost\...).
export DD_ICON="${ROOT}/public/icon.ico"
export WSLENV="${WSLENV:+$WSLENV:}DD_ARGS:DD_ICON/p"

cd /mnt/c
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command '
  # Copy the icon to Windows. Windows cannot read a WSL path while WSL is stopped.
  $iconDir = Join-Path $env:LOCALAPPDATA "DevDock"
  New-Item -ItemType Directory -Force -Path $iconDir | Out-Null
  $icon = Join-Path $iconDir "DevDock.ico"
  Copy-Item -Force -LiteralPath $env:DD_ICON -Destination $icon
  $shell = New-Object -ComObject WScript.Shell
  foreach ($dir in @([Environment]::GetFolderPath("Programs"), [Environment]::GetFolderPath("Desktop"))) {
    $lnk = $shell.CreateShortcut((Join-Path $dir "DevDock.lnk"))
    $lnk.TargetPath = "powershell.exe"
    $lnk.Arguments = $env:DD_ARGS
    $lnk.WindowStyle = 7
    $lnk.IconLocation = "$icon,0"
    $lnk.Description = "DevDock - keep dev scripts running"
    $lnk.Save()
    Write-Output ("Created " + $lnk.FullName)
  }
'
