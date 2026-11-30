"""临时：从 rel 点拖到 rel 点，并截缩略图。用完即删。

用法：python _drag2.py x1 y1 x2 y2 [scale]
"""
from __future__ import annotations

import subprocess
import sys
import time
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import click_exec as ce  # noqa: E402
import ui_act as ua  # noqa: E402

PID = 4100
SHOT = HERE / "_shot.png"


def main() -> int:
    x1, y1, x2, y2 = (int(v) for v in sys.argv[1:5])
    scale = float(sys.argv[5]) if len(sys.argv) > 5 else 0.5
    lay = ua.load_layout(win_rect=ua.window_rect(ua.find_game_hwnd()))
    left, top = lay["_resolved"]["window_rect"][0], lay["_resolved"]["window_rect"][1]
    print(f"[drag] ({x1},{y1}) -> ({x2},{y2})")
    ce.drag((x1 + left, y1 + top), (x2 + left, y2 + top), steps=18, hold=0.25)
    time.sleep(1.2)
    r = subprocess.run(
        [sys.executable, str(HERE / "grab_window.py"), "--pid", str(PID), "--shot", str(SHOT)],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    print("[grab]", (r.stdout or "").strip()[:120])
    im = Image.open(SHOT)
    im = im.resize((int(im.width * scale), int(im.height * scale)), Image.LANCZOS)
    im.save(HERE / "_crop.png")
    print("[preview]", im.size)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
