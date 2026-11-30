"""影之诗2 客户端进程内存工具：附加、模块枚举、区域遍历、字符串扫描。

只读设计：默认只请求 PROCESS_VM_READ | PROCESS_QUERY_INFORMATION。

用途：确认外部读内存链路可用，并在客户端进入对局后定位战斗对象。
无客户端时用 --selftest 验证 API 链路。

用法：
    python tools/sv2/memscan.py --list
    python tools/sv2/memscan.py --selftest
    python tools/sv2/memscan.py --pid 1234 --modules
    python tools/sv2/memscan.py --pid 1234 --find ギルネリーザ --encoding utf16
"""

from __future__ import annotations

import argparse
import ctypes
import ctypes.wintypes as wt
import struct
import sys
from ctypes import byref, sizeof

k32 = ctypes.WinDLL("kernel32", use_last_error=True)

PROCESS_VM_READ = 0x0010
PROCESS_QUERY_INFORMATION = 0x0400
TH32CS_SNAPPROCESS = 0x00000002
TH32CS_SNAPMODULE = 0x00000008
TH32CS_SNAPMODULE32 = 0x00000010
MEM_COMMIT = 0x1000
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value

READABLE_PROTECT = {
    0x02,  # PAGE_READONLY
    0x04,  # PAGE_READWRITE
    0x08,  # PAGE_WRITECOPY
    0x20,  # PAGE_EXECUTE_READ
    0x40,  # PAGE_EXECUTE_READWRITE
    0x80,  # PAGE_EXECUTE_WRITECOPY
}
PROTECT_MASK = 0xFF


class PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wt.DWORD),
        ("cntUsage", wt.DWORD),
        ("th32ProcessID", wt.DWORD),
        ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
        ("th32ModuleID", wt.DWORD),
        ("cntThreads", wt.DWORD),
        ("th32ParentProcessID", wt.DWORD),
        ("pcPriClassBase", ctypes.c_long),
        ("dwFlags", wt.DWORD),
        ("szExeFile", wt.WCHAR * 260),
    ]


class MODULEENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wt.DWORD),
        ("th32ModuleID", wt.DWORD),
        ("th32ProcessID", wt.DWORD),
        ("GlblcntUsage", wt.DWORD),
        ("ProccntUsage", wt.DWORD),
        ("modBaseAddr", ctypes.POINTER(ctypes.c_byte)),
        ("modBaseSize", wt.DWORD),
        ("hModule", wt.HMODULE),
        ("szModule", wt.WCHAR * 256),
        ("szExePath", wt.WCHAR * 260),
    ]


class MBI(ctypes.Structure):
    _fields_ = [
        ("BaseAddress", ctypes.c_ulonglong),
        ("AllocationBase", ctypes.c_ulonglong),
        ("AllocationProtect", wt.DWORD),
        ("__align1", wt.DWORD),
        ("RegionSize", ctypes.c_ulonglong),
        ("State", wt.DWORD),
        ("Protect", wt.DWORD),
        ("Type", wt.DWORD),
        ("__align2", wt.DWORD),
    ]


def list_processes(filter_text: str = "") -> list[tuple[int, str]]:
    snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if snap == INVALID_HANDLE_VALUE or snap is None:
        raise OSError(ctypes.get_last_error(), "CreateToolhelp32Snapshot 失败")
    entry = PROCESSENTRY32W()
    entry.dwSize = sizeof(PROCESSENTRY32W)
    out: list[tuple[int, str]] = []
    try:
        ok = k32.Process32FirstW(snap, byref(entry))
        while ok:
            name = entry.szExeFile
            if not filter_text or filter_text.lower() in name.lower():
                out.append((entry.th32ProcessID, name))
            ok = k32.Process32NextW(snap, byref(entry))
    finally:
        k32.CloseHandle(snap)
    return out


def open_process(pid: int) -> int:
    handle = k32.OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION, False, pid)
    if not handle:
        raise OSError(ctypes.get_last_error(), f"OpenProcess({pid}) 失败")
    return handle


def list_modules(pid: int) -> list[tuple[str, int, int]]:
    snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid)
    if snap == INVALID_HANDLE_VALUE or snap is None:
        raise OSError(ctypes.get_last_error(), "模块快照失败")
    entry = MODULEENTRY32W()
    entry.dwSize = sizeof(MODULEENTRY32W)
    out: list[tuple[str, int, int]] = []
    try:
        ok = k32.Module32FirstW(snap, byref(entry))
        while ok:
            base = ctypes.cast(entry.modBaseAddr, ctypes.c_void_p).value or 0
            out.append((entry.szModule, base, entry.modBaseSize))
            ok = k32.Module32NextW(snap, byref(entry))
    finally:
        k32.CloseHandle(snap)
    return out


def iter_regions(handle: int):
    address = 0
    mbi = MBI()
    limit = 0x7FFFFFFF0000
    while address < limit:
        written = k32.VirtualQueryEx(handle, ctypes.c_void_p(address), byref(mbi), sizeof(mbi))
        if not written:
            break
        base = mbi.BaseAddress
        size = mbi.RegionSize
        if size == 0:
            break
        yield base, size, mbi.State, mbi.Protect
        address = base + size


