"""Run from extracted bundle root. Stop is exclusive. 100 games per production shard."""
import os,sys,json,subprocess,time,gzip,hashlib
from pathlib import Path
start,stop,threads=map(int,sys.argv[1:4])
out=Path(sys.argv[4])
batch=int(sys.argv[5]) if len(sys.argv)>5 else 100
raw=Path(os.environ.get('CARDBOT_REQUEST','request.json')).read_bytes()
req=json.loads(raw)
tasks=req.pop('tasks')
frozen=req.pop('roundConfig',None)
req.pop('cycle',None)
req.pop('previous',None)
prior=req.pop('replayFrom',None)
req.pop('engineSchema',None)
config='config.json'
if frozen:
    config=str(out.parent/'frozen.json')
    if json.loads(Path(config).read_bytes())!=frozen:
        raise RuntimeError('Frozen config mismatch')

assert 0<=start<stop<=len(tasks) and threads>0 and batch>0
exe=Path(os.environ.get('CARDBOT_BIN','native/cardbot-core/target/release/cardbot-core'))
out.mkdir(parents=True,exist_ok=True)
fingerprint=hashlib.sha256(raw)
for file in sorted(Path('data').rglob('*.json')):
    fingerprint.update(file.read_bytes())
uri=os.environ.get("CARDBOT_GCS")
if uri:
    from gcp_store import publish
    if batch!=100 or start%100 or stop%100:
        raise ValueError("GCS upload requires aligned 100-game batches")
    from gcp_store import snapshot_id
    run_id=snapshot_id(raw)
fingerprint.update(exe.read_bytes())
digest=fingerprint.hexdigest()
for i in range(start,stop,batch):
    part=out/str(i)
    done=part.with_suffix('.ok.json')
    block=tasks[i:min(i+batch,stop)]
    if done.exists():
        prev=json.loads(done.read_bytes())
        assert prev['digest']==digest and prev['tasks']==block
        for ext,h in prev['sha256'].items():
            assert hashlib.sha256(Path(str(part)+ext).read_bytes()).hexdigest()==h
        if uri: publish(uri,part,run_id)
        continue
    assert block[0]['gameIdx']==i
    sub=dict(req,tasks=block,outPrefix=str(part))
    t=time.monotonic()
    if prior and (Path(prior)/'parts'/done.name).exists():
        from gcp_progress import backfill
        stats=backfill(prior,part,sub,exe,config,threads)
    else:
        r=subprocess.run([str(exe),'harvest_counterfactual_batch',config],
          input=json.dumps(sub,ensure_ascii=False).encode(),stdout=subprocess.PIPE,
          env=dict(os.environ,RAYON_NUM_THREADS=str(threads)),check=True)
        stats=json.loads(r.stdout)['summary']
        battles=stats.pop('battles')
        assert stats['games']==len(block)==len(battles)
        assert sorted(b['gameIdx'] for b in battles)==sorted(x['gameIdx'] for x in block)
        assert stats['rejects']==stats['deciderErrors']==stats['replayFails']==0
        meta=json.loads(part.with_suffix('.json').read_bytes())
        assert meta['dim']==93 and meta['unifiedBoard'] is False and meta['games']==len(block)
        for ext,n in [('.x.f32',93),('.y.f32',5)]:
            assert Path(str(part)+ext).stat().st_size==meta['samples']*n*4
        with gzip.open(str(part)+'.battles.json.gz','wb',compresslevel=1) as f:
            f.write(json.dumps(battles,ensure_ascii=False).encode())
    if req.get('progressFeature'):
        if json.loads(part.with_suffix('.json').read_bytes())['names'][86]!=req['progressFeature']:
            raise RuntimeError('Engine did not emit requested progress feature')
    hashes={ext:hashlib.sha256(Path(str(part)+ext).read_bytes()).hexdigest()
      for ext in ['.x.f32','.y.f32','.json','.battles.json.gz']}
    elapsed=time.monotonic()-t
    stats['elapsedMs']=elapsed*1000
    tmp=part.with_suffix('.tmp')
    tmp.write_text(json.dumps(dict(tasks=block,stats=stats,digest=digest,sha256=hashes,threads=threads)),encoding='utf8')
    tmp.replace(done)
    if uri: publish(uri,part,run_id)
    print(i,len(block),threads,round(len(block)/elapsed,3),'games/s',flush=True)
