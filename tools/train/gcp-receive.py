"""Verify local league output against this VM and install missing aligned batches only."""
import hashlib,json,sys,shutil,gzip
from pathlib import Path
from gcp_store import snapshot_id

raw=Path('request.json').read_bytes()
req=json.loads(raw)
target=Path('runs')/snapshot_id(raw)[:16]/'parts'
staged=Path(sys.argv[1])
if not target.exists():
    raise SystemExit('Expected active snapshot not found')
files=sorted(staged.glob('*.ok.json'),key=lambda f:int(f.name.split('.')[0]))
if not files:
    raise SystemExit('No batches')
pending=[]
for index,f in enumerate(files):
    i=index*100
    assert f.name==f'{i}.ok.json'
    r=json.loads(f.read_bytes())
    assert r['tasks']==req['tasks'][i:i+100]
    local=target/f.name
    src=target if local.exists() else staged
    if local.exists():
        assert json.loads(local.read_bytes())['tasks']==r['tasks']
    else:
        pending.append(i)
    m=json.loads((src/f'{i}.json').read_bytes())
    assert m['dim']==93 and m['games']==100 and m['unifiedBoard'] is False
    assert m['samples']==r['stats']['samples']
    assert m['rejects']==m['replayFails']==m['deciderErrors']==0
    for ext in ['.x.f32','.y.f32','.json','.battles.json.gz']:
        p=src/(str(i)+ext)
        if src==staged or ext in ['.x.f32','.y.f32']:
            assert hashlib.sha256(p.read_bytes()).hexdigest()==r['sha256'][ext]
        if src==staged:
            assert not (target/p.name).exists(),'Partial local batch on VM'
    with gzip.open(src/f'{i}.battles.json.gz') as h:
        battles=json.load(h)
    assert sorted(b['gameIdx'] for b in battles)==list(range(i,i+100))
for i in pending:
    for ext in ['.x.f32','.y.f32','.json','.battles.json.gz','.ok.json']:
        p=staged/(str(i)+ext)
        with (target/p.name).open('xb') as out:
            out.write(p.read_bytes())
print('Matched',100*(len(files)-len(pending)),'imported',100*len(pending))
