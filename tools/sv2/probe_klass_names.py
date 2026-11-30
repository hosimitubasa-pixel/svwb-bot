"""Frida 只读：导出全部 IL2CPP 类的 klass 指针 -> 全名 映射到 JSON 文件。

后续纯 Win32 读内存时用它把 klass 指针翻译成类名，避免反复 attach。

用法:
    python probe_klass_names.py --pid 11600 --out klass_names.json
"""
from __future__ import annotations

import argparse
import json
import sys

import frida

JS = r"""
rpc.exports = {
  dump: function () {
    var GA = Process.getModuleByName('GameAssembly.dll');
    function fn(n, r, a) {
      var p = GA.findExportByName(n);
      if (p === null) return null;
      return new NativeFunction(p, r, a);
    }
    var domGet   = fn('il2cpp_domain_get', 'pointer', []);
    var domAsm   = fn('il2cpp_domain_get_assemblies', 'pointer', ['pointer', 'pointer']);
    var asmImg   = fn('il2cpp_assembly_get_image', 'pointer', ['pointer']);
    var imgCount = fn('il2cpp_image_get_class_count', 'uint32', ['pointer']);
    var imgClass = fn('il2cpp_image_get_class', 'pointer', ['pointer', 'uint32']);
    var cName    = fn('il2cpp_class_get_name', 'pointer', ['pointer']);
    var cNs      = fn('il2cpp_class_get_namespace', 'pointer', ['pointer']);

    function s(p) { try { return (p === null || p.isNull()) ? '' : p.readUtf8String(); } catch (e) { return ''; } }

    var domain = domGet();
    var cntPtr = Memory.alloc(Process.pointerSize);
    var asms = domAsm(domain, cntPtr);
    var asmCount = cntPtr.readU64().toNumber();
    var lines = [];
    var seen = {};
    for (var a = 0; a < asmCount; a++) {
      var asm = asms.add(a * Process.pointerSize).readPointer();
      if (asm.isNull()) continue;
      var img = asmImg(asm);
      if (img.isNull()) continue;
      var n = imgCount(img);
      for (var c = 0; c < n; c++) {
        var k = imgClass(img, c);
        if (k.isNull()) continue;
        var key = k.toString();
        if (seen[key]) continue;
        seen[key] = 1;
        var ns = s(cNs(k));
        var nm = s(cName(k));
        lines.push(key + '\t' + (ns ? ns + '.' : '') + nm);
      }
    }
    return lines.join('\n');
  }
};
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--out", default="klass_names.json")
    args = ap.parse_args()

    dev = frida.get_local_device()
    session = dev.attach(args.pid)
    try:
        script = session.create_script(JS)
        script.load()
        text = script.exports_sync.dump()
    finally:
        session.detach()

    mapping: dict[str, str] = {}
    for line in text.splitlines():
        if "\t" not in line:
            continue
        k, name = line.split("\t", 1)
        mapping[str(int(k, 16))] = name
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(mapping, f, ensure_ascii=False)
    print(f"导出 {len(mapping)} 个类 -> {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
