"""Migrate a frozen round without changing or duplicating its labels."""
import hashlib, json, os, subprocess
from pathlib import Path
from gcp_eval import read,save
from gcp_store import snapshot_id

FEATURES={'sephieearth':'x.myExperimentEnterCount','rampage':'x.myFusionKindCount','sephie':'x.myExperimentEnterCount'}

def upgrade_pending(key):
    league=Path('runs/league/state.json')
    s=read(league)
    if s['busy'] or s['pending']['key']!=key:
        raise RuntimeError('Stop the pending league before upgrading')
    prior=Path(s['pending']['home'])
    pointer=Path('runs')/(key+'.current')
    original=Path(read(pointer))
    req=read(original)
    if snapshot_id(original.read_bytes())[:16]!=prior.name or 'progressFeature' in req:
        raise RuntimeError('Unexpected source request')
    req.update(engineSchema=6,progressFeature=FEATURES[key],replayFrom=str(prior))
    path=original.with_name(original.stem+'-progress.json')
    save(path,req)
    target=Path('runs')/snapshot_id(path.read_bytes())[:16]
    if target==prior: raise RuntimeError('Snapshot collision')
    target.mkdir(exist_ok=True)
    save(target/'frozen.json',req['roundConfig'])
    cfg=read(prior/'state.json')['config']
    if cfg['uri']:
        cfg['uri']=cfg['uri'].rsplit('/',1)[0]+'/'+key+'-'+target.name[:12]
    save(target/'state.json',dict(config=cfg,busy=False,phase='待补特征'))
    s['pending']['home']=str(target)
    save(pointer,str(path))
    save(league,s)
    print(prior,'->',target,cfg['uri'])

def backfill(prior,part,sub,exe,config,threads):
    import numpy as np
    src=Path(prior)/'parts'/part.name
    rec=read(src.with_suffix('.ok.json'))
    if rec['tasks']!=sub['tasks'] or read(Path(prior)/'frozen.json')!=read(config):
        raise RuntimeError('Replay inputs differ')
    for ext,h in rec['sha256'].items():
        if hashlib.sha256(Path(str(src)+ext).read_bytes()).hexdigest()!=h:
            raise RuntimeError('Original shard checksum mismatch')
    meta=read(src.with_suffix('.json'))
    x=np.fromfile(str(src)+'.x.f32','<f4').reshape(-1,93)
    y=np.fromfile(str(src)+'.y.f32','<f4').reshape(-1,5)
    if meta['names'][86]!='x.myDeckBuffCount' or np.any(x[:,86]) or len(x)!=len(y):
        raise RuntimeError('Expected unused deck buff slot')
    p=subprocess.run([str(exe),'harvest_counterfactual_batch',config],
        input=json.dumps(dict(sub,replayProgressOnly=True,captureDecisions=False)).encode(),
        stdout=subprocess.PIPE,env=dict(os.environ,RAYON_NUM_THREADS=str(threads)),check=True)
    summary=json.loads(p.stdout)['summary']
    if any(summary[k]!=rec['stats'][k] for k in ('wins','draws','losses','rejects','deciderErrors','replayFails')):
        raise RuntimeError('Replay diverged')
    progress=part.with_suffix('.progress')
    groups={}
    for r in np.fromfile(progress,'<f4').reshape(-1,95):
        groups.setdefault(int(r[0]),[]).append((r[1:94].tobytes(),r[-1]))
    for dp in np.unique(y[:,1]):
        indices=np.flatnonzero(y[:,1]==dp)
        candidates=groups[int(dp)]
        keys=[x[i].tobytes() for i in indices]
        if keys==[k for k,v in candidates]:
            values=[v for k,v in candidates]
        else:
            # Drawn branches have no label. Accept only unambiguous matches.
            options=[{v for k,v in candidates if k==row} for row in keys]
            if any(len(o)!=1 for o in options):
                raise RuntimeError('Ambiguous progress replay at '+str(dp))
            values=[o.pop() for o in options]
        x[indices,86]=values
    meta['names'][86]=sub['progressFeature']
    save(part.with_suffix('.json'),meta)
    x.tofile(str(part)+'.x.f32')
    for ext in ['.y.f32','.battles.json.gz']:
        Path(str(part)+ext).write_bytes(Path(str(src)+ext).read_bytes())
    progress.unlink()
    print('reused labels',len(y),'nonzero',int(np.count_nonzero(x[:,86])),flush=True)
    return rec['stats']

if __name__=='__main__':
    import sys
    upgrade_pending(sys.argv[1])
