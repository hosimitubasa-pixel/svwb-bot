"""只读：一次性 attach，查询多个 klass 指针对应的类名与命名空间。

比逐个调用 frida_classinfo.py 快得多（只付一次 attach 开销）。

用法:
    python frida_classnames.py --pid 11600 --klasses 0x01E0032B5110,0x01E0039385B0
"""
from __future__ import annotations

import argparse
import sys

import frida

JS = r"""
const GA = Process.getModuleByName('GameAssembly.dll');
const getName = new NativeFunction(GA.getExportByName('il2cpp_class_get_name'), 'pointer', ['pointer']);
const getNs   = new NativeFunction(GA.getExportByName('il2cpp_class_get_namespace'), 'pointer', ['pointer']);
const getParent = new NativeFunction(GA.getExportByName('il2cpp_class_get_parent'), 'pointer', ['pointer']);

function readCStr(p) {
  if (p.isNull()) return null;
  try { return p.readUtf8String(); } catch (e) { return null; }
}

rpc.exports = {
  lookup: function (klasses) {
    const out = [];
    for (let i = 0; i < klasses.length; i++) {
      const k = ptr(klasses[i]);
      const rec = { klass: klasses[i], name: null, ns: null, parent: null };
      try {
        rec.name = readCStr(getName(k));
        rec.ns = readCStr(getNs(k));
        const par = getParent(k);
        if (!par.isNull()) rec.parent = readCStr(getName(par));
      } catch (e) {
        rec.error = String(e);
      }
      out.push(rec);
    }
    return out;
  }
};
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--klasses", required=True)
    args = ap.parse_args()

    klasses = [k.strip() for k in args.klasses.split(",") if k.strip()]

    session = frida.attach(args.pid)
    try:
        script = session.create_script(JS)
        script.load()
        rows = script.exports_sync.lookup(klasses)
        for r in rows:
            ns = r.get("ns") or ""
            name = r.get("name") or "<null>"
            parent = r.get("parent") or ""
            full = f"{ns}.{name}" if ns else name
            extra = f"  <- {parent}" if parent else ""
            err = f"  [ERR {r['error']}]" if r.get("error") else ""
            print(f"{r['klass']}  {full}{extra}{err}")
    finally:
        session.detach()
    return 0


if __name__ == "__main__":
    sys.exit(main())
