param(
  [string]$Title = "",
  [switch]$Gamepad,
  [switch]$StickProbe,
  [switch]$FocusProbe
)
$ErrorActionPreference = "Continue"
Set-Location "E:\dswork\cardbot"
$py = "E:\dswork\cardbot\.tools\python\python.exe"
$report = "E:\dswork\cardbot\logs\auto_play\live_probe_report.txt"
New-Item -ItemType Directory -Force -Path "E:\dswork\cardbot\logs\auto_play" | Out-Null

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'

"=== 1. Visible Windows ===" | Set-Content -Path $report -Encoding utf8
& $py tools\live_host\calibrate.py --list-windows | Out-File -FilePath $report -Append -Encoding utf8

# 前 1.2 秒内一口气完成【游戏窗口前置 + 原始抓帧 + ViGEm 手柄探测】，最后再离线跑 OCR，彻底防切窗丢焦点！
"`n=== 2. Fast Capture & Gamepad Probe ===" | Out-File -FilePath $report -Encoding utf8 -Append
$useGp = if ($Gamepad) { "1" } else { "0" }
$useStick = if ($StickProbe) { "1" } else { "0" }
$useFocus = if ($FocusProbe) { "1" } else { "0" }
& $py -c @"
import sys, time
sys.path.insert(0, r'E:\dswork\cardbot\tools\live_host')
from window_capture import ScreenCapturer, bring_window_to_front
from PIL import Image

cap = ScreenCapturer(title_keyword=r'$Title' or None)
arr0, win0 = cap.grab()
print(f'[Focus] Bringing game window to front: HWND={win0.hwnd} {win0.client_width}x{win0.client_height} | {win0.title}')
bring_window_to_front(win0.hwnd)
time.sleep(0.35)
arr1, win1 = cap.grab()
Image.fromarray(arr1).save(r'E:\dswork\cardbot\logs\auto_play\live_raw.png')
print(f'[Capture] Saved clean raw frame -> logs/auto_play/live_raw.png ({win1.client_width}x{win1.client_height})')

if '$useGp' == '1' or '$useStick' == '1' or '$useFocus' == '1':
    from gamepad_driver import create_gamepad
    gp = create_gamepad()
    time.sleep(0.25)
    if '$useFocus' == '1':
        print('[FocusProbe] Testing LB -> LT -> L3 -> R3 -> LEFT -> UP -> RIGHT_STICK (safe, no A/X/Y/RT)...')
        # 逐个测试最可能唤出战斗手牌焦点/虚拟光标的按键
        for tag, fn in [
            ('lb',   lambda: gp.tap('LB', hold_sec=0.08, post_sec=0.35)),
            ('lt',   lambda: gp.trigger('LT', value=255, hold_sec=0.09, post_sec=0.35)),
            ('l3',   lambda: gp.tap('L3', hold_sec=0.08, post_sec=0.35)),
            ('r3',   lambda: gp.tap('R3', hold_sec=0.08, post_sec=0.35)),
            ('left', lambda: gp.tap('LEFT', hold_sec=0.08, post_sec=0.35)),
            ('up',   lambda: gp.tap('UP', hold_sec=0.08, post_sec=0.35)),
            ('ls_slow', lambda: gp.stick_left(-0.45, -0.35, hold_sec=0.35, post_sec=0.30)),
        ]:
            fn()
            arr_t, _ = cap.grab()
            Image.fromarray(arr_t).save(rf'E:\dswork\cardbot\logs\auto_play\gp_focus_{tag}.png')
        print('[FocusProbe] Saved gp_focus_*.png (7 frames)')
    elif '$useStick' == '1':
        print('[StickProbe] Testing LEFT_STICK -> RB -> Y -> LB (safe non-destructive probes)...')
        # 1) 推左摇杆向右下移动游戏光标（检查光标是否跟随左摇杆移动）
        gp.stick_left(0.85, -0.75, hold_sec=0.45, post_sec=0.25)
        arr_s, _ = cap.grab()
        Image.fromarray(arr_s).save(r'E:\dswork\cardbot\logs\auto_play\gp_probe_stick.png')
        # 2) 按 RB（官方说明 RB 切换/唤出光标或焦点）
        gp.tap('RB', hold_sec=0.07, post_sec=0.35)
        arr_rb, _ = cap.grab()
        Image.fromarray(arr_rb).save(r'E:\dswork\cardbot\logs\auto_play\gp_probe_rb.png')
        # 3) 按 Y（检查是否展开手牌或弹出操作指引）
        gp.tap('Y', hold_sec=0.07, post_sec=0.35)
        arr_y, _ = cap.grab()
        Image.fromarray(arr_y).save(r'E:\dswork\cardbot\logs\auto_play\gp_probe_y.png')
        # 4) 按 X（检查是否展开手牌/增幅/功能）
        gp.tap('X', hold_sec=0.07, post_sec=0.35)
        arr_x, _ = cap.grab()
        Image.fromarray(arr_x).save(r'E:\dswork\cardbot\logs\auto_play\gp_probe_x.png')
        print('[StickProbe] Saved gp_probe_stick.png / gp_probe_rb.png / gp_probe_y.png / gp_probe_x.png')
    else:
        print('[Gamepad] Connected VX360Gamepad, tapping B -> DOWN -> RIGHT...')
        gp.tap('B', post_sec=0.14)
        gp.tap('DOWN', post_sec=0.25)
        gp.tap('RIGHT', post_sec=0.35)
        arr2, win2 = cap.grab()
        Image.fromarray(arr2).save(r'E:\dswork\cardbot\logs\auto_play\live_after_gp.png')
        print(f'[Gamepad] Saved after-gamepad frame -> logs/auto_play/live_after_gp.png ({win2.client_width}x{win2.client_height})')
    gp.close()
"@ | Out-File -FilePath $report -Append -Encoding utf8

"`n=== 3. Offline Parse of live_raw.png ===" | Out-File -FilePath $report -Encoding utf8 -Append
& $py tools\live_host\calibrate.py --image E:\dswork\cardbot\logs\auto_play\live_raw.png --debug-out E:\dswork\cardbot\logs\auto_play\live_debug.png | Out-File -FilePath $report -Append -Encoding utf8

if ($Gamepad -and -not $StickProbe) {
  "`n=== 4. Offline Parse of live_after_gp.png ===" | Out-File -FilePath $report -Encoding utf8 -Append
  & $py tools\live_host\calibrate.py --image E:\dswork\cardbot\logs\auto_play\live_after_gp.png --debug-out E:\dswork\cardbot\logs\auto_play\live_after_gp_debug.png | Out-File -FilePath $report -Append -Encoding utf8
}

Write-Host "`nDone! Report: $report"