import ctypes
from ctypes import wintypes

k32 = ctypes.WinDLL("kernel32", use_last_error=True)
PID = 34376
k32.OpenProcess.restype = wintypes.HANDLE
k32.VirtualAllocEx.restype = ctypes.c_void_p
k32.VirtualAllocEx.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_size_t,
                               wintypes.DWORD, wintypes.DWORD]
k32.VirtualFreeEx.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_size_t, wintypes.DWORD]

h = k32.OpenProcess(0x1F0FFF, False, PID)
print(f"句柄={h}")
MEM_COMMIT_RESERVE = 0x3000
for name, prot in [("PAGE_READWRITE", 0x04), ("PAGE_EXECUTE_READWRITE", 0x40),
                   ("PAGE_EXECUTE_READ", 0x20), ("PAGE_EXECUTE_WRITECOPY", 0x80)]:
    p = k32.VirtualAllocEx(h, None, 0x1000, MEM_COMMIT_RESERVE, prot)
    err = ctypes.get_last_error()
    status = f"成功 0x{p:X}" if p else f"失败 err={err}"
    print(f"  {name:24s} -> {status}")
    if p:
        k32.VirtualFreeEx(h, ctypes.c_void_p(p), 0, 0x8000)

# 进程缓解策略
k32.GetProcessMitigationPolicy.argtypes = [wintypes.HANDLE, ctypes.c_int,
                                           ctypes.c_void_p, ctypes.c_size_t]
# 0=ControlFlowGuard 2=DynamicCode 4=StrictHandle ... 用 2 (ProcessDynamicCodePolicy)
buf = ctypes.create_string_buffer(8)
for pid_, label in [(0, "DEP"), (1, "SEHOP"), (2, "DynamicCode"), (3, "ExtensionPoint"),
                    (4, "StrictHandle"), (9, "Signature")]:
    ok = k32.GetProcessMitigationPolicy(h, pid_, buf, 8)
    if ok:
        print(f"  Mitigation[{label}] = {bytes(buf[:8]).hex()}")
    else:
        print(f"  Mitigation[{label}] 查询失败 err={ctypes.get_last_error()}")
