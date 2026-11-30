"""Frida 只读验证：确认候选对象是否是 Sv2WarchessWorldData，并读取其战斗字段。

用法:
    python frida_world.py --pid 11600 --addr 0x01E2E70B0000
"""
from __future__ import annotations

import argparse
import sys

import frida

JS = r"""
rpc.exports = {
  probe: function (objAddrStr) {
    var GA = Process.getModuleByName('GameAssembly.dll');
    function fn(n, r, a) { return new NativeFunction(GA.getExportByName(n), r, a); }
    var domainGet     = fn('il2cpp_domain_get', 'pointer', []);
    var asmOpen       = fn('il2cpp_domain_assembly_open', 'pointer', ['pointer', 'pointer']);
    var asmImage      = fn('il2cpp_assembly_get_image', 'pointer', ['pointer']);
    var classFromName = fn('il2cpp_class_from_name', 'pointer', ['pointer', 'pointer', 'pointer']);
    var clsName       = fn('il2cpp_class_get_name', 'pointer', ['pointer']);
    var clsNs         = fn('il2cpp_class_get_namespace', 'pointer', ['pointer']);

    function cstr(p) { try { return p.isNull() ? null : p.readUtf8String(); } catch (e) { return null; } }
    function findClass(asmName, ns, name) {
      var asm = asmOpen(domainGet(), Memory.allocUtf8String(asmName));
      if (asm.isNull()) return null;
      var img = asmImage(asm);
      if (img.isNull()) return null;
      var k = classFromName(img, Memory.allocUtf8String(ns), Memory.allocUtf8String(name));
      return k.isNull() ? null : k;
    }

    var out = { found: {}, target: {} };
    var candidates = [
      ['Sv2Warchess', 'Sv2WarchessWorldData'],
      ['Sv2Warchess', 'Sv2WarchessWorld'],
    ];
    for (var i = 0; i < candidates.length; i++) {
      var k = findClass('Assembly-CSharp', candidates[i][0], candidates[i][1]);
      out.found[candidates[i][1]] = k ? k.toString() : null;
    }

    var obj = ptr(objAddrStr);
    var klassPtr = obj.readPointer();
    out.target = {
      addr: obj.toString(),
      klass: klassPtr.toString(),
      isWorldData: out.found['Sv2WarchessWorldData'] === klassPtr.toString(),
      isWorld: out.found['Sv2WarchessWorld'] === klassPtr.toString(),
    };

    if (out.target.isWorldData) {
      function u32(off) { return obj.add(off).readU32(); }
      function s32(off) { return obj.add(off).readS32(); }
      function bool(off) { return obj.add(off).readU8(); }
      out.target.fields = {
        CurRound: s32(0x78),
        MaxRound: s32(0x7c),
        CurPoint: s32(0x80),
        MaxPoint: s32(0x84),
        CanEvolveRound: bool(0x88),
        EvolvePoint: s32(0x8c),
        MaxEvolvePoint: s32(0x90),
        NeedShowEvolve: bool(0x94),
        IsWin: bool(0x95),
        LeftCntDown: s32(0x70),
        TotalCntDown: s32(0x74),
        IsBattleDataInited: bool(0x28),
        IsBattleRoundFinish: bool(0x29),
        IsRoundEnd: bool(0x108),
      };
      out.target.players = obj.add(0x40).readPointer().toString();
      out.target.battleField = obj.add(0x98).readPointer().toString();
      out.target.combatEvents = obj.add(0xa0).readPointer().toString();
    }
    return out;
  }
};
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--addr", required=True)
    args = ap.parse_args()

    dev = frida.get_local_device()
    session = dev.attach(args.pid)
    try:
        script = session.create_script(JS)
        script.load()
        result = script.exports_sync.probe(args.addr)
    finally:
        session.detach()

    print("== 类定位 ==")
    for k, v in result["found"].items():
        print(f"  {k}: {v}")
    print("\n== 目标对象 ==")
    for k, v in result["target"].items():
        if k == "fields":
            print("  fields:")
            for fk, fv in v.items():
                print(f"    {fk} = {fv}")
        elif k == "players":
            print(f"  CachedBattlePlayers = {v}")
        else:
            print(f"  {k} = {v}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
