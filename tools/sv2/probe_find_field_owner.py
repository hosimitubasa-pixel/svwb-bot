"""Frida 只读：反查「哪个类持有指定字段名」（如 _lifeText / _heroNameText）。

只使用 IL2CPP 元数据查询 API（domain/assembly/image/class/field），
不 invoke 任何运行时方法、不写内存、不 hook。

用法:
    python probe_find_field_owner.py --pid 11600
    python probe_find_field_owner.py --pid 11600 --fields _lifeText,_heroNameText
"""
from __future__ import annotations

import argparse
import json
import sys

import frida

JS = r"""
rpc.exports = {
  scan: function (namesJson) {
    var names = JSON.parse(namesJson);
    var want = {};
    for (var i = 0; i < names.length; i++) want[names[i].toLowerCase()] = names[i];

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
    var cParent  = fn('il2cpp_class_get_parent', 'pointer', ['pointer']);
    var cFields  = fn('il2cpp_class_get_fields', 'pointer', ['pointer', 'pointer']);
    var fName    = fn('il2cpp_field_get_name', 'pointer', ['pointer']);
    var fOff     = fn('il2cpp_field_get_offset', 'int32', ['pointer']);
    var fType    = fn('il2cpp_field_get_type', 'pointer', ['pointer']);
    var tName    = fn('il2cpp_type_get_name', 'pointer', ['pointer']);

    function s(p) { try { return (p === null || p.isNull()) ? null : p.readUtf8String(); } catch (e) { return null; } }

    if (!domGet || !domAsm || !asmImg || !imgCount || !imgClass) {
      return { error: 'missing il2cpp image api' };
    }

    var domain = domGet();
    var cntPtr = Memory.alloc(Process.pointerSize);
    var asms = domAsm(domain, cntPtr);
    var asmCount = cntPtr.readU64().toNumber();
    var out = [];
    var classCount = 0;

    for (var a = 0; a < asmCount; a++) {
      var asm = asms.add(a * Process.pointerSize).readPointer();
      if (asm.isNull()) continue;
      var img = asmImg(asm);
      if (img.isNull()) continue;
      var n = imgCount(img);
      for (var c = 0; c < n; c++) {
        var k = imgClass(img, c);
        if (k.isNull()) continue;
        classCount++;
        var iter = Memory.alloc(8);
        iter.writePointer(ptr(0));
        var f;
        var guard = 0;
        while (!(f = cFields(k, iter)).isNull()) {
          var nm = s(fName(f));
          if (nm && want[nm.toLowerCase()]) {
            var off = -1;
            try { off = fOff(f); } catch (e) {}
            var tn = null;
            try { tn = s(tName(fType(f))); } catch (e) {}
            out.push({
              field: nm,
              klass: (s(cNs(k)) || '') + '.' + (s(cName(k)) || '?'),
              offset: off >>> 0,
              offHex: '0x' + (off >>> 0).toString(16),
              type: tn
            });
          }
          if (++guard > 400) break;
        }
      }
    }
    return { classCount: classCount, hits: out };
  }
};
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument(
        "--fields",
        default="_lifeText,_heroNameText,_leaderNameText,_playerNameText,_damageText,"
        "_ppText,_turnText,_costText,_attackText,_defenseText,_maxLifeText,_titleText",
    )
    args = ap.parse_args()

    names = [x for x in args.fields.split(",") if x]
    dev = frida.get_local_device()
    session = dev.attach(args.pid)
    try:
        script = session.create_script(JS)
        script.load()
        r = script.exports_sync.scan(json.dumps(names))
    finally:
        session.detach()

    if r.get("error"):
        print("错误:", r["error"])
        return 1

    print(f"遍历类 {r['classCount']} 个，命中字段 {len(r['hits'])} 条\n")
    by_klass: dict[str, list[dict]] = {}
    for h in r["hits"]:
        by_klass.setdefault(h["klass"], []).append(h)
    for klass, hs in sorted(by_klass.items()):
        print(f"{klass}")
        for h in hs:
            print(f"    {h['field']:<24} {h['offHex']:<8} {h['type']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