def read_memory(handle: int, address: int, size: int) -> bytes | None:
    buffer = ctypes.create_string_buffer(size)
    got = ctypes.c_size_t(0)
    ok = k32.ReadProcessMemory(handle, ctypes.c_void_p(address), buffer, size, byref(got))
    if not ok:
        return None
    return buffer.raw[: got.value]


def scan(handle: int, needle: bytes, *, max_hits: int, max_region_mb: int, min_region_kb: int = 4):
    hits: list[int] = []
    scanned_mb = 0.0
    for base, size, state, protect in iter_regions(handle):
        if state != MEM_COMMIT:
            continue
        if (protect & PROTECT_MASK) not in READABLE_PROTECT:
            continue
        if power_guard(protect):
            continue
        size_mb = size / 1024 / 1024
        if size_mb > max_region_mb:
            continue
        if size / 1024 < min_region_kb:
            continue
        chunk = 1 << 20
        offset = 0
        while offset < size:
            take = min(chunk, size - offset)
            data = read_memory(handle, base + offset, take)
            if data:
                scanned_mb += len(data) / 1024 / 1024
                start = 0
                while True:
                    idx = data.find(needle, start)
                    if idx < 0:
                        break
                    hits.append(base + offset + idx)
                    if len(hits) >= max_hits:
                        return hits, scanned_mb
                    start = idx + 1
            offset += take
    return hits, scanned_mb


def power_guard(protect: int) -> bool:
    return bool(protect & 0x100)  # PAGE_GUARD


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--list", nargs="?", const="", default=None, help="列出进程，可带过滤词")
    parser.add_argument("--selftest", action="store_true", help="对本进程自检")
    parser.add_argument("--pid", type=int, default=0)
    parser.add_argument("--modules", action="store_true")
    parser.add_argument("--find", default=None, help="要搜索的字符串")
    parser.add_argument("--refs-to", default=None, help="搜索指向该地址的 8 字节指针（传 hex，如 0x252A924BF30）")
    parser.add_argument("--encoding", choices=("utf16", "utf8"), default="utf16")
    parser.add_argument("--max-hits", type=int, default=8)
    parser.add_argument("--max-region-mb", type=int, default=768)
    args = parser.parse_args()

    if args.list is not None:
        rows = list_processes(args.list)
        print(f"进程 {len(rows)} 个（过滤={args.list or '无'}）")
        for pid, name in rows:
            print(f"  {pid:>7}  {name}")
        return 0

    if args.selftest:
        marker = "sv2-memscan-selftest-marker-9f3c"
        keep = ctypes.create_unicode_buffer(marker)  # 保持存活，确保在堆上
        handle = open_process(ctypes.windll.kernel32.GetCurrentProcessId())
        print(f"自检: 句柄=0x{handle:X}" if handle else "自检: 句柄获取失败")
        modules = list_modules(ctypes.windll.kernel32.GetCurrentProcessId())
        print(f"自检: 模块 {len(modules)} 个，前 3 个 -> " + ", ".join(m[0] for m in modules[:3]))
        regions = list(iter_regions(handle))
        committed = [r for r in regions if r[2] == MEM_COMMIT]
        print(f"自检: 区域 {len(regions)} 个，已提交 {len(committed)} 个")
        needle = marker.encode("utf-16-le")
        hits, scanned = scan(handle, needle, max_hits=4, max_region_mb=args.max_region_mb)
        print(f"自检: 扫描 {scanned:.1f} MB，命中 {len(hits)} 处 -> " + ", ".join(f"0x{h:X}" for h in hits))
        k32.CloseHandle(handle)
        ok = bool(hits) and len(modules) > 0 and len(committed) > 0
        print("自检结果:", "PASS 外部读内存链路可用" if ok else "FAIL")
        return 0 if ok else 1

    if not args.pid:
        print("需要 --pid，或用 --list / --selftest")
        return 1

    handle = open_process(args.pid)
    try:
        if args.modules:
            modules = list_modules(args.pid)
            print(f"PID {args.pid} 模块 {len(modules)} 个")
            for name, base, size in sorted(modules, key=lambda m: -m[2])[:20]:
                print(f"  0x{base:012X}  {size/1024/1024:8.1f} MB  {name}")
        if args.find:
            needle = args.find.encode("utf-16-le" if args.encoding == "utf16" else "utf-8")
            hits, scanned = scan(handle, needle, max_hits=args.max_hits, max_region_mb=args.max_region_mb)
            print(f"搜索 '{args.find}' ({args.encoding}): 扫描 {scanned:.1f} MB, 命中 {len(hits)}")
            for hit in hits:
                print(f"  0x{hit:012X}")
        if args.refs_to:
            target = int(args.refs_to, 16)
            packed = struct.pack("<Q", target)
            hits, scanned = scan(handle, packed, max_hits=args.max_hits, max_region_mb=args.max_region_mb)
            print(f"指向 0x{target:X} 的指针: 扫描 {scanned:.1f} MB, 命中 {len(hits)}")
            for hit in hits:
                print(f"  持有者字段地址 0x{hit:012X}")
    finally:
        k32.CloseHandle(handle)
    return 0


if __name__ == "__main__":
    sys.exit(main())
