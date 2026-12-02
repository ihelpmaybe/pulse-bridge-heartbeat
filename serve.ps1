# Pulse Bridge Heartbeat — local status page
# Usage: powershell -File .\serve.ps1
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
$port = if ($env:PORT) { $env:PORT } else { "8788" }
$env:PORT = $port
Write-Host "Pulse Bridge Heartbeat → http://127.0.0.1:$port/"
node server.mjs
