"""Incremental original-game and counterfactual statistics, outside the engine."""
import gzip, json, struct, sys
from collections import Counter, defaultdict
from pathlib import Path
from gcp_eval import read, save

def summarize(home):
    cache=home/'audit-v2'
    cache.mkdir(exist_ok=True)
    groups=defaultdict(Counter)
    for path in sorted((home/'parts').glob('*.ok.json')):
        meta=read(path)
        stem=path.name.split('.')[0]
        out=cache/path.name
        if not out.exists() or out.stat().st_mtime_ns<path.stat().st_mtime_ns:
            tasks={t['gameIdx']:t for t in meta['tasks']}
            counts=defaultdict(Counter)
            with gzip.open(path.parent/(stem+'.battles.json.gz')) as f:
                games=json.load(f)
            if len(games)!=len(tasks) or {b['gameIdx'] for b in games}!=set(tasks):
                raise RuntimeError('对战编号不一致')
            for b in games:
                t=tasks[b['gameIdx']]
                if (b['seat'],b['oppId'])!=(t['seat'],t['oppId']):
                    raise RuntimeError('对战座次或对手不一致')
                c=counts[t['oppName']]
                seat=b['seat']
                c['games']+=1
                c[seat]+=1
                c[seat+'Win']+=b['winner']=='me'
                c['wins']+=b['winner']=='me'
                c['errors']+=b['rejects']+b['deciderErrors']
                ds=b['decisions']
                if b['winner']=='opponent' and ds:
                    end=ds[-1]['turn']
                    c[seat+'Loss']+=1
                    c[seat+'Late']+=9<=end<=11
                    if seat=='second' and 9<=end<=11:
                        last=next((d for d in reversed(ds) if d['side']=='me' and d['chosen']['type']=='END_TURN'),None)
                        if last:
                            c['emptyFoe']+=not last['before']['foe']['board']
                            c['playableFace']+=any(a['type']=='ATTACK' and a.get('targetKind')!='UNIT' for a in last['legal'])
                            c['unusedEvo']+=any('EVOLVE' in a['type'] for a in last['legal'])
                            c['emptyHand']+=not last['before']['actor']['handCount']
                            c['sparePp']+=last['before']['actor']['pp']>=2
                        for card in {d['chosen']['cardId'] for d in ds if d['side']=='opponent' and d['turn']==end and d['chosen']['type']=='PLAY_CARD'}:
                            c['lastCard'+card]+=1
                    c[seat+'Before10']+=not any(d['side']=='me' and d['turn']>=10 for d in ds)
                if seat=='second':
                    early=any(d['side']=='me' and d['turn']<=2 and d['chosen']['type']=='USE_EXTRA_PP' for d in ds)
                    c['early']+=early
                    c['earlyWin']+=early and b['winner']=='me'
            if sum(c['wins'] for c in counts.values())!=meta['stats']['wins']:
                raise RuntimeError('胜局数不一致')
            y=(path.parent/(stem+'.y.f32')).read_bytes()
            counts['branches'].update(samples=len(y)//20,wins=sum(x[0]>.5 for x in struct.iter_unpack('<5f',y)))
            save(out,counts)
        for name,c in read(out).items():
            for k,v in c.items():
                groups[name][k]+=v
    branches=groups.pop('branches',{})
    total=Counter()
    for c in groups.values():
        total.update(c)
    save(home/'stats.json',dict(rows=groups,total=total,branches=branches))

if __name__=='__main__':
    summarize(Path(sys.argv[1]))
