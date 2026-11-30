"""列出所有可见顶层窗口 + 哪些进程加载了 GameAssembly.dll（Unity IL2CPP 金标准）。"""
import ctypes
from ctypes import wintypes

u32 = ctypes.WinDLL("user32", use_last_error=True)
k32 = ctypes.WinDLL("kernel32", use_last_error=True)
psapi = ctypes.WinDLL("psapi", use_last_error=True)

EnumWindows = u32.EnumWindows
EnumWindowsProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

u32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
u32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
u32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
u32.IsWindowVisible.argtypes = [wintypes.HWND]
u32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
u32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]

rows = []


def cb(hwnd, _lp):
    if not u32.IsWindowVisible(hwnd):
        return True
    n = u32.GetWindowTextLengthW(hwnd)
    buf = ctypes.create_unicode_buffer(n + 2)
    u32.GetWindowTextW(hwnd, buf, n + 2)
    cls = ctypes.create_unicode_buffer(256)
    u32.GetClassNameW(hwnd, cls, 256)
    pid = wintypes.DWORD()
    u32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    r = wintypes.RECT()
    u32.GetWindowRect(hwnd, ctypes.byref(r))
    rows.append({
        "hwnd": f"0x{hwnd:X}", "pid": pid.value, "cls": cls.value,
        "title": buf.value, "rect": (r.left, r.top, r.right, r.bottom),
        "w": r.right - r.left, "h": r.bottom - r.top,
    })
    return True


EnumWindows(EnumWindowsProc(cb), 0)

print("=== 可见顶层窗口（宽度 >= 400）")
for r in sorted(rows, key=lambda x: -x["w"] * x["h"]):
    if r["w"] < 400:
        continue
    t = r["title"] or "(无标题)"
    print(f'{r["hwnd"]:>12} pid={r["pid"]:<6} {r["w"]}x{r["h"]:<5} '
          f'@{r["rect"][0]},{r["rect"][1]}  [{r["cls"][:28]}] {t[:46]}')

print("\n=== 加载了 GameAssembly.dll 的进程")
PROCESS_QUERY_INFORMATION = 0x0400
PROCESS_VM_READ = 0x0010
k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
k32.OpenProcess.restype = wintypes.HANDLE
k32.CloseHandle.argtypes = [wintypes.HANDLE]
psapi.EnumProcessModules.argtypes = [
    wintypes.HANDLE, ctypes.POINTER(wintypes.HMODULE), wintypes.DWORD,
    ctypes.POINTER(wintypes.DWORD)]
psapi.GetModuleBaseNameW.argtypes = [
    wintypes.HANDLE, wintypes.HMODULE, wintypes.LPWSTR, wintypes.DWORD]

TH32CS_SNAPPROCESS = 0x00000002


class PE32(ctypes.Structure):
    _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD),
                ("th32ProcessID", wintypes.DWORD),
                ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
                ("th32ModuleID", wintypes.DWORD), ("cntThreads", wintypes.DWORD),
                ("th32ParentProcessID", wintypes.DWORD),
                ("pcPriClassBase", ctypes.c_long), ("dwFlags", wintypes.DWORD),
                ("szExeFile", ctypes.c_wchar * 260)]


k32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
k32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PE32)]
k32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PE32)]

snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
pe = PE32()
pe.dwSize = ctypes.sizeof(PE32)
found = []
if k32.Process32FirstW(snap, ctypes.byref(pe)):
    while True:
        pid, name = pe.th32ProcessID, pe.szExeFile
        h = k32.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, False, pid)
        if h:
            mods = (wintypes.HMODULE * 512)()
            need = wintypes.DWORD()
            if psapi.EnumProcessModules(h, mods, ctypes.sizeof(mods), ctypes.byref(need)):
                for i in range(min(need.value // ctypes.sizeof(wintypes.HMODULE), 512)):
                    nb = ctypes.create_unicode_buffer(260)
                    psapi.GetModuleBaseNameW(h, mods[i], nb, 260)
                    if nb.value.lower() == "gameassembly.dll":
                        found.append((pid, name))
                        break
            k32.CloseHandle(h)
        if not k32.Process32NextW(snap, ctypes.byref(pe)):
            break
k32.CloseHandle(snap)
for pid, name in found:
    print(f"  pid={pid:<6} {name}")
if not found:
    print("  （无 — 当前没有 Windows 原生 Unity IL2CPP 游戏在跑）")
