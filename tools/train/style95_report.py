"""Summarize paired games. Count only wins, retain draws in denominator."""
from style95_ab import root, read, req
from collections import defaultdict
from math import comb
import csv, statistics

def summarize(pairs):
 n=len(pairs)
 wins=[sum(x[i] for x in pairs) for i in (0,1)]
 diffs=[int(b)-int(a) for a,b in pairs]
 up,down=diffs.count(1),diffs.count(-1)
 m=up+down
 p=min(1,2*sum(comb(m,i) for i in range(min(up,down)+1))/2**m)
 delta=statistics.mean(diffs)*100
 err=1.96*statistics.stdev(diffs)*100/n**.5
 return [n,*wins,up,down,*[round(x,3) for x in (delta,delta-err,delta+err,p)]]

def report(key):
 d=root/key
 names=[x['name'] for x in req(key)['oppDecks']]
 games=sorted([x for i in range(0,1360,340) for x in read(d/f'eval{i}.json')],key=lambda x:x['matchIdx'])
 schedule=read(d/'eval-schedule.json')
 out=defaultdict(list)
 for i in range(0,1360,2):
  a,b=games[i:i+2]
  assert schedule[i]['seed']==schedule[i+1]['seed']
  for j,g in enumerate((a,b)):
   assert g['aIdx']==j and g['matchIdx']==i+j and not g['rejects'] and not g['deciderErrors']
   assert g['bIdx']==a['bIdx'] and g['seat']==a['seat']
   assert all(g[k]==schedule[i+j][k] for k in ('bIdx','seat','matchIdx'))
  for group in ('all',a['seat'],names[a['bIdx']-2]):
   out[group].append((a['winner']=='me',b['winner']=='me'))
 assert len(out)==20 and all(len(out[k])==40 for k in names)
 assert (d/'data93.y.f32').read_bytes()==(d/'data95.y.f32').read_bytes()
 return out

if __name__=='__main__':
 with (root/'paired.csv').open('w',newline='',encoding='utf-8-sig') as f:
  writer=csv.writer(f)
  writer.writerow(['deck','group','pairs','wins93','wins95','gain','loss','delta_pp','lower95_pp','upper95_pp','mcnemar_p'])
  for key in ('lalaevidence','ctrlroyal','comboelf'):
   if (root/key/'eval1020.json').exists():
    for group,pairs in report(key).items():
     row=[key,group,*summarize(pairs)]
     writer.writerow(row)
     if group in ('first','second','all'):print(*row)

