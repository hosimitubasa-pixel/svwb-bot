from mid_film import *
import tarfile, hashlib
from film_cloud import schedule
assert len(schedule())==52000
r=roster(6000)
for s in r['oppDeciders']:s['teOpts']['nodeCap']=3000
r.update(tasks=[],forks=4,topK=4,forkA7Turns=2,familyContext=True,captureDecisions=True)
r.pop('roundConfig',None)
cfg=read(BASE/'smoke-config.json')
save(HOME/'request.json',r)
files={str(p):p for p in Path('native/cardbot-core/src').rglob('*') if p.is_file()}
for name in ['native/cardbot-core/'+f for f in ['build.rs','Cargo.lock','Cargo.toml']]+['data/'+f for f in ['cards/allstar-20261214.json','cards/sv-cards.json','emblems.json','film-roster.json','opp-style.json','opp-burst-table.json','rulesets/svwb.json']]:
    files[name]=Path(name)
for f in ['style95_traces.py','film_cloud.py']:
    files[f]=Path('tools/train')/f
files['docs/全明星双选评分对照-20261214.csv']=Path('docs/全明星双选评分对照-20261214.csv')
files['config.json']=BASE/'smoke-config.json'
files['request.json']=HOME/'request.json'
files.update({p:BASE/p for p in cfg['models'].values()})
h=hashlib.sha256()
for name,f in sorted(files.items()):
    assert f.is_file() and not Path(name).is_absolute() and '..' not in Path(name).parts
    h.update(name.encode()+hashlib.sha256(f.read_bytes()).digest())
(HOME/'snapshot').write_text(h.hexdigest()[:20])
files['snapshot']=HOME/'snapshot'
with tarfile.open('logs/cloud/film-mid-v1.tgz','w:gz') as tar:
    for name,f in files.items():tar.add(f,arcname=name)
print(h.hexdigest()[:20],len(files))
