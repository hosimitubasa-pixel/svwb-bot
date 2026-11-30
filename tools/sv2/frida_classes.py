"""Frida 只读探测：枚举 IL2CPP 类并 dump 字段偏移。

纯元数据查询，不 hook 游戏函数、不写内存。

用法:
    python frida_classes.py --pid 11600 --filter Warchess
    python frida_classes.py --pid 11600 --filter Battle
"""
from __future__ import annotations

import argparse
import json
import sys

import frida

JS = r"""
rpc.exports = {
  findClasses: function (filter) {
    var GA = Process.getModuleByName('GameAssembly.dll');
    function fn(n, ret, args) { return new NativeFunction(GA.getExportByName(n), ret, args); }
    var domainGet   = fn('il2cpp_domain_get', 'pointer', []);
    var asmGet      = fn('il2cpp_domain_get_assemblies', 'pointer', ['pointer', 'pointer']);
    var asmImage    = fn('il2cpp_assembly_get_image', 'pointer', ['pointer']);
    var imgClsCount = fn('il2cpp_image_get_class_count', 'uint32', ['pointer']);
    var imgCls      = fn('il2cpp_image_get_class', 'pointer', ['pointer', 'uint32']);
    var clsName     = fn('il2cpp_class_get_name', 'pointer', ['pointer']);
    var clsNs       = fn('il2cpp_class_get_namespace', 'pointer', ['pointer']);
    var clsFields   = fn('il2cpp_class_get_fields', 'pointer', ['pointer', 'pointer']);
    var fldName     = fn('il2cpp_field_get_name', 'pointer', ['pointer']);
    var fldOffset   = fn('il2cpp_field_get_offset', 'int32', ['pointer']);

    function cstr(p) {
      try { return p.isNull() ? null : p.readUtf8String(); } catch (e) { return null; }
    }

    var domain = domainGet();
    var sizeBuf = Memory.alloc(4);
    var asms = asmGet(domain, sizeBuf);
    var n = sizeBuf.readU32();
    var hits = [];
    for (var i = 0; i < n; i++) {
      var asm = asms.add(i * Process.pointerSize).readPointer();
      if (asm.isNull()) continue;
      var img = asmImage(asm);
      if (img.isNull()) continue;
      var cnt = imgClsCount(img);
      for (var j = 0; j < cnt; j++) {
        var klass = imgCls(img, j);
        if (klass.isNull()) continue;
        var name = cstr(clsName(klass)) || '';
        if (filter && name.indexOf(filter) < 0) continue;
        var fields = [];
        var iter = Memory.alloc(8);
        iter.writePointer(ptr(0));
        var f;
        while (!(f = clsFields(klass, iter)).isNull()) {
          var fname = cstr(fldName(f)) || '?';
          var off = -1;
          try { off = fldOffset(f); } catch (e) {}
          fields.push(fname + ' @0x' + (off >>> 0).toString(16));
          if (fields.length >= 200) break;
        }
        hits.push({ ns: cstr(clsNs(klass)) || '', name: name, fields: fields });
        if (hits.length >= 400) return hits;
      }
    }
    return hits;
  }
};
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--filter", default="Warchess")
    ap.add_argument("--json-out", default="")
    args = ap.parse_args()

    dev = frida.get_local_device()
    session = dev.attach(args.pid)
    try:
        script = session.create_script(JS)
        script.load()
        hits = script.exports_sync.find_classes(args.filter)
    finally:
        session.detach()

    print(f"Filter '{args.filter}' 命中 {len(hits)} 个类")
    for h in hits:
        print(f"\n== {h['ns']}.{h['name']} ({len(h['fields'])} fields)")
        for f in h["fields"]:
            print("   " + f)

    if args.json_out:
        with open(args.json_out, "w", encoding="utf-8") as fh:
            json.dump(hits, fh, ensure_ascii=False, indent=1)
        print(f"\n-> {args.json_out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
