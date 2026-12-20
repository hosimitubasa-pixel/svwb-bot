@echo off
setlocal
set "ACCESS=%TEMP%\cardbot-deploy-261218\c4d16-access"
if not exist "%ACCESS%" goto offline
powershell.exe -NoProfile -Command "try { $t=(Get-Content -Raw -LiteralPath $env:ACCESS).Trim(); $s=Invoke-RestMethod 'http://127.0.0.1:8787/status' -Headers @{Authorization=('Bearer '+$t)} -TimeoutSec 10; if(!$s.choices){exit 1}; Set-Clipboard -Value $t } catch {exit 1}"
if errorlevel 1 goto offline
echo Access code copied. Paste it into the console.
start "" http://127.0.0.1:8787/
exit /b
:offline
echo SSH tunnel offline. Reconnect to the C4D instance.
pause
