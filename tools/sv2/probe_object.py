"""只读：探测任意 IL2CPP 对象——读 klass、类名、全部字段的类型与当前值。

字段值自动解读：托管引用会递归解析出其类名，字符串直接解码，标量给出数值。
一次 attach 完成全部工作。

用法:
    python probe_object.py --pid 11600 --addr 0x01E2E6898280
    python probe_object.py --pid 11600 --addr 0x01E2E6898280 --depth 2
"""
from __future__ import annotations

import argparse
import sys

import frida

JS = r"""
const GA = Process.getModuleByName('GameAssembly.dll');
function fn(n, ret, a) { return new NativeFunction(GA.getExportByName(n), ret, a); }

const getName    = fn('il2cpp_class_get_name', 'pointer', ['pointer']);
const getNs      = fn('il2cpp_class_get_namespace', 'pointer', ['pointer']);
const getParent  = fn('il2cpp_class_get_parent', 'pointer', ['pointer']);
const getFields  = fn('il2cpp_class_get_fields', 'pointer', ['pointer', 'pointer']);
const fName      = fn('il2cpp_field_get_name', 'pointer', ['pointer']);
const fOffset    = fn('il2cpp_field_get_offset', 'uint32', ['pointer']);
const fType      = fn('il2cpp_field_get_type', 'pointer', ['pointer']);
const tName      = fn('il2cpp_type_get_name', 'pointer', ['pointer']);

const LO = '01e000000000';
const HI = '01f000000000';

function cstr(p) {
  if (p.isNull()) return '';
  try { return p.readUtf8String(); } catch (e) { return ''; }
}
function className(k) {
  if (k.isNull()) return null;
  const n = cstr(getName(k));
  const ns = cstr(getNs(k));
  return (ns ? ns + '.' : '') + n;
}
function hex12(v) {
  try {
    let s = v.toString(16);
    while (s.length < 12) s = '0' + s;
    return s;
  } catch (e) { return 'zzzzzzzzzzzz'; }
}
function isPtr(v) {
  const s = hex12(v);
  return s.length === 12 && s >= LO && s < HI;
}
function readManagedString(p) {
  try {
    const len = p.add(0x10).readU32();
    if (len === 0 || len > 2000) return null;
    return p.add(0x14).readUtf16String(len);
  } catch (e) { return null; }
}

rpc.exports = {
  probe: function (addrStr, depth) {
    const obj = ptr(addrStr);
    const klass = obj.readPointer();
    if (klass.isNull()) return { error: 'klass is null' };
    const info = {
      addr: addrStr,
      klass: klass.toString(),
      cls: className(klass),
      parents: [],
      fields: []
    };
    let p = getParent(klass);
    let guard = 0;
    while (!p.isNull() && guard++ < 8) { info.parents.push(className(p)); p = getParent(p); }

    const iter = Memory.alloc(8);
    iter.writePointer(ptr(0));
    let f;
    let guard2 = 0;
    while (guard2++ < 400) {
      try { f = getFields(klass, iter); } catch (e) { break; }
      if (f.isNull()) break;
      const name = cstr(fName(f));
      const off = fOffset(f);
      let tname = '';
      try { tname = cstr(tName(fType(f))); } catch (e) { tname = '?'; }

      const rec = { name: name, off: off, type: tname, raw: null, note: null };

      let size = 8;
      if (/System\.(Int32|UInt32|Single)$/.test(tname)) size = 4;
      else if (/System\.(Int16|UInt16)$/.test(tname)) size = 2;
      else if (/System\.(Byte|SByte|Boolean)$/.test(tname)) size = 1;

      try {
        if (size === 8) {
          const v = obj.add(off).readPointer();
          rec.raw = v.toString();
          if (!v.isNull()) {
            if (isPtr(v)) {
              const sub = v.readPointer();
              const subname = className(sub);
              rec.note = subname ? ('-> ' + subname) : ('-> raw 0x' + sub.toString());
              if (/System\.String$/.test(tname)) {
                const s = readManagedString(v);
                if (s !== null) rec.note = 'STR ' + JSON.stringify(s.substring(0, 120));
              }
            } else {
              const num = v.toUInt32();
              if (num < 0x100000) rec.note = 'int ' + v.toUInt32();
              else rec.note = 'bits 0x' + v.toString();
            }
          }
        } else if (size === 4) {
          const v = obj.add(off).readU32();
          rec.raw = '0x' + v.toString(16);
          rec.note = (tname.indexOf('Single') >= 0) ? String(obj.add(off).readFloat()) : String(v);
        } else if (size === 2) {
          const v = obj.add(off).readU16();
          rec.raw = '0x' + v.toString(16);
          rec.note = String(v);
        } else {
          const v = obj.add(off).readU8();
          rec.raw = '0x' + v.toString(16);
          rec.note = String(v);
        }
      } catch (e) {
        rec.note = 'READ_ERR';
      }
      info.fields.push(rec);
    }
    return info;
  }
};
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--addr", required=True)
    ap.add_argument("--only", help="只显示名字含该子串的字段")
    args = ap.parse_args()

    session = frida.attach(args.pid)
    try:
        script = session.create_script(JS)
        script.on("message", lambda m, d: print(f"[JS] {m}", flush=True))
        script.load()
        info = script.exports_sync.probe(args.addr, 1)
    finally:
        session.detach()

    if info.get("error"):
        print(f"错误: {info['error']}")
        return 1

    print(f"{info['addr']}  {info['cls']}")
    print(f"  klass = {info['klass']}")
    if info["parents"]:
        print(f"  继承: {' <- '.join(info['parents'])}")
    print(f"  字段 {len(info['fields'])} 个\n")

    for f in info["fields"]:
        if args.only and args.only.lower() not in f["name"].lower():
            continue
        off = f"0x{f['off']:03x}"
        line = f"  {off:>7}  {f['name']:<44} {f['type']:<34}"
        if f["note"]:
            line += f"  {f['note']}"
        elif f["raw"]:
            line += f"  {f['raw']}"
        print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
