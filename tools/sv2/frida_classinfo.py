"""Frida 只读：由 klass 指针反查类名与字段布局。

用法:
    python frida_classinfo.py --pid 11600 --klass 0x01E008532930
"""
from __future__ import annotations

import argparse
import sys

import frida

JS = r"""
rpc.exports = {
  classOf: function (klassAddr) {
    var GA = Process.getModuleByName('GameAssembly.dll');
    function fn(n, r, a) { return new NativeFunction(GA.getExportByName(n), r, a); }
    var clsName   = fn('il2cpp_class_get_name', 'pointer', ['pointer']);
    var clsNs     = fn('il2cpp_class_get_namespace', 'pointer', ['pointer']);
    var clsFields = fn('il2cpp_class_get_fields', 'pointer', ['pointer', 'pointer']);
    var clsParent = fn('il2cpp_class_get_parent', 'pointer', ['pointer']);
    var fldName   = fn('il2cpp_field_get_name', 'pointer', ['pointer']);
    var fldOffset = fn('il2cpp_field_get_offset', 'int32', ['pointer']);

    function cstr(p) { try { return p.isNull() ? null : p.readUtf8String(); } catch (e) { return null; } }
    function nameOf(k) { return k.isNull() ? null : cstr(clsName(k)); }

    var k = ptr(klassAddr);
    var fields = [];
    var iter = Memory.alloc(8);
    iter.writePointer(ptr(0));
    var f;
    var guard = 0;
    while (!(f = clsFields(k, iter)).isNull()) {
      var off = -1;
      try { off = fldOffset(f); } catch (e) {}
      fields.push({ name: cstr(fldName(f)) || '?', offset: off >>> 0, offHex: '0x' + (off >>> 0).toString(16) });
      if (++guard > 300) break;
    }

    var chain = [];
    var p = k;
    for (var d = 0; d < 6; d++) {
      p = clsParent(p);
      if (p.isNull()) break;
      chain.push(cstr(clsNs(p)) + '.' + cstr(clsName(p)));
    }

    return {
      name: nameOf(k),
      ns: cstr(clsNs(k)),
      parentChain: chain,
      fieldCount: fields.length,
      fields: fields
    };
  }
};
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--klass", required=True)
    args = ap.parse_args()

    dev = frida.get_local_device()
    session = dev.attach(args.pid)
    try:
        script = session.create_script(JS)
        script.load()
        r = script.exports_sync.class_of(args.klass)
    finally:
        session.detach()

    print(f"klass {args.klass}")
    print(f"  类名: {r['ns']}.{r['name']}")
    print(f"  继承链: {' <- '.join(r['parentChain']) or '(none)'}")
    print(f"  字段数: {r['fieldCount']}")
    for f in r["fields"]:
        print(f"    {f['name']:50s} {f['offHex']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
