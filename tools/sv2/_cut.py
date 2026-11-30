"""裁剪已保存的图片。用法: _cut.py <src.png> x0 y0 x1 y1 [out.png] [scale]"""
from __future__ import annotations

import sys
from pathlib import Path

from PIL import Image


def main() -> int:
    src = Path(sys.argv[1])
    x0, y0, x1, y1 = (int(v) for v in sys.argv[2:6])
    out = Path(sys.argv[6]) if len(sys.argv) > 6 else src.with_name(src.stem + "_cut.png")
    scale = float(sys.argv[7]) if len(sys.argv) > 7 else 1.0
    img = Image.open(src).crop((x0, y0, x1, y1))
    if scale != 1.0:
        img = img.resize((int(img.width * scale), int(img.height * scale)), Image.LANCZOS)
    img.save(out)
    print(f"{out.name} {img.size}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
