"""临时：截图并裁任意区域放大，供目视定位。用完即删。

用法：python _crop2.py x0 y0 x1 y1 [scale]
"""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent
SHOT = HERE / "_shot.png"


def main() -> int:
    if len(sys.argv) < 5:
        print(__doc__)
        return 2
    x0, y0, x1, y1 = (int(v) for v in sys.argv[1:5])
    scale = float(sys.argv[5]) if len(sys.argv) > 5 else 1.0
    r = subprocess.run(
        [sys.executable, str(HERE / "grab_window.py"), "--pid", "4100", "--shot", str(SHOT)],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    print("[grab]", (r.stdout or "").strip()[:160])
    im = Image.open(SHOT)
    crop = im.crop((x0, y0, x1, y1))
    if scale != 1.0:
        crop = crop.resize((int(crop.width * scale), int(crop.height * scale)), Image.LANCZOS)
    crop.save(HERE / "_crop.png")
    print(f"[crop] ({x0},{y0})-({x1},{y1}) x{scale} -> {crop.size}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
