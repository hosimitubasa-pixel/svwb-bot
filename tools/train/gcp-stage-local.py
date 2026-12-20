"""Stage completed local batches only, preserving the original game IDs and raw traces."""
from pathlib import Path
import json, gzip, hashlib, tarfile, sys, tempfile
round_id=int(sys.argv[1])
out=Path('logs/cloud')/f'round-{round_id}'
root=Path('logs/league/elite18-93-261218')/f'round-{round_id}'
tasks=json.loads((out/'request.json').read_bytes())['tasks']
trace=Path('logs/train_v/raw-battles')/root.name
files=sorted((root/'parts').glob('*.ok.json'),key=lambda p:int(p.name.split('.')[0]))
assert files
with tempfile.TemporaryDirectory() as work, tarfile.open(out/'local-parts.tgz','w:gz',compresslevel=1) as archive:
    for idx,f in enumerate(files):
        i=idx*100
        assert f.name==f'{i}.ok.json'
        part=root/'parts'/str(i)
        r=json.loads(f.read_bytes())
        assert r['tasks']==tasks[i:i+100]
        meta=json.loads(part.with_suffix('.json').read_bytes())
        assert meta['dim']==93 and meta['games']==100 and not meta['unifiedBoard']
        assert meta['rejects']==meta['replayFails']==meta['deciderErrors']==0
        records=[]
        for t in r['tasks']:
            with gzip.open(trace/f"harvest-{t['gameIdx']}.json.gz") as h:
                b=json.load(h)
            assert b.pop('task')==t and b['gameIdx']==t['gameIdx']
            b.pop('me'); b.pop('stage')
            records.append(b)
        r['sha256']={}
        for ext in ['.x.f32','.y.f32','.json','.battles.json.gz']:
            p=Path(work)/(str(i)+ext)
            if ext.endswith('.gz'):
                p.write_bytes(gzip.compress(json.dumps(records,ensure_ascii=False,separators=(',',':')).encode(),compresslevel=1,mtime=0))
            else:
                p.write_bytes(Path(str(part)+ext).read_bytes())
            if ext.endswith('.f32'):
                assert p.stat().st_size==meta['samples']*4*(93 if ext.startswith('.x') else 5)
            r['sha256'][ext]=hashlib.sha256(p.read_bytes()).hexdigest()
            # Keep duplicate markers for verification; do not transfer their payload.
            if i>=int(sys.argv[2]):
                archive.add(p,arcname=p.name)
        m=Path(work)/f.name
        r['origin']='local'
        m.write_text(json.dumps(r),encoding='utf8')
        archive.add(m,arcname=m.name)
print(len(files)*100, 'games packed, skip payloads before',sys.argv[2])
