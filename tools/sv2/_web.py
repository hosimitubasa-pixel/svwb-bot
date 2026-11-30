"""抓外部 Tier 表并剥成纯文本，找出 Tier 结构所在行。"""
import re
import sys
import urllib.request

URL = sys.argv[1] if len(sys.argv) > 1 else "https://game8.jp/shadowverse-beyond/780976"
PAT = sys.argv[2] if len(sys.argv) > 2 else r"tier|ティア|T1\b|T2\b|T3\b"

req = urllib.request.Request(URL, headers={
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    "Accept-Language": "ja,en;q=0.8",
})
raw = urllib.request.urlopen(req, timeout=25).read().decode("utf-8", "ignore")
print(f"html {len(raw)} 字符")

txt = re.sub(r"<script.*?</script>", " ", raw, flags=re.S)
txt = re.sub(r"<style.*?</style>", " ", txt, flags=re.S)
txt = re.sub(r"<br\s*/?>", "\n", txt)
txt = re.sub(r"</(?:td|th|tr|li|h\d|p|div)>", "\n", txt)
txt = re.sub(r"<[^>]+>", " ", txt)
txt = re.sub(r"[ \t]+", " ", txt)
lines = [ln.strip() for ln in txt.split("\n") if ln.strip()]

hits = [i for i, ln in enumerate(lines) if re.search(PAT, ln, re.I)]
print(f"行数 {len(lines)}，命中 {len(hits)} 行")

if len(sys.argv) > 3 and sys.argv[2].isdigit():
    a, b = int(sys.argv[2]), int(sys.argv[3])
    for j in range(a, min(b, len(lines))):
        print(f"{j:>5} {lines[j][:130]}")
    sys.exit()

for i in hits[:25]:
    lo, hi = max(0, i - 1), min(len(lines), i + 3)
    print("---")
    for j in range(lo, hi):
        print(f"{j:>5} {lines[j][:130]}")
