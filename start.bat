@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found.
  echo You can still open index.html directly in Chrome or Edge.
  pause
  exit /b 1
)

node server.mjs
if errorlevel 1 pause
