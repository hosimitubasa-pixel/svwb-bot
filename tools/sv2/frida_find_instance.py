"""Frida 只读：按类名定位 Il2CppClass，再遍历 GC 堆找其实例并读取字段。

只读：不 hook、不写内存。

用法:
    python frida_find_instance.py --pid 11600 --class Sv2WarchessWorldData
    python frida_find_instance.py --pid 11600 --class Sv2WarchessBattleState --dump
"""
from __future__ import annotations

import argparse
import sys

import frida

JS = r"""
var _klass = null;
var _results = [];
var _cb = null;

rpc.exports = {
  findKlass: function (targetName) {
    var GA = Process.getModuleByName('GameAssembly.dll');
    function fn(n, r, a) { return new NativeFunction(GA.getExportByName(n), r, a); }
    var domainGet   = fn('il2cpp_domain_get', 'pointer', []);
    var asmGet      = fn('il2cpp_domain_get_assemblies', 'pointer', ['pointer', 'pointer']);
    var asmImage    = fn('il2cpp_assembly_get_image', 'pointer', ['pointer']);
    var imgClsCount = fn('il2cpp_image_get_class_count', 'uint32', ['pointer']);
    var imgCls      = fn('il2cpp_image_get_class', 'pointer', ['pointer', 'uint32']);
    var clsName     = fn('il2cpp_class_get_name', 'pointer', ['pointer']);

    function cstr(p) { try { return p.isNull() ? null : p.readUtf8String(); } catch (e) { return null; } }

    var domain = domainGet();
    var sizeBuf = Memory.alloc(4);
    var asms = asmGet(domain, sizeBuf);
    var n = sizeBuf.readU32();
    for (var i = 0; i < n; i++) {
      var asm = asms.add(i * Process.pointerSize).readPointer();
      if (asm.isNull()) continue;
      var img = asmImage(asm);
      if (img.isNull()) continue;
      var cnt = imgClsCount(img);
      for (var j = 0; j < cnt; j++) {
        var k = imgCls(img, j);
        if (k.isNull()) continue;
        if (cstr(clsName(k)) === targetName) { _klass = k; return k.toString(); }
      }
    }
    return null;
  },

  scanHeap: function (maxResults) {
    if (_klass === null) return { error: 'klass not resolved' };
    var GA = Process.getModuleByName('GameAssembly.dll');
    var gcForeach = new NativeFunction(GA.getExportByName('il2cpp_gc_foreach_heap'), 'void', ['pointer', 'pointer']);
    _results = [];
    var klassPtr = _klass;
    var limit = maxResults || 16;
    _cb = new NativeCallback(function (obj, userData) {
      if (_results.length >= limit) return;
      try {
        if (obj.isNull()) return;
        var k = obj.readPointer();
        if (k.equals(klassPtr)) _results.push(obj);
      } catch (e) {}
    }, 'void', ['pointer', 'pointer']);
    gcForeach(_cb, ptr(0));
    return { count: _results.length, addrs: _results.map(function (p) { return p.toString(); }) };
  },

  readFields: function (objAddr, offsets) {
    var obj = ptr(objAddr);
    var out = {};
    for (var i = 0; i < offsets.length; i++) {
      var o = offsets[i];
      try { out[o.label] = obj.add(o.off).readS32(); } catch (e) { out[o.label] = null; }
    }
    return out;
  },

  readPtr: function (objAddr, off) {
    try { return ptr(objAddr).add(off).readPointer().toString(); } catch (e) { return null; }
  },

  readArray: function (arrAddr, maxItems) {
    var a = ptr(arrAddr);
    var out = { addr: a.toString(), items: [] };
    try {
      var length = a.add(0x18).readU32();
      out.length = length;
      var n = Math.min(length, maxItems || 8);
      for (var i = 0; i < n; i++) {
        var elem = a.add(0x20 + i * 8).readPointer();
        out.items.push(elem.toString());
      }
    } catch (e) { out.error = e.message; }
    return out;
  }
};
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--class", dest="cls", required=True)
    ap.add_argument("--max", type=int, default=8)
    args = ap.parse_args()

    dev = frida.get_local_device()
    session = dev.attach(args.pid)
    try:
        script = session.create_script(JS)
        script.load()
        klass = script.exports_sync.find_klass(args.cls)
        print(f"klass {args.cls} = {klass}")
        if not klass:
            return 1
        res = script.exports_sync.scan_heap(args.max)
        print(f"堆中实例数: {res.get('count', 0)}")
        for a in res.get("addrs", []):
            print("  " + a)
    finally:
        session.detach()
    return 0


if __name__ == "__main__":
    sys.exit(main())
