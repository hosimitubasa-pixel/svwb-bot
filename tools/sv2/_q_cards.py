import sys

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
import effects as E

cards = E.load_cards()
want = ["过度反应", "智慧光辉", "钢铁的小憩", "玛纳利亚文书官", "森绿的恩惠"]
for c in cards.values():
    nm = c.get("name") or ""
    if any(w in nm for w in want):
        txt = E.clean_text(c.get("text")) or ""
        print(f"[{c['id']}] {nm}  {c.get('cost')}费 {c.get('atk')}/{c.get('life')} "
              f"cls={c.get('cls')} type={c.get('type')}")
        if txt:
            print("    " + txt.replace("\n", "\n    "))
        print()
