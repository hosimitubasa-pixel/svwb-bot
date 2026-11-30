"""按对局样本量排出本地卡组库的梯度，并按职业汇总。"""
import json
import sys
from collections import defaultdict

IDX = r"E:\dswork\cardbot\data\decks\_index.json"
idx = json.load(open(IDX, encoding="utf-8"))

idx.sort(key=lambda d: -(d.get("sampleDecks") or 0))
total = sum(d.get("sampleDecks") or 0 for d in idx)

print(f"卡组 {len(idx)} 套，样本合计 {total} 局\n")
print(f"{'#':>3} {'卡组':<28}{'职业':<7}{'样本':>5}{'占比':>7}  招牌卡")
for i, d in enumerate(idx[:22], 1):
    share = (d.get("sampleDecks") or 0) / total * 100
    sig = " / ".join((d.get("signature") or [])[:3])
    print(f"{i:>3} {str(d.get('archetype'))[:26]:<28}{d.get('class'):<7}"
          f"{d.get('sampleDecks'):>5}{share:>6.1f}%  {sig}")

print("\n=== 职业汇总 ===")
agg = defaultdict(lambda: [0, 0.0, []])
for d in idx:
    a = agg[d["class"]]
    a[0] += 1
    a[1] += d.get("sampleDecks") or 0
    a[2].append(d)
print(f"{'职业':<8}{'卡组数':>6}{'样本':>7}{'占比':>8}   最热门")
for cls, (n, s, ds) in sorted(agg.items(), key=lambda kv: -kv[1][1]):
    top = ds[0].get("archetype") if ds else ""
    print(f"{cls:<8}{n:>6}{s:>7}{s / total * 100:>7.1f}%   {str(top)[:24]}")

# 每职业前 3 套，供后续 key 卡抽取
print("\n=== 各职业样本量前 3 ===")
for cls, (n, s, ds) in sorted(agg.items(), key=lambda kv: -kv[1][1]):
    ds.sort(key=lambda d: -(d.get("sampleDecks") or 0))
    names = [f"{d['archetype']}({d['sampleDecks']})" for d in ds[:3]]
    print(f"{cls}: " + " | ".join(names))
