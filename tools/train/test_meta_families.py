import json,sys,unittest
from pathlib import Path
ROOT=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT/'tools/train/console'))
from families import identify,recipes

class TestFamilies(unittest.TestCase):
 def test_roster(self):
    db={str(c['id']):c for c in json.loads((ROOT/'data/cards/sv-cards.json').read_bytes())}
    self.assertEqual(len(recipes()),29)
    self.assertEqual(len({v['family'] for v in recipes().values()}),16)
    self.assertNotIn('rampage',recipes())
    seen=set()
    for k,r in recipes().items():
        cards=[dict(db[i],count=n) for i,n in r['counts'].items()]
        self.assertEqual(sum(c['count'] for c in cards),40,k)
        self.assertTrue(all(c['rotation'] and not c['isToken'] and 0<c['count']<=c['deckLimit'] for c in cards),k)
        self.assertEqual(len({c['cls'] for c in cards}-{'中立'}),1,k)
        self.assertEqual(identify(cards)['family'],r['family'],k)
        seen.add(tuple(sorted(r['counts'].items())))
    self.assertEqual(len(seen),29)

 def test_ana_priority(self):
    cards=[dict(id=i,count=n,name=i) for i,n in recipes()['tempoelf']['counts'].items()]
    self.assertEqual(identify(cards)['family'],'诺榭节奏妖')
    cards.append(dict(id=recipes()['comboelf']['core'][0],count=1,name='妖安'))
    self.assertEqual(identify(cards)['family'],'安娜提玛连击妖')
