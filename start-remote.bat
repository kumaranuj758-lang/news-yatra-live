@echo off
cd /d "E:\news live"
echo Starting News Yatra Review Server on port 3456...
start "News Yatra Review Server" /MIN "C:\Users\anujp\.local\node\node-v22.14.0-win-x64\node.exe" review-server.js
timeout /t 2 /nobreak >nul
echo.
echo Starting Cloudflare Quick Tunnel (copy the https://*.trycloudflare.com URL below and add /review.html?pin=2468)...
echo.
"E:\news live\bin\cloudflared.exe" tunnel --url http://127.0.0.1:3456
