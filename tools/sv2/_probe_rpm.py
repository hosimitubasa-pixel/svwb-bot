import ctypes
from ctypes import wintypes

k32 = ctypes.WinDLL("kernel32", use_last_error=True)
psapi = ctypes.WinDLL("psapi", use_last_error=True)

PID = 34376
k32.GetCurrentProcess.restype = wintypes.HANDLE
k32.OpenProcess.restype = wintypes.HANDLE
k32.VirtualAllocEx.restype = ctypes.c_void_p
k32.VirtualAllocEx.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_size_t,
                               wintypes.DWORD, wintypes.DWORD]
k32.VirtualFreeEx.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_size_t, wintypes.DWORD]
k32.ReadProcessMemory.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_void_p,
                                  ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t)]

h = k32.OpenProcess(0x1F0FFF, False, PID)  # 全权限
if not h:
    h = k32.OpenProcess(0x0418, False, PID)  # VM_READ|VM_WRITE|VM_OPERATION|QUERY
print(f"OpenProcess 全权限 -> {h} err={ctypes.get_last_error()}")

if h:
    # 1) 分配测试（只分配+释放，不写入）
    p = k32.VirtualAllocEx(h, None, 0x1000, 0x3000, 0x04)  # MEM_COMMIT|RESERVE, PAGE_READWRITE
    err = ctypes.get_last_error()
    print(f"VirtualAllocEx -> {p} err={err}")
    if p:
        print("  释放:", k32.VirtualFreeEx(h, p, 0, 0x8000))
    else:
        print(f"  err={err} = {'ACCESS_DENIED' if err == 5 else err}")

    # 2) 读模块列表，拿 GameAssembly.dll 基址
    psapi.EnumProcessModulesEx.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.HMODULE),
                                           wintypes.DWORD, ctypes.POINTER(wintypes.DWORD),
                                           wintypes.DWORD]
    mods = (wintypes.HMODULE * 1024)()
    need = wintypes.DWORD()
    if psapi.EnumProcessModulesEx(h, mods, ctypes.sizeof(mods), ctypes.byref(need), 3):
        n = need.value // ctypes.sizeof(wintypes.HMODULE)
        print(f"模块数 {n}")
        for i in range(n):
            mb = (ctypes.c_char * 260)()
            psapi.GetModuleBaseNameA(h, mods[i], mb, 260)
            name = mb.value.decode(errors="ignore")
            if "GameAssembly" in name or name.lower().endswith(".exe"):
                base = ctypes.cast(mods[i], ctypes.c_void_p).value
                print(f"  {name}  base=0x{base:X}")
    else:
        print("EnumProcessModulesEx 失败", ctypes.get_last_error())

    # 3) 读测试：读游戏映像首 64 字节（PE 头，只读）
    buf = ctypes.create_string_buffer(64)
    got = ctypes.c_size_t()
    ok = k32.ReadProcessMemory(h, ctypes.c_void_p(0x140000000), buf, 64, ctypes.byref(got))
    print(f"ReadProcessMemory(0x140000000) ok={bool(ok)} got={got.value} err={ctypes.get_last_error()}")
