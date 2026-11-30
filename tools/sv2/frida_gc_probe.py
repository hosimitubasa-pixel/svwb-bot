"""Frida 只读：验证 GC 遍历机制是否可用。

对已知必有实例的类（Wizard2.View.Text, klass 0x01E008532930）
分别测试 il2cpp_gc_foreach_heap 与 il2cpp_gchandle_foreach_get_target。

用法:
    python frida_gc_probe.py --pid 11600 --klass 0x01E008532930
"""
from __future__ import annotations

import argparse
import sys

import frida

JS = r"""
var _hits = [];
var _cbHeap = null;
var _cbHandle = null;

rpc.exports = {
  foreachHeap: function (klassAddr, maxResults) {
    var GA = Process.getModuleByName('GameAssembly.dll');
    var f = new NativeFunction(GA.getExportByName('il2cpp_gc_foreach_heap'), 'void', ['pointer', 'pointer']);
    var kp = ptr(klassAddr);
    var limit = maxResults || 4;
    _hits = [];
    var visited = 0;
    _cbHeap = new NativeCallback(function (obj, userData) {
      visited++;
      if (_hits.length >= limit) return;
      try {
        if (obj.isNull()) return;
        if (obj.readPointer().equals(kp)) _hits.push(obj.toString());
      } catch (e) {}
    }, 'void', ['pointer', 'pointer']);
    try {
      f(_cbHeap, ptr(0));
      return { ok: true, visited: visited, hits: _hits };
    } catch (e) {
      return { ok: false, error: e.message, visited: visited, hits: _hits };
    }
  },

  foreachGCHandle: function (klassAddr, maxResults) {
    var GA = Process.getModuleByName('GameAssembly.dll');
    var f = new NativeFunction(GA.getExportByName('il2cpp_gchandle_foreach_get_target'), 'void', ['pointer', 'pointer']);
    var kp = ptr(klassAddr);
    var limit = maxResults || 4;
    _hits = [];
    var visited = 0;
    _cbHandle = new NativeCallback(function (target, userData) {
      visited++;
      if (_hits.length >= limit) return;
      try {
        if (target.isNull()) return;
        if (target.readPointer().equals(kp)) _hits.push(target.toString());
      } catch (e) {}
    }, 'void', ['pointer', 'pointer']);
    try {
      f(_cbHandle, ptr(0));
      return { ok: true, visited: visited, hits: _hits };
    } catch (e) {
      return { ok: false, error: e.message, visited: visited, hits: _hits };
    }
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
        print(f"klass = {args.klass}")

        r1 = script.exports_sync.foreach_heap(args.klass, 4)
        print(f"\n[foreach_heap] ok={r1.get('ok')} visited={r1.get('visited')} hits={len(r1.get('hits', []))}")
        for h in r1.get("hits", []):
            print("   " + h)
        if not r1.get("ok"):
            print("   error: " + str(r1.get("error")))

        r2 = script.exports_sync.foreach_gc_handle(args.klass, 4)
        print(f"\n[foreach_gchandle] ok={r2.get('ok')} visited={r2.get('visited')} hits={len(r2.get('hits', []))}")
        for h in r2.get("hits", []):
            print("   " + h)
        if not r2.get("ok"):
            print("   error: " + str(r2.get("error")))
    finally:
        session.detach()
    return 0


if __name__ == "__main__":
    sys.exit(main())
