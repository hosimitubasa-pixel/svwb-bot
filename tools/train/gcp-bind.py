"""Run on the worker as its service user. Only backfill completed local batches."""
import sys, json, hashlib, time
from urllib.request import Request, urlopen
from pathlib import Path
sys.path.insert(0, str(Path("tools/train").resolve()))
from gcp_store import bucket_path, load_round
uri = sys.argv[1]
def api(job='status',config=None):
    data = json.dumps(config).encode() if config is not None else None
    headers = {'Authorization':'Bearer '+Path('.console-token').read_text().strip(),
               'Content-Type':'application/json'}
    with urlopen(Request('http://127.0.0.1:8787/'+job,data=data,headers=headers),timeout=10) as r:
        return json.load(r)
def execute(job, cfg):
    api(job,cfg)
    for _ in range(300):
        time.sleep(1)
        state=api()
        if not state['busy']:
            if state['phase']!='已完成':
                raise RuntimeError(state['error'] or state['phase'])
            return state
    raise TimeoutError('Check console log')
s = api()
if s['busy'] or s['config']['uri'] not in ['',uri]:
    raise SystemExit('Existing job or different bucket configured, check console first')
if not uri.endswith('-'+s['snapshot']):
    raise SystemExit('Unexpected snapshot ID')
cfg=dict(s['config'],uri=uri)
parts, = Path('runs').glob(s['snapshot']+'*/parts')
n=0
while (parts/f'{n}.ok.json').exists():
    n+=100
if n<100:
    raise SystemExit('No complete local batches')
execute('check', cfg)
try:
    execute('sample',dict(cfg,start=0,stop=n))
finally:
    s=execute('check',cfg)
print('GCS batches',len(s['remote']), 'local games',n)
_,x,y=load_round(uri,n)
bucket,prefix=bucket_path(uri)
for i in range(0,n,100):
    obj=bucket.blob(f'{prefix}/traces/{i}.json.gz')
    rec=json.loads((parts/f'{i}.ok.json').read_bytes())
    assert hashlib.sha256(obj.download_as_bytes()).hexdigest()==rec['sha256']['.battles.json.gz']
for ext,a in (('x',x),('y',y)):
    h=hashlib.sha256()
    for i in range(0,n,100):
        h.update((parts/f'{i}.{ext}.f32').read_bytes())
    assert h.digest()==hashlib.sha256(a.tobytes()).digest()
print('verified',x.shape,y.shape,'traces',n,'range',s['config']['start'],s['config']['stop'])
