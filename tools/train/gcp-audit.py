"""Read-only audit of original games, counterfactual labels and repeated model fits."""
import sys, gzip, json, hashlib, struct
from pathlib import Path
from collections import Counter, defaultdict

def audit(root, raw=None):
    rows = defaultdict(Counter)
    seen, digests = set(), set()
    sample_wins = samples = 0
    for marker in sorted((root/'parts').glob('*.ok.json')):
        rec = json.loads(marker.read_bytes())
        digests.add(rec.get('digest'))
        prefix = marker.name.split('.')[0]
        tasks = {t['gameIdx']: t for t in rec['tasks']}
        if raw:
            games = [json.loads(gzip.decompress((raw/f'harvest-{i}.json.gz').read_bytes())) for i in tasks]
        else:
            games = json.loads(gzip.decompress((marker.parent/f'{prefix}.battles.json.gz').read_bytes()))
        assert len(tasks) == len(games) == rec['stats']['games']
        assert sum(b['winner']=='me' for b in games)==rec['stats']['wins']
        for b in games:
            i = b['gameIdx']
            t = tasks[i]
            assert i not in seen and (t['oppId'],t['seat'])==(b['oppId'],b['seat'])
            seen.add(i)
            for key in ('TOTAL', t['oppName']):
                c = rows[key]
                c['games'] += 1
                c[b['seat']] += 1
                c['wins'] += b['winner']=='me'
                c[b['seat']+'Win'] += b['winner']=='me'
                c['errors'] += b['rejects'] + b['deciderErrors']
        data = (marker.parent/f'{prefix}.y.f32').read_bytes()
        assert len(data)==20*rec['stats']['samples']
        samples += len(data)//20
        sample_wins += sum(y[0]>.5 for y in struct.iter_unpack('<5f',data))
    if seen:
        print(root,len(digests),'snapshots',samples,'branch winShare',round(sample_wins/samples,5))
        for name,c in sorted(rows.items(),key=lambda x:x[1]['wins']/x[1]['games']):
            print(name,c['wins'],c['games'],*(round(100*c[k]/max(1,c[n]),2) for k,n in [('wins','games'),('firstWin','first'),('secondWin','second')]),c['errors'])
    for f in sorted((root/'models').glob('model-*.json')):
        m = json.loads(f.read_bytes())
        params = {k:v for k,v in m.items() if k not in ('train','createdAt','timestamp')}
        print(f.name,hashlib.sha256(json.dumps(params,sort_keys=True).encode()).hexdigest()[:16],m['train']['bestEpoch'],m['train']['holdAcc'])

if __name__=='__main__':
    if len(sys.argv)>1:
        audit(Path(sys.argv[1]),Path(sys.argv[2]) if len(sys.argv)>2 else None)
    else:
        for root in sorted(Path('runs').glob('*')):
            audit(root)
