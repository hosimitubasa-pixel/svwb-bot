"""只读：按类名解析 Il2CppClass 指针（支持多个类名）。

用法:
    python resolve_klass.py --pid 11600 --class Sv2WarchessBattleState,Sv2WarchessWorld,Sv2WarchessBattleScene
"""
from __future__ import annotations

import argparse
import sys

import frida

JS = r"""
rpc.exports = {
  resolve: function (names) {
    var GA = Process.getModuleByName('GameAssembly.dll');
    function fn(n, r, a) { return new NativeFunction(GA.getExportByName(n), r, a); }
    var domainGet   = fn('il2cpp_domain_get', 'pointer', []);
    var asmGet      = fn('il2cpp_domain_get_assemblies', 'pointer', ['pointer', 'pointer']);
    var asmImage    = fn('il2cpp_assembly_get_image', 'pointer', ['pointer']);
    var imgClsCount = fn('il2cpp_image_get_class_count', 'uint32', ['pointer']);
    var imgCls      = fn('il2cpp_image_get_class', 'pointer', ['pointer', 'uint32']);
    var clsName     = fn('il2cpp_class_get_name', 'pointer', ['pointer']);
    var clsNs       = fn('il2cpp_class_get_namespace', 'pointer', ['pointer']);

    function cstr(p) { try { return p.isNull() ? null : p.readUtf8String(); } catch (e) { return null; } }

    var domain = domainGet();
    var sizeBuf = Memory.alloc(4);
    var asms = asmGet(domain, sizeBuf);
    var n = sizeBuf.readU32();

    var wanted = {};
    names.forEach(function (x) { wanted[x] = true; });
    var out = {};

    for (var i = 0; i < n; i++) {
      var asm = asms.add(i * Process.pointerSize).readPointer();
      if (asm.isNull()) continue;
      var img = asmImage(asm);
      if (img.isNull()) continue;
      var cnt = imgClsCount(img);
      for (var j = 0; j < cnt; j++) {
        var k = imgCls(img, j);
        if (k.isNull()) continue;
        var nm = cstr(clsName(k));
        if (!nm || !wanted[nm]) continue;
        if (out[nm]) continue;
        var ns = cstr(clsNs(k));
        out[nm] = { klass: k.toString(), ns: ns };
      }
    }
    return out;
  }
};
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--class", dest="classes", required=True)
    args = ap.parse_args()

    names = [x.strip() for x in args.classes.split(",") if x.strip()]

    dev = frida.get_local_device()
    session = dev.attach(args.pid)
    try:
        script = session.create_script(JS)
        script.load()
        res = script.exports_sync.resolve(names)
    finally:
        session.detach()

    for name in names:
        info = res.get(name)
        if info:
            print(f"{name:<40} {info['klass']:<16} ns={info.get('ns')}")
        else:
            print(f"{name:<40} NOT FOUND")
    return 0


if __name__ == "__main__":
    sys.exit(main())
