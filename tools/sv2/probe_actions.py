"""只读探测 BattleRootMpo 里的合法行动集合（CanPlayCards / AttackTargetsMap 等）。

目的：确定 HashSet<BattleCardUniqueId> 与 IReadOnlyDictionary 的真实字段布局，
不靠猜测——逐个 dump 指针窗口并检测 Array 对象。
"""
from __future__ import annotations

import sys

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
import read_battle_state as R  # noqa: E402

MODEL = 0x01E2EB8038C0

FIELDS = [
    ("CanPlayCards", 0x20),
    ("CanAttackLeaderCards", 0x28),
    ("CanAttackFieldCards", 0x30),
    ("AttackTargetsMap", 0x38),
    ("CanEvolveCards", 0x40),
    ("CanSuperEvolveCards", 0x48),
    ("UsageEPMap", 0x50),
    ("SelectSkillMap", 0x58),
    ("SelectFusionMap", 0x60),
    ("CanEnhancePlayCards", 0x68),
    ("CanActivationFieldCards", 0x70),
    ("CanModeSkillCards", 0x78),
    ("CanAcceleratePlayCards", 0x88),
    ("CanCrystalPlayCards", 0x90),
    ("CanFusionCards", 0x98),
    ("SkillEffectYellowCards", 0xA0),
    ("AttackedCards", 0xB0),
]


def looks_ptr(v: int) -> bool:
    return 0x1_0000_0000 <= v <= 0x7FFF_FFFF_FFFF


def main() -> int:
    pid = int(sys.argv[1]) if len(sys.argv) > 1 else 11600
    mem = R.Mem(pid)
    try:
        rx = mem.ptr(MODEL + R.OFF_MODEL_ROOT)
        root = mem.ptr(rx + R.OFF_RXPROP_VALUE)
        print(f"root = {R.hx(root)}\n")

        for name, off in FIELDS:
            p = mem.ptr(root + off)
            if not p:
                print(f"{name:<26} @+{off:#04x}  <null>")
                continue
            k = mem.ptr(p)
            print(f"{name:<26} @+{off:#04x}  obj={R.hx(p)} klass={R.hx(k)}")
            raw = mem.raw(p, 0x48)
            if raw is None:
                print("      <unreadable>")
                continue
            for i in range(0, 0x40, 8):
                v = int.from_bytes(raw[i:i + 8], "little")
                tag = ""
                if looks_ptr(v):
                    kk = mem.ptr(v)
                    if looks_ptr(kk):
                        ln = mem.u32(v + 0x18) if mem.raw(v + 0x18, 4) else 0
                        tag = f"  klass={R.hx(kk)} +0x18={ln}"
                print(f"      +{i:#04x}: {R.hx(v):>14}{tag}")
            print()
    finally:
        mem.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
