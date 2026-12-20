"""Paired local midrange Nightmare ablation. All battles and posterior inference run in Rust."""
from pathlib import Path
import os, json, subprocess, sys, time, random, shutil
import numpy as np
from style95_traces import save_trace
HOME=Path('logs/train_v/mid-film-v1').resolve()
HOME.mkdir(exist_ok=True,parents=True)
BASE=Path('logs/cloud/meta-261219').resolve()
EXE=Path('native/cardbot-core/target/release/cardbot-core.exe').resolve()
TRACES=Path('logs/traces/mid-film-v1').resolve()
TRACES.mkdir(exist_ok=True,parents=True)
def read(f):return json.loads(f.read_bytes())
def save(f,o):f.write_text(json.dumps(o,ensure_ascii=False),encoding='utf8')
families=read(Path('data/film-roster.json'))
main=[8,5,9,4,11,1,0,2]
keys=[x['key'] for x in families['decks']]
fam=[x['family'] for x in families['decks']]
earth=['lala4','lalaevidence','lalatetra']
manifest=read(BASE/'decks.json')
def req(k):return read(BASE/manifest['decks'][k])
def run(exe,action,body,cfg='smoke-config.json',threads=16):
 t=time.monotonic()
 result=subprocess.check_output([str(exe),action,str(cfg)],cwd=BASE,input=json.dumps(body).encode(),env=dict(os.environ,RAYON_NUM_THREADS=str(threads)))
 print(action,len(body['tasks']),round(time.monotonic()-t,2),flush=True)
 return json.loads(result)
def tasks(train):
 pairs=[]
 for f in range(16):
  ids=[i for i,g in enumerate(fam) if f==g]
  count=(54 if f in main else 21) if train else (150 if f==5 else 24)
  for i in range(count):
   for seat in ['first','second']:pairs.append((ids[i%len(ids)],seat))
 random.Random(2026+train).shuffle(pairs)
 return [dict(gameIdx=i,oppId=keys[j],oppIndex=j,seat=s,seed=(172400000 if train else 175400000)+i) for i,(j,s) in enumerate(pairs)]
def roster(cap):
 r=req('midnm')
 others=[req(k) for k in keys]
 r.update(oppDecks=[o['myDeck'] for o in others],oppDeciders=[o['myDecider'] for o in others],oppMulligans=[o['mulligan'] for o in others])
 for v in [r['myDecider'],r['forkDecider'],*r['oppDeciders']]:
  v['teOpts']['nodeCap']=cap
  v['useTurnCache']=True
 return r
def collect():
 exe=HOME/'collect.exe'
 if not exe.exists():shutil.copy(EXE,exe)
 r=roster(1000)
 for v in r['oppDeciders']:v['arm']='r12mix'
 schedule=tasks(True)
 save(HOME/'schedule.json',schedule)
 r.update(familyContext=True,captureDecisions=True,forkA7Turns=1,forks=4,topK=4)
 parts=[]
 for j in range(0,len(schedule),80):
  p=HOME/f'p{j}'
  parts.append(p)
  if p.with_suffix('.ok').exists():continue
  r.update(tasks=schedule[j:j+80],outPrefix=str(p))
  s=run(exe,'harvest_counterfactual_batch',r)['summary']
  battles=s.pop('battles')
  assert len(battles)==80 and not any(s[k] for k in ('rejects','replayFails','deciderErrors'))
  assert Path(str(p)+'.family.f32').stat().st_size==s['samples']*64
  save_trace(TRACES/f'collect{j}.json.gz',battles)
  save(p.with_suffix('.ok'),s)
 meta=[read(p.with_suffix('.json')) for p in parts]
 assert all(m['dim']==93 and m['names']==meta[0]['names'] for m in meta)
 for ext in ('x','y','family'):
  (HOME/f'data.{ext}.f32').write_bytes(b''.join(Path(str(p)+'.'+ext+'.f32').read_bytes() for p in parts))
 save(HOME/'data.json',dict(meta[0],**{k:sum(m[k] for m in meta) for k in ('games','wins','losses','draws','samples','validGroups','noInfoGroups')}))
if __name__=='__main__':collect()
