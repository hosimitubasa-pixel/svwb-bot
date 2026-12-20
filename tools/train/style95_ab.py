"""Local paired ablation, run from repo root. Never updates production models."""
from pathlib import Path
import json, os, sys, subprocess, time, gzip
import numpy as np
from style95_traces import save_trace
root=Path('logs/train_v/style95-261219')
base=Path('logs/cloud/round-1')
bin=Path('native/cardbot-core/target/release/cardbot-core.exe')
env=dict(os.environ,RAYON_NUM_THREADS='16',OMP_NUM_THREADS='6',MKL_NUM_THREADS='6',PYTHONUTF8='1')
def read(p):return json.loads(p.read_bytes())
def save(p,x):p.write_text(json.dumps(x,ensure_ascii=False),encoding='utf8')
def run(action,cfg,body):
 t=time.monotonic()
 out=json.loads(subprocess.check_output([str(bin),action,str(cfg)],input=json.dumps(body).encode(),env=env))
 print(action,len(body['tasks']),round(time.monotonic()-t,1),'s',flush=True)
 return out
def req(key):
 return read(base/read(base/'decks.json')['decks'][key])
def make_tasks(r,n,seed):
 out=[]
 for j in range(n):
  for i in range(17):
   k=len(out)
   out.append(dict(r['tasks'][1000*i],gameIdx=k,seat=['first','second'][j%2],seed=seed+k))
 return out
def collect(key,ix):
 d=root/key
 d.mkdir(exist_ok=True,parents=True)
 r=req(key)
 if not (d/'data93.json').exists():
  for v in [r['myDecider'],r['forkDecider']]:
   v['teOpts']['nodeCap']=1000
  for v in r['oppDeciders']:v.update(arm='r12mix',useTurnCache=True)
  r.update(opponentStyle=True,topK=4,forks=4,forkA7Turns=1,captureDecisions=True)
  tasks=make_tasks(r,30,122700000+100000*ix)
  save(d/'schedule.json',tasks)
  parts=[]
  for start in range(0,510,102):
   p=d/f'part{start}'
   if not p.with_suffix('.ok').exists():
    r.update(tasks=tasks[start:start+102],outPrefix=str(p))
    summary=run('harvest_counterfactual_batch',base/'config.json',r)['summary']
    battles=summary.pop('battles')
    assert len(battles)==102 and not any(summary[k] for k in ('rejects','deciderErrors','replayFails'))
    dest=Path('logs/traces/style95-261219')/key
    dest.mkdir(parents=True,exist_ok=True)
    save_trace(dest/f'{start}.json.gz',battles)
    save(p.with_suffix('.ok'),summary)
   parts.append(p)
  metas=[read(p.with_suffix('.json')) for p in parts]
  m=metas[0].copy()
  assert all(x['dim']==95 and x['names']==m['names'] for x in metas)
  for k in ['games','wins','losses','draws','samples','validGroups','noInfoGroups']:
   m[k]=sum(x[k] for x in metas)
  x=np.concatenate([np.fromfile(str(p)+'.x.f32','<f4').reshape(-1,95) for p in parts])
  y=b''.join(Path(str(p)+'.y.f32').read_bytes() for p in parts)
  print(key,m['games'],m['samples'],x[:,-2:].std(axis=0),flush=True)
  assert np.all(x[:,-2:].std(axis=0)>0.01) and len(x)*20==len(y)
  for n in (95,93):
   x[:,:n].tofile(d/f'data{n}.x.f32')
   (d/f'data{n}.y.f32').write_bytes(y)
   save(d/f'data{n}.json',dict(m,names=m['names'][:n],dim=n))
 for n in (93,95):
  model=d/f'model{n}.json'
  if model.exists():continue
  with (d/f'fit{n}.log').open('w') as f:
   subprocess.run([sys.executable,'tools/train/tmp_fit_pw_mlp.py','--src',str(d/f'data{n}'),'--out',str(model),
      '--layers','128,128,64','--act','silu','--residual','--dropout','0.10','--cosine','--epochs','85','--lr','0.002','--wd','2e-4','--loss','hybrid','--hybrid-pw-w','0.6','--reg-scale','100','--reg-hp','0.02','--seed','17','--feature-mask','auto','--deck-name',r['myDeck']['name']],env=env,stdout=f,check=True)
  print(key,n,read(model)['train']['holdAcc'],flush=True)
def evaluate(key,ix):
 d=root/key
 r=req(key)
 cfg=read(base/'config.json')
 for n in (93,95):cfg['models'][str(n)]=str(d/f'model{n}.json')
 save(d/'config.json',cfg)
 specs=[dict(r['myDecider'],modelKey=str(n)) for n in (93,95)]+r['oppDeciders']
 for v in specs:
  v['teOpts']['nodeCap']=1000
  v['useTurnCache']=True
 body=dict(rosterDecks=[r['myDeck']]*2+r['oppDecks'],aDeciders=specs,bDeciders=specs,rosterMulligans=[r['mulligan']]*2+r['oppMulligans'],maxTurns=r['maxTurns'])
 tasks=[dict(matchIdx=t['gameIdx']*2+a,aIdx=a,bIdx=t['oppIndex']+2,seat=t['seat'],seed=t['seed']) for t in make_tasks(r,40,173800000+100000*ix) for a in (0,1)]
 save(d/'eval-schedule.json',tasks)
 rows=[]
 for start in range(0,len(tasks),340):
  f=d/f'eval{start}.json'
  if not f.exists():
   body['tasks']=tasks[start:start+340]
   res=run('pair_matches_batch',d/'config.json',body)['results']
   assert len(res)==340 and not any(t['rejects'] or t['deciderErrors'] for t in res)
   save(f,res)
  rows+=read(f)
  print(key,len(rows)//2,[sum(t['winner']=='me' for t in rows if t['aIdx']==a) for a in (0,1)],flush=True)
if __name__=='__main__':
 for i,k in enumerate(['lalaevidence','ctrlroyal','comboelf']):
  print('begin',k,flush=True)
  collect(k,i)
  evaluate(k,i)
