"""Detached cloud collector. Run at bundle root, separate from the console."""
import json,hashlib,subprocess,random,os,sys,gzip,io,zipfile
from pathlib import Path
from style95_traces import save_trace

def schedule():
    decks=json.loads(Path('data/film-roster.json').read_bytes())['decks']
    rows=[]
    for fam in range(16):
        ids=[i for i,d in enumerate(decks) if d['family']==fam]
        for j in range(2500 if fam in (8,5,9,4,11,1,0,2) else 750):
            for seat in ('first','second'):
                rows.append((ids[j%len(ids)],seat))
    random.Random(1710).shuffle(rows)
    return [dict(gameIdx=i,oppId=decks[k]['key'],oppIndex=k,seat=seat,seed=361000000+i) for i,(k,seat) in enumerate(rows)]

def collect(local=False):
    import time
    if not local:
        from google.cloud import storage
        bucket=storage.Client().bucket('cardbot-store-488731797705')
    prefix='film-mid-v1/'+Path('snapshot').read_text().strip()
    tasks=schedule()
    request=json.loads(Path('request.json').read_bytes())
    exe='native/cardbot-core/target/release/cardbot-core'
    dest=Path('logs/traces/film-mid-v1')
    if local:
        root=Path(__file__).resolve().parents[2]
        exe=str(root/exe)+('.exe' if os.name=='nt' else '')
        dest=root/dest
    dest.mkdir(exist_ok=True,parents=True)
    def upload(path,blob):
        digest=hashlib.sha256(path.read_bytes()).hexdigest()
        blob.metadata={'sha256':digest}
        blob.upload_from_filename(str(path),if_generation_match=0,checksum='auto')
    for start in range(0,len(tasks),100):
        if not local:
            target=bucket.blob(f'{prefix}/train/{start}.zip')
            trace=bucket.blob(f'{prefix}/traces/{start}.json.gz')
            if target.exists() and trace.exists(): continue
        req=dict(request,tasks=tasks[start:start+100],outPrefix=f'part{start}',familyContext=True,captureDecisions=True)
        done=Path(f'part{start}.zip')
        log=dest/f'{start}.json.gz'
        if local and done.exists() and log.exists(): continue
        t=time.monotonic()
        print('start',start,prefix,flush=True)
        if not done.exists() or not log.exists():
            result=subprocess.check_output([exe,'harvest_counterfactual_batch','config.json'],input=json.dumps(req).encode())
            s=json.loads(result)['summary']
            rows=s.pop('battles')
            assert len(rows)==100 and not any(s[k] for k in ('rejects','deciderErrors','replayFails'))
            assert Path(f'part{start}.family.f32').stat().st_size==64*s['samples']
            save_trace(log,rows)
            with zipfile.ZipFile(done.with_suffix('.tmp'),'w',zipfile.ZIP_DEFLATED) as z:
                for ext in ['.x.f32','.y.f32','.family.f32','.json']:
                    z.write(f'part{start}'+ext,ext)
                z.writestr('record',json.dumps(dict(tasks=req['tasks'],summary=s)))
            done.with_suffix('.tmp').replace(done)
        if local:
            print(start+100,len(tasks),s['samples'],'samples',round(time.monotonic()-t,2),'seconds',flush=True)
            continue
        if not trace.exists():upload(log,trace)
        if not target.exists():upload(done,target)
        print(start+100,len(tasks),prefix,flush=True)
if __name__=='__main__':collect('--local' in sys.argv)
