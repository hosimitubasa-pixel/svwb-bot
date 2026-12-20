import sys,json,os,tempfile,unittest,importlib,shutil
from pathlib import Path
ROOT=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT/'tools/train/console'))
import roster

class RosterTest(unittest.TestCase):
 def test_change(self):
  old=Path.cwd()
  with tempfile.TemporaryDirectory() as tmp:
   try:
    os.chdir(tmp)
    src=ROOT/'logs/cloud/round-1'
    if not (src/'decks.json').exists():self.skipTest('requires exported requests')
    for path in ['data/cards','native/cardbot-core','requests']:Path(path).mkdir(parents=True)
    for path in ['data/cards/sv-cards.json','native/cardbot-core/Cargo.lock']:shutil.copy(ROOT/path,path)
    for path in ['decks.json','config.json',*roster.read(src/'decks.json')['decks'].values()]:shutil.copy(src/path,path)
    import server
    importlib.reload(server)
    change=server.change_roster
    change('rampage',dict(action='remove',revision='initial'))
    self.assertEqual(len(server.sessions),17)
    for s in server.sessions.values():
     r=roster.read(s.request)
     self.assertEqual(len(r['tasks']),16000)
     self.assertNotIn('rampage',{t['oppId'] for t in r['tasks']})
    key='comboelf'
    cards=roster.read(server.sessions[key].request)['myDeck']['cards']
    counts={c['id']:c['count'] for c in cards}
    def modify(action,key,name):
     return change(key,dict(action=action,revision=server.manifest['revision'],counts=counts,name=name))['selected']
    new=modify('add',key,'新妖')
    self.assertNotEqual(server.sessions[key].status()['snapshot'],server.sessions[new].status()['snapshot'])
    modify('edit',new,'新妖2')
    importlib.reload(server)
    self.assertEqual(server.sessions[new].status()['deck'],'新妖2')
    self.assertIn('新妖2',server.sessions[key].status()['opponents'])
    with self.assertRaises(ValueError):change(key,dict(action='remove',revision='initial'))
    with self.assertRaises(ValueError):roster.cards_for({},'精灵')
    with self.assertRaises(ValueError):roster.cards_for(counts,'皇家')
   finally:
    os.chdir(old)

