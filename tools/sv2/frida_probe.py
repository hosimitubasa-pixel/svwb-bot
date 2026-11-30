"""Frida 只读探测：列出 GameAssembly.dll 的 il2cpp 导出。

只读：不 hook 任何游戏函数，不写任何内存，仅调用 IL2CPP 元数据查询 API。

用法:
    python frida_probe.py --pid 11600 --mode exports
    python frida_probe.py --pid 11600 --mode classes --filter Warchess
"""
from __future__ import annotations

import argparse
import json
import sys

import frida

JS_EXPORTS = r"""
rpc.exports = {
  il2cppExports: function () {
    const m = Process.getModuleByName('GameAssembly.dll');
    return m.enumerateExports()
      .filter(function (e) { return e.name.indexOf('il2cpp_') === 0; })
      .map(function (e) { return e.name; })
      .sort();
  }
};
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--mode", choices=["exports", "classes"], default="exports")
    ap.add_argument("--filter", default="")
    args = ap.parse_args()

    dev = frida.get_local_device()
    session = dev.attach(args.pid)
    try:
        script = session.create_script(JS_EXPORTS)
        script.load()
        names = script.exports_sync.il2cpp_exports()
        print(f"il2cpp 导出数量: {len(names)}")
        for n in names:
            print("  " + n)
    finally:
        session.detach()
    return 0


if __name__ == "__main__":
    sys.exit(main())
