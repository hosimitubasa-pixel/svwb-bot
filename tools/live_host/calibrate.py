# -*- coding: utf-8 -*-
"""
SVWB 现场联调与标定主入口 CLI：
1. --list-windows         列出当前桌面可见窗口及 DPI 感知后的真实物理客户区尺寸
2. --image <png>          离线解析截图（验证 2K/4K 识别精度并生成标注诊断图）
3. --live                 实时抓取运行中的 SVWB 游戏窗口并输出解析状态 + 诊断图
4. --test-gamepad         测试连接本机 ViGEmBus 虚拟 Xbox 360 手柄（不触碰物理键鼠）
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
import time

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE))

from window_capture import ScreenCapturer, list_visible_windows, strip_window_chrome_if_static
from state_reader import SVWBStateReader
from gamepad_driver import create_gamepad


def main() -> None:
    ap = argparse.ArgumentParser(description="SVWB 2K/4K 实时抓屏标定与虚拟手柄联调工具")
    ap.add_argument("--list-windows", action="store_true", help="列出所有可见窗口及物理像素客户区")
    ap.add_argument("--title", type=str, default=None, help="指定游戏窗口标题关键词")
    ap.add_argument("--hwnd", type=int, default=None, help="指定游戏窗口句柄 HWND")
    ap.add_argument("--image", type=str, default=None, help="离线截图路径（不传则抓实时窗口）")
    ap.add_argument("--live", action="store_true", help="实时抓取当前 SVWB 游戏窗口")
    ap.add_argument("--debug-out", type=str, default=str(ROOT / "logs" / "auto_play" / "live_debug.png"), help="输出可视化标定图路径")
    ap.add_argument("--test-gamepad", action="store_true", help="测试创建并握手 ViGEm 虚拟 Xbox 360 手柄")
    args = ap.parse_args()

    if args.list_windows:
        wins = list_visible_windows()
        print(f"=== 可见窗口列表 (共 {len(wins)} 个，物理像素) ===")
        for w in wins:
            print(f"  HWND={w.hwnd:<10} {w.client_width}x{w.client_height} (aspect={w.aspect:.3f}) @ ({w.client_left},{w.client_top}) | {w.title}")
        return

    if args.test_gamepad:
        gp = create_gamepad()
        print("[OK] ViGEm 虚拟 Xbox 360 手柄已成功挂载到系统总线（零物理鼠标键盘占用）！")
        gp.tap("B", hold_sec=0.05, post_sec=0.1)
        gp.close()
        print("[OK] 虚拟手柄测试完成并已安全卸载。")
        if not args.image and not args.live:
            return

    cards_json = ROOT / "data" / "cards" / "sv-cards.json"
    reader = SVWBStateReader(cards_json)

    if args.image:
        im = Image.open(args.image).convert("RGB")
        arr, stripped = strip_window_chrome_if_static(np.asarray(im, dtype=np.uint8))
        t0 = time.perf_counter()
        parsed = reader.read_frame(arr, save_debug_path=args.debug_out)
        ms = (time.perf_counter() - t0) * 1000.0
        print(f"[Offline Image] stripped_top={stripped}px | elapsed={ms:.1f}ms | debug={args.debug_out}")
        print(json.dumps(parsed, ensure_ascii=False, indent=2))
        return

    if args.live:
        cap = ScreenCapturer(title_keyword=args.title, hwnd=args.hwnd)
        arr, win, stable = cap.grab_stable()
        t0 = time.perf_counter()
        parsed = reader.read_frame(arr, save_debug_path=args.debug_out)
        ms = (time.perf_counter() - t0) * 1000.0
        print(f"[Live Window] '{win.title}' HWND={win.hwnd} {win.client_width}x{win.client_height} stable={stable} | parse={ms:.1f}ms | debug={args.debug_out}")
        print(json.dumps(parsed, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
