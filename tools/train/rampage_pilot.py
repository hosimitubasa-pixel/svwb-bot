from style95_ab import req, run, env, base, read, make_tasks, Path, json, gzip
from audit_rampage import audit
from collections import Counter
env['RAYON_NUM_THREADS']='6'
dest=Path('logs/traces/style95-261219/rampage')
dest.mkdir(parents=True,exist_ok=True)
db={str(x['id']):x['name'] for x in read(Path('data/cards/sv-cards.json'))}
def translate(x):
 if isinstance(x,dict):return {k:translate(v) for k,v in x.items()}
 if isinstance(x,list):return [translate(v) for v in x]
 return db.get(str(x),x)
for variant in ('original','draw'):
 r=req('rampage')
 if variant=='draw':
  cards=r['myDeck']['cards']
  cards[:]=[x for x in cards if x['name'] not in ('尽小花·伊鞠','黑暗次元')]
  cards.append(dict(next(c for c in req('comboelf')['myDeck']['cards'] if c['name']=='大游戏世界'),count=3))
  assert sum(c['count'] for c in cards)==40
 for v in [r['myDecider']]+r['oppDeciders']:
  v['useTurnCache']=True
  v['teOpts']['nodeCap']=1000
 tasks=make_tasks(r,20,187000000)
 r['captureDecisions']=True
 counts=Counter()
 for start in range(0,len(tasks),34):
  path=dest/f'{variant}{start}.json.gz'
  if not path.exists():
   r['tasks']=tasks[start:start+34]
   rows=run('eval_matches_batch',base/'config.json',r)['results']
   assert len(rows)==34 and all(not b['rejects'] and not b['deciderErrors'] for b in rows)
   for b,t in zip(rows,r['tasks']):
    assert b['gameIdx']==t['gameIdx']
    b['seed']=t['seed']
   rows=translate(rows)
   with gzip.open(path,'wb',compresslevel=1) as f:f.write(json.dumps(rows,ensure_ascii=False).encode())
  else:rows=json.load(gzip.open(path))
  for b in rows:
   flags=audit(b,'me')
   counts.update(flags)
   if b['winner']=='me':
    counts.update(k+'_win' for k in flags)
  print(variant,start,counts['all_win'],counts['halve2'])
 print(counts)
