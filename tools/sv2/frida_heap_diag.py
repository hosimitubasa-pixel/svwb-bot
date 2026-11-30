"""Frida 只读诊断：遍历 GC 堆，统计 klass 分布并反查类名。

回答两个问题：
1. 堆遍历机制是否真的读到对象头 klass？
2. 目标类（如 Wizard2.View.Text / Sv2WarchessWorldData）当前是否有存活实例？

用法:
    python frida_heap_diag.py --pid 11600
    python frida_heap_diag.py --pid 11600 --watch 0x01E008532930,0x01E0E1BF3A80
"""
from __future__ import annotations

import argparse
import sys

import frida

JS = r"""
var _cnt = null;
var _total = 0;
var _cb = null;

rpc.exports = {
  scan: function (watchList, topN) {
    var GA = Process.getModuleByName('GameAssembly.dll');
    function fn(n, r, a) { return new NativeFunction(GA.getExportByName(n), r, a); }
    var gcForeach = fn('il2cpp_gc_foreach_heap', 'void', ['pointer', 'pointer']);
    var clsName = fn('il2cpp_class_get_name', 'pointer', ['pointer']);
    var clsNs = fn('il2cpp_class_get_namespace', 'pointer', ['pointer']);

    function cstr(p) { try { return p.isNull() ? null : p.readUtf8String(); } catch (e) { return null; } }

    _cnt = {};
    _total = 0;
    _cb = new NativeCallback(function (obj, userData) {
      _total++;
      try {
        if (obj.isNull()) return;
        var k = obj.readPointer();
        if (k.isNull()) return;
        var s = k.toString();
        _cnt[s] = (_cnt[s] || 0) + 1;
      } catch (e) {}
    }, 'void', ['pointer', 'pointer']);

    gcForeach(_cb, ptr(0));

    var entries = Object.keys(_cnt).map(function (k) { return { klass: k, count: _cnt[k] }; });
    entries.sort(function (a, b) { return b.count - a.count; });

    var top = entries.slice(0, topN || 15).map(function (e) {
      var name = null, ns = null;
      try {
        var kp = ptr(e.klass);
        name = cstr(clsName(kp));
        ns = cstr(clsNs(kp));
      } catch (err) {}
      return { klass: e.klass, count: e.count, name: (ns ? ns + '.' : '') + (name || '?') };
    });

    var watch = {};
    if (watchList) {
      watchList.forEach(function (w) {
        var key = ptr(w).toString().toLowerCase();
        var found = null;
        for (var i = 0; i < entries.length; i++) {
          if (entries[i].klass.toLowerCase() === key) { found = entries[i].count; break; }
        }
        var nm = null;
        try { nm = cstr(clsName(ptr(w))); } catch (err) {}
        watch[w] = { count: found === null ? 0 : found, name: nm };
      });
    }

    return { total: _total, uniqueKlasses: entries.length, top: top, watch: watch };
  }
};
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--watch", default="0x01E008532930")
    ap.add_argument("--top", type=int, default=15)
    args = ap.parse_args()

    watch = [w.strip() for w in args.watch.split(",") if w.strip()]

    dev = frida.get_local_device()
    session = dev.attach(args.pid)
    try:
        script = session.create_script(JS)
        script.load()
        r = script.exports_sync.scan(watch, args.top)
    finally:
        session.detach()

    print(f"堆对象总数: {r['total']}   不同 klass 数: {r['uniqueKlasses']}")
    print("\n== Top klass ==")
    for t in r["top"]:
        print(f"  {t['count']:7d}  {t['klass']}  {t['name']}")
    print("\n== Watch ==")
    for k, v in r["watch"].items():
        print(f"  {k}  count={v['count']}  name={v['name']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
