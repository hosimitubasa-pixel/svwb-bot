import ctypes
import sys
from ctypes import wintypes

k32 = ctypes.WinDLL("kernel32", use_last_error=True)
adv = ctypes.WinDLL("advapi32", use_last_error=True)
ntdll = ctypes.WinDLL("ntdll")

# 当前进程是否管理员
h = wintypes.HANDLE()
adv.OpenProcessToken(k32.GetCurrentProcess(), 0x0008, ctypes.byref(h))  # TOKEN_QUERY
elev = ctypes.c_ulong(0)
adv.GetTokenInformation(h, 20, ctypes.byref(elev), ctypes.sizeof(elev), ctypes.c_ulong(0))
print(f"当前进程已提权(Elevated)= {bool(elev.value)}  (1=管理员)")

PID = 34376
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
ph = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, PID)
print(f"OpenProcess(QUERY_LIMITED) pid={PID} -> {ph}  err={ctypes.get_last_error()}")

# 尝试带 VM_READ 打开
VM_READ = 0x0010
ph2 = k32.OpenProcess(VM_READ | PROCESS_QUERY_LIMITED_INFORMATION, False, PID)
print(f"OpenProcess(VM_READ) -> {ph2}  err={ctypes.get_last_error()}")

# 进程名
buf = ctypes.create_unicode_buffer(512)
size = ctypes.c_ulong(512)
if k32.QueryFullProcessImageNameW(ph or ph2, 0, buf, ctypes.byref(size)):
    print(f"映像: {buf.value}")

# 完整性级别 (需要 PROCESS_QUERY_INFORMATION)
class SID(ctypes.Structure):
    _fields_ = [("Revision", ctypes.c_ubyte), ("SubAuthorityCount", ctypes.c_ubyte),
                ("IdentifierAuthority", ctypes.c_ubyte * 6), ("SubAuthority", ctypes.c_ulong * 15)]

class TOKEN_MANDATORY_LABEL(ctypes.Structure):
    _fields_ = [("Label", ctypes.c_void_p * 2)]

for name, p in (("游戏", ph or ph2), ("本进程", k32.GetCurrentProcess())):
    tok = wintypes.HANDLE()
    if adv.OpenProcessToken(p, 0x0008, ctypes.byref(tok)):
        need = ctypes.c_ulong(0)
        adv.GetTokenInformation(tok, 25, None, 0, ctypes.byref(need))  # TokenIntegrityLevel
        b = ctypes.create_string_buffer(need.value)
        if adv.GetTokenInformation(tok, 25, b, need.value, ctypes.byref(need)):
            sid = ctypes.cast(b, ctypes.POINTER(TOKEN_MANDATORY_LABEL)).contents.Label[0]
            sidp = ctypes.cast(sid, ctypes.POINTER(SID))
            adv.GetSidSubAuthorityCount.restype = ctypes.POINTER(ctypes.c_ubyte)
            cnt = adv.GetSidSubAuthorityCount(sidp).contents.value
            adv.GetSidSubAuthority.restype = ctypes.POINTER(ctypes.c_ulong)
            rid = adv.GetSidSubAuthority(sidp, cnt - 1).contents.value
            lvl = {0x0000: "Untrusted", 0x1000: "Low", 0x2000: "Medium",
                   0x2100: "Medium+", 0x3000: "High(管理员)", 0x4000: "System"}.get(rid, hex(rid))
            print(f"{name} 完整性级别: {lvl}")
        else:
            print(f"{name}: GetTokenInformation 失败 {ctypes.get_last_error()}")
    else:
        print(f"{name}: OpenProcessToken 失败 {ctypes.get_last_error()}")
