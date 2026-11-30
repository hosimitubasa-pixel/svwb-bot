@echo off
chcp 65001 >nul
cd /d E:\dswork\cardbot
echo ================================================================
echo   Cardbot SVWB 全自动对战与数据采集启动器
echo   卡组: [153] 拉拉土3  ^|  随时按 F12 紧急停止  ^|  Ctrl+C 退出
echo ================================================================
echo.
node tools/live_host/run_live_bot.mjs --deck-index 153 --mode auto --backend mouse
pause
