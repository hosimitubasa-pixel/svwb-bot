"""只读：枚举所有程序集中的类名，按关键字过滤。

一次 attach 遍历全部 assembly -> image -> class，纯元数据读取，不触及托管堆。

用法:
    python frida_list_classes.py --pid 11600 --filter Battle,Duel,Match
    python frida_list_classes.py --pid 11600 --filter Battle --out classes_battle.txt
"""
from __future__ import annotations

import argparse
import sys

import frida

JS = r"""
const GA = Process.getModuleByName('GameAssembly.dll');
const domainGetAssemblies = new NativeFunction(GA.getExportByName('il2cpp_domain_get_assemblies'), 'pointer', ['pointer', 'pointer']);
const assemblyGetImage    = new NativeFunction(GA.getExportByName('il2cpp_assembly_get_image'), 'pointer', ['pointer']);
const imageGetClassCount  = new NativeFunction(GA.getExportByName('il2cpp_image_get_class_count'), 'uint32', ['pointer']);
const imageGetClass       = new NativeFunction(GA.getExportByName('il2cpp_image_get_class'), 'pointer', ['pointer', 'uint32']);
const imageGetName        = new NativeFunction(GA.getExportByName('il2cpp_image_get_name'), 'pointer', ['pointer']);
const classGetName        = new NativeFunction(GA.getExportByName('il2cpp_class_get_name'), 'pointer', ['pointer']);
const classGetNamespace   = new NativeFunction(GA.getExportByName('il2cpp_class_get_namespace'), 'pointer', ['pointer']);
const domainGet           = new NativeFunction(GA.getExportByName('il2cpp_domain_get'), 'pointer', []);

function cstr(p) {
  if (p.isNull()) return '';
  try { return p.readUtf8String(); } catch (e) { return ''; }
}

rpc.exports = {
  list: function (filters) {
    const domain = domainGet();
    const sizePtr = Memory.alloc(4);
    const assemblies = domainGetAssemblies(domain, sizePtr);
    const n = sizePtr.readU32();
    const results = [];
    const stats = [];
    for (let i = 0; i < n; i++) {
      const asm = assemblies.add(i * 8).readPointer();
      let image;
      try { image = assemblyGetImage(asm); } catch (e) { continue; }
      if (image.isNull()) continue;
      const imgName = cstr(imageGetName(image));
      let count = 0;
      try { count = imageGetClassCount(image); } catch (e) { continue; }
      stats.push({ image: imgName, classes: count });
      for (let j = 0; j < count; j++) {
        let k;
        try { k = imageGetClass(image, j); } catch (e) { continue; }
        if (k.isNull()) continue;
        const name = cstr(classGetName(k));
        const ns = cstr(classGetNamespace(k));
        const full = (ns ? ns + '.' : '') + name;
        let hit = filters.length === 0;
        for (let f = 0; f < filters.length; f++) {
          if (full.toLowerCase().indexOf(filters[f].toLowerCase()) >= 0) { hit = true; break; }
        }
        if (hit) {
          results.push({ image: imgName, full: full, klass: k.toString() });
        }
      }
    }
    return { results: results, stats: stats };
  }
};
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--filter", default="", help="逗号分隔的类名子串，空则全部")
    ap.add_argument("--out")
    ap.add_argument("--stats", action="store_true", help="同时打印每个程序集的类数量")
    args = ap.parse_args()

    filters = [f.strip() for f in args.filter.split(",") if f.strip()]

    session = frida.attach(args.pid)
    try:
        script = session.create_script(JS)
        script.load()
        data = script.exports_sync.list(filters)
    finally:
        session.detach()

    results = data.get("results", [])
    stats = data.get("stats", [])

    if args.stats:
        print("--- 程序集类数量 ---")
        for s in sorted(stats, key=lambda x: -x["classes"]):
            print(f"  {s['classes']:6d}  {s['image']}")
        print()

    print(f"匹配 {len(results)} 个类\n")
    lines = []
    for r in sorted(results, key=lambda x: x["full"]):
        line = f"{r['klass']}  {r['full']}   [{r['image']}]"
        lines.append(line)
        print(line)

    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")
        print(f"\n已写入 {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
