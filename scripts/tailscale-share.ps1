# Shares DUA Admin with your tailnet using "tailscale serve".
# Run via "Share on Tailscale.bat". Only devices signed in to your Tailscale network can open it.
$ErrorActionPreference = 'Stop'
$port = 3100
# HTTPS port on the tailnet. 8443 so it can sit next to another app (e.g. Ifta Admin) shared on 443.
$httpsPort = 8443
Write-Host "=== Share DUA Admin on Tailscale ===" -ForegroundColor Cyan

# 1. Find Tailscale
$ts = (Get-Command tailscale -ErrorAction SilentlyContinue).Source
if (-not $ts) {
  $candidate = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
  if (Test-Path $candidate) { $ts = $candidate }
}
if (-not $ts) {
  Write-Host "Tailscale is not installed on this PC." -ForegroundColor Yellow
  Write-Host "Install it from https://tailscale.com/download/windows, sign in, then run this again."
  exit 1
}

# 2. Make sure it is connected
$status = & $ts status --json | ConvertFrom-Json
if ($status.BackendState -ne 'Running') {
  Write-Host "Tailscale is installed but not connected. Open Tailscale, sign in, then run this again." -ForegroundColor Yellow
  exit 1
}
$dns = $status.Self.DNSName.TrimEnd('.')
if (-not $dns) {
  Write-Host "This device has no Tailscale DNS name. Turn on MagicDNS in the Tailscale admin console (DNS page), then run this again." -ForegroundColor Yellow
  exit 1
}
$url = "https://${dns}:$httpsPort"

# 3. App settings for this address (applied by "Run in WSL.bat")
$envFile = Join-Path (Split-Path $PSScriptRoot -Parent) 'tailscale.env'
@(
  "APP_URL=$url",
  "COOKIE_SECURE=true",
  "TRUST_PROXY=loopback"
) | Set-Content -Encoding ascii $envFile
Write-Host "Saved app settings for $url"

# 4. Publish http://localhost:3100 on the tailnet over HTTPS (keeps running in the background)
Write-Host "Starting tailscale serve..."
& $ts serve --bg --https=$httpsPort $port
if ($LASTEXITCODE -ne 0) {
  Write-Host ""
  Write-Host "tailscale serve did not start (see the message above)." -ForegroundColor Yellow
  Write-Host "If it mentions HTTPS or certificates: in the Tailscale admin console, open DNS and enable HTTPS Certificates, then run this again."
  exit 1
}

Write-Host ""
Write-Host "DUA Admin is shared with your tailnet at:" -ForegroundColor Green
Write-Host "  $url" -ForegroundColor Green
Write-Host ""
Write-Host "Next: start (or restart) the app with 'Run in WSL.bat' so it uses this address."
Write-Host "To stop sharing later, run:  tailscale serve --https=$httpsPort off"
