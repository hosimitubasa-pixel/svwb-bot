import sys

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
import effects as E

cards = E.load_cards()
for c in cards.values():
    nm = c.get("name") or ""
    if "召唤真理" in nm or "玛纳利亚魔弹" in nm or "真理" in nm:
        txt = E.clean_text(c.get("text")) or ""
        print(f"[{c['id']}] {nm}  {c.get('cost')}费 {c.get('atk')}/{c.get('life')} "
              f"cls={c.get('cls')} type={c.get('type')}")
        if txt:
            print("    " + txt.replace("\n", "\n    "))
        print()
