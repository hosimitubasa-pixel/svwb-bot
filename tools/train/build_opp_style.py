"""Reproduce opponent style priors from the exact burst-table roster (copies / 3)."""
import csv, json, sys
from pathlib import Path

def score(decks, cards):
    raw = {}
    for deck in decks:
        rows = [cards[k] for k, freq in deck['cards'].items() for _ in range(round(3*freq))]
        if len(rows) != 40:
            raise ValueError(f"invalid deck size {deck['key']}")
        _, cost, atk, damage, turn, heal, draw, ward, removal = zip(*rows)
        raw[deck['key']] = [
            sum(max(0,4-x) for x in cost),
            sum(x*(4-y)/3 for x,y in zip(atk,cost)),
            sum(x*max(0,7-y)/6 for x,y in zip(damage,turn)),
            sum(x*min(1,6/max(y,1)) for x,y in zip(damage,turn)),
            sum(heal),sum(draw),sum(ward),sum(removal)]
    bounds = [(min(col),max(col)) for col in zip(*raw.values())]
    result = {}
    for key,row in raw.items():
        scaled = [(x-lo)/(hi-lo) if hi>lo else .5 for x,(lo,hi) in zip(row,bounds)]
        def mix(values, weights):
            return round(sum(x*w for x,w in zip(values,weights))/100,4)
        result[key] = [mix(scaled[:4],[15,30,35,20]),mix(scaled[4:],[40,25,15,20])]
    return result

if __name__ == '__main__':
    with open('data/opp-style-cards.csv',encoding='utf-8-sig') as file:
        rows = csv.reader(file)
        next(rows)
        cards = {r[0]:list(map(float,r[2:])) for r in rows}
    result = score(json.loads(Path('data/opp-burst-table.json').read_bytes())['decks'],cards)
    target = Path('data/opp-style.json')
    if '--check' in sys.argv:
        if json.loads(target.read_bytes()) != result:
            raise SystemExit('style table differs from roster')
    else:
        target.write_text(json.dumps(result,indent=2)+'\n',encoding='utf8')
