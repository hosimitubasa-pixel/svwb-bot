import ctypes
from ctypes import wintypes

k32 = ctypes.WinDLL("kernel32", use_last_error=True)
psapi = ctypes.WinDLL("psapi", use_last_error=True)

PID = 34376
k32.OpenProcess.restype = wintypes.HANDLE
h = k32.OpenProcess(0x1F0FFF, False, PID)
print(f"h={h}")

psapi.EnumProcessModulesEx.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.HMODULE),
                                       wintypes.DWORD, ctypes.POINTER(wintypes.DWORD),
                                       wintypes.DWORD]
psapi.GetModuleBaseNameW.argtypes = [wintypes.HANDLE, wintypes.HMODULE, wintypes.LPWSTR, wintypes.DWORD]
psapi.GetModuleInformation.argtypes = [wintypes.HANDLE, wintypes.HMODULE,
                                       ctypes.c_void_p, wintypes.DWORD]

class MODULEINFO(ctypes.Structure):
    _fields_ = [("lpBaseOfDll", ctypes.c_void_p), ("SizeOfImage", wintypes.DWORD),
                ("EntryPoint", ctypes.c_void_p)]

mods = (wintypes.HMODULE * 1024)()
need = wintypes.DWORD()
ok = psapi.EnumProcessModulesEx(h, mods, ctypes.sizeof(mods), ctypes.byref(need), 3)
print(f"枚举 ok={bool(ok)} 模块数={need.value // ctypes.sizeof(wintypes.HMODULE)}")

n = need.value // ctypes.sizeof(wintypes.HMODULE)
for i in range(n):
    mb = ctypes.create_unicode_buffer(260)
    if not psapi.GetModuleBaseNameW(h, mods[i], mb, 260):
        continue
    name = mb.value
    if name.lower() in ("gameassembly.dll",) or name.lower().endswith(".exe"):
        mi = MODULEINFO()
        psapi.GetModuleInformation(h, mods[i], ctypes.byref(mi), ctypes.sizeof(mi))
        print(f"  {name:45s} base=0x{mi.lpBaseOfDll:012X} size=0x{mi.SizeOfImage:X}")

print("\n--- 重试 frida.attach ---")
try:
    import frida
    s = frida.attach(PID)
    print("attach 成功!", s)
    s.detach()
except Exception as e:
    print(f"attach 失败: {type(e).__name__}: {e}")
