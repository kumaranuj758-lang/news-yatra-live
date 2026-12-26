$ErrorActionPreference = "Stop"
Set-Location "E:\news live"

# Load .env variables
$envMap = @{}
if (Test-Path ".env") {
  Get-Content ".env" | ForEach-Object {
    if ($_ -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$') {
      $envMap[$matches[1]] = $matches[2].Trim().Trim('"').Trim("'")
    }
  }
}

$pin = if ($envMap["REVIEW_PIN"]) { $envMap["REVIEW_PIN"] } else { "2468" }
$tgToken = $envMap["TELEGRAM_BOT_TOKEN"]
$tgChat = $envMap["TELEGRAM_CHAT_ID"]

# Locate cloudflared.exe
$cf = @(
  (Get-Command cloudflared -ErrorAction SilentlyContinue).Source,
  "E:\news live\bin\cloudflared.exe",
  "E:\news live\cloudflared.exe",
  "C:\Program Files (x86)\cloudflared\cloudflared.exe",
  "C:\Program Files\cloudflared\cloudflared.exe"
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

if (-not $cf) {
  Write-Host "ERROR: cloudflared.exe not found!" -ForegroundColor Red
  exit 1
}

# Start review-server.js in background if port 3456 is not already listening
$listening = Get-NetTCPConnection -LocalPort 3456 -State Listen -ErrorAction SilentlyContinue
$serverProc = $null
if (-not $listening) {
  Write-Host "Starting node review-server.js on port 3456..." -ForegroundColor Cyan
  $serverProc = Start-Process -FilePath "node" -ArgumentList "review-server.js" -WorkingDirectory "E:\news live" -PassThru
  Start-Sleep -Seconds 2
} else {
  Write-Host "review-server.js already listening on port 3456." -ForegroundColor Yellow
}

Write-Host "Starting Cloudflare Tunnel -> http://127.0.0.1:3456 ..." -ForegroundColor Cyan
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $cf
$psi.Arguments = "tunnel --url http://127.0.0.1:3456 --no-autoupdate"
$psi.UseShellExecute = $false
$psi.RedirectStandardError = $true
$psi.RedirectStandardOutput = $true
$psi.CreateNoWindow = $false

$cfProc = [System.Diagnostics.Process]::Start($psi)
$sentTelegram = $false

try {
  while (-not $cfProc.HasExited) {
    $line = $cfProc.StandardError.ReadLine()
    if ($null -eq $line) { break }
    Write-Host $line
    if (-not $sentTelegram -and $line -match '(https://[a-zA-Z0-9-]+\.trycloudflare\.com)') {
      $publicBase = $matches[1]
      $fullUrl = "$publicBase/review.html?pin=$pin"
      Write-Host ""
      Write-Host "==========================================" -ForegroundColor Green
      Write-Host "PUBLIC REVIEW URL: $fullUrl" -ForegroundColor Green
      Write-Host "==========================================" -ForegroundColor Green
      Write-Host ""

      if ($tgToken -and $tgChat) {
        $msg = "🌐 News Yatra Public Review Link (Mobile / Wi-Fi):`n`n🔗 $fullUrl`n`n💡 किसी भी नेटवर्क से सीधे Co-Review पैनल खोलें (Photos + Audio तैयार हैं)।"
        $body = @{ chat_id = $tgChat; text = $msg } | ConvertTo-Json -Compress
        try {
          Invoke-RestMethod -Uri "https://api.telegram.org/bot$tgToken/sendMessage" -Method Post -ContentType "application/json; charset=utf-8" -Body ([System.Text.Encoding]::UTF8.GetBytes($body)) | Out-Null
          Write-Host "Sent public review link to Telegram!" -ForegroundColor Green
        } catch {
          Write-Host "Telegram send warning: $($_.Exception.Message)" -ForegroundColor Yellow
        }
      } else {
        Write-Host "TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set in .env; skipped Telegram." -ForegroundColor Yellow
      }
      $sentTelegram = $true
    }
  }
} finally {
  if ($cfProc -and -not $cfProc.HasExited) { $cfProc.Kill() }
  if ($serverProc -and -not $serverProc.HasExited) { $serverProc.Kill() }
}
