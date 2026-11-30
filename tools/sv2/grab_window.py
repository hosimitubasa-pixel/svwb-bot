"""枚举游戏窗口并截图（只读，不向游戏发送任何输入）。

用法：
    python grab_window.py --pid 11600                 # 只列出该进程的窗口
    python grab_window.py --pid 11600 --shot out.png  # 截图到文件
    python grab_window.py --pid 11600 --shot out.png --hwnd 0x1234
"""
from __future__ import annotations

import argparse
import ctypes
import sys
from ctypes import wintypes

user32 = ctypes.WinDLL("user32", use_last_error=True)
gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)

WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)


class RECT(ctypes.Structure):
    _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                ("right", ctypes.c_long), ("bottom", ctypes.c_long)]


def window_title(hwnd: int) -> str:
    n = user32.GetWindowTextLengthW(hwnd)
    if n <= 0:
        return ""
    buf = ctypes.create_unicode_buffer(n + 1)
    user32.GetWindowTextW(hwnd, buf, n + 1)
    return buf.value


def window_class(hwnd: int) -> str:
    buf = ctypes.create_unicode_buffer(256)
    user32.GetClassNameW(hwnd, buf, 256)
    return buf.value


def window_pid(hwnd: int) -> int:
    pid = wintypes.DWORD()
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    return pid.value


def window_rect(hwnd: int) -> tuple[int, int, int, int]:
    r = RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(r))
    return r.left, r.top, r.right - r.left, r.bottom - r.top


def client_rect(hwnd: int) -> tuple[int, int, int, int]:
    r = RECT()
    user32.GetClientRect(hwnd, ctypes.byref(r))
    pt = wintypes.POINT(0, 0)
    user32.ClientToScreen(hwnd, ctypes.byref(pt))
    return pt.x, pt.y, r.right - r.left, r.bottom - r.top


def list_windows(pid: int | None) -> list[dict]:
    out: list[dict] = []

    def cb(hwnd, _lparam):
        h = int(hwnd)
        p = window_pid(h)
        if pid is not None and p != pid:
            return True
        title = window_title(h)
        if pid is None and not title:
            return True
        x, y, w, hgt = window_rect(h)
        cx, cy, cw, ch = client_rect(h)
        out.append({
            "hwnd": hex(h),
            "pid": p,
            "class": window_class(h),
            "title": title,
            "visible": bool(user32.IsWindowVisible(h)),
            "minimized": bool(user32.IsIconic(h)),
            "rect": [x, y, w, hgt],
            "client": [cx, cy, cw, ch],
        })
        return True

    user32.EnumWindows(WNDENUMPROC(cb), 0)
    return out


def capture(hwnd: int, path: str, scale: float = 1.0) -> tuple[int, int]:
    """优先 PrintWindow（后台也能取），失败退回屏幕抓取。"""
    from PIL import Image, ImageGrab

    x, y, w, h = window_rect(hwnd)
    if w <= 0 or h <= 0:
        raise RuntimeError(f"窗口尺寸无效: {w}x{h}")

    img = None
    hdc_win = user32.GetWindowDC(hwnd)
    if hdc_win:
        hdc_mem = gdi32.CreateCompatibleDC(hdc_win)
        bmp = gdi32.CreateCompatibleBitmap(hdc_win, w, h)
        gdi32.SelectObject(hdc_mem, bmp)
        # 2 = PW_RENDERFULLCONTENT，能抓到 GPU 合成内容
        ok = user32.PrintWindow(hwnd, hdc_mem, 2)
        if ok:
            class BITMAPINFOHEADER(ctypes.Structure):
                _fields_ = [("biSize", wintypes.DWORD), ("biWidth", ctypes.c_long),
                            ("biHeight", ctypes.c_long), ("biPlanes", wintypes.WORD),
                            ("biBitCount", wintypes.WORD), ("biCompression", wintypes.DWORD),
                            ("biSizeImage", wintypes.DWORD), ("biXPelsPerMeter", ctypes.c_long),
                            ("biYPelsPerMeter", ctypes.c_long), ("biClrUsed", wintypes.DWORD),
                            ("biClrImportant", wintypes.DWORD)]

            bi = BITMAPINFOHEADER()
            bi.biSize = ctypes.sizeof(BITMAPINFOHEADER)
            bi.biWidth = w
            bi.biHeight = -h
            bi.biPlanes = 1
            bi.biBitCount = 32
            bi.biCompression = 0
            buf = ctypes.create_string_buffer(w * h * 4)
            got = gdi32.GetDIBits(hdc_mem, bmp, 0, h, buf, ctypes.byref(bi), 0)
            if got:
                img = Image.frombuffer("RGBA", (w, h), buf, "raw", "BGRA", 0, 1).convert("RGB")
        gdi32.DeleteObject(bmp)
        gdi32.DeleteDC(hdc_mem)
        user32.ReleaseDC(hwnd, hdc_win)

    if img is None:
        img = ImageGrab.grab(bbox=(x, y, x + w, y + h), all_screens=True)

    if scale != 1.0:
        img = img.resize((int(w * scale), int(h * scale)))

    # 全黑说明抓取失败（GPU 独占渲染），交给调用方判断
    extrema = img.convert("L").getextrema()
    img.save(path)
    return img.size, extrema


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, default=None)
    ap.add_argument("--shot", default=None)
    ap.add_argument("--hwnd", default=None)
    ap.add_argument("--scale", type=float, default=1.0)
    args = ap.parse_args()

    if args.shot:
        wins = list_windows(args.pid)
        if not wins:
            print("没有找到窗口", file=sys.stderr)
            return 1
        target = None
        if args.hwnd:
            want = args.hwnd.lower()
            target = next((w for w in wins if w["hwnd"].lower() == want), None)
        if target is None:
            # 取面积最大的可见窗口
            vis = [w for w in wins if w["visible"] and not w["minimized"]]
            pool = vis or wins
            target = max(pool, key=lambda w: w["rect"][2] * w["rect"][3])
        size, extrema = capture(int(target["hwnd"], 0), args.shot, args.scale)
        print(f"截图 {target['hwnd']} {target['title']!r} -> {args.shot} size={size} luma_extrema={extrema}")
        return 0

    wins = list_windows(args.pid)
    if not wins:
        print("没有找到窗口")
        return 1
    for w in wins:
        print(f"{w['hwnd']}  pid={w['pid']:6d}  vis={int(w['visible'])} min={int(w['minimized'])}  "
              f"rect={w['rect']}  client={w['client']}")
        print(f"    class={w['class']!r} title={w['title']!r}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
