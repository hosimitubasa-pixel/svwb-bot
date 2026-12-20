from audit_rampage import audit
from style95_report import summarize
from collections import Counter
from pathlib import Path
import gzip,json,csv
dest=Path('logs/traces/style95-261219/rampage')
groups=[]
with (dest/'missed.csv').open('w',encoding='utf-8-sig',newline='') as file:
 writer=csv.writer(file)
 writer.writerow(['version','seed','opponent','turn','win','foe_hp','plays','end_hp','end_foe_hp'])
 for variant in ('original','draw'):
  stats=Counter()
  rows={}
  for i in range(0,340,34):
   for b in json.load(gzip.open(dest/f'{variant}{i}.json.gz')):
    opportunities=set()
    f=audit(b,'me',opportunities)
    assert not f.intersection({'unknown discard','bad'})
    won=b['winner']=='me'
    rows[b['seed'],b['oppId'],b['seat']]=(won,'halve2' in f)
    stats.update(f)
    if won:stats.update(k+'_win' for k in f)
    if opportunities and 'halve2' not in f:
     turn=max(opportunities)
     seq=[d for d in b['decisions'] if d['turn']==turn and d['side']=='me']
     plays=[d['chosen']['cardId'] for d in seq if d['chosen']['type']=='PLAY_CARD']
     end=seq[-1]['after']
     writer.writerow([variant,b['seed'],b['oppId'],turn,won,seq[0]['before']['foe']['hp'],'/'.join(plays),end['actor']['hp'],end['foe']['hp']])
  groups.append(rows)
  print(variant,[(k,stats[k],stats[k+'_win']) for k in ['nextAfterSecond','all','9pp','two','can1','halve1','can2','halve2','redundant']])
a,b=groups
assert a.keys()==b.keys() and len(a)==340
for i in (0,1):print(summarize([(a[k][i],b[k][i]) for k in a]))

