@echo off
cd /d "%~dp0"
if exist "src-tauri\target\release\p-manage.exe" (
  start "" "src-tauri\target\release\p-manage.exe"
) else (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Build-Windows.ps1" -Dev
)
