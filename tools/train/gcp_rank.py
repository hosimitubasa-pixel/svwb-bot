"""Equal-seat league table using the production Rust pair simulator."""
import hashlib, itertools, json, os, subprocess, sys
from pathlib import Path
from gcp_eval import read, save, production, digest

ROOT=Path('runs/league')

def fixtures(count, i, j, seed):
    # Swap both the engine role and the starting seat in groups of four.
    return [dict(matchIdx=k,aIdx=(i,j)[k//2%2],bIdx=(j,i)[k//2%2],
                 seat=('first','second')[k%2],seed=seed+k) for k in range(count)]

def score(keys, rows):
    table={k:dict(key=k,games=0,wins=0,first=0,second=0,draws=0,versus={}) for k in keys}
    for r in rows:
        a,b=keys[r['aIdx']],keys[r['bIdx']]
        for k,other,win,seat in [(a,b,'me',r['seat']),(b,a,'opponent','second' if r['seat']=='first' else 'first')]:
            s=table[k]
            v=s['versus'].setdefault(other,[0,0])
            v[1]+=1
            s['games']+=1
            if r['winner']==win:
                s['wins']+=1
                s[seat]+=1
                v[0]+=1
            s['draws']+=r['winner']=='draw'
    return sorted(table.values(),key=lambda s:(s['wins'],s['second'],s['key']))

def identities(decks):
    result={}
    for key,path in decks.items():
        req=read(path)
        obj=[req['myDeck'],req['myDecider'],req.get('mulligan'),req['maxTurns']]
        result[key]=hashlib.sha256(json.dumps(obj,sort_keys=True).encode()).hexdigest()
    return result

def matchups(known,models):
    path=ROOT/'rank.json'
    if not path.exists():
        return {}
    doc=read(path)
    legacy=ROOT/(doc['signature']+'.profiles.json')
    if 'identities' not in doc and legacy.is_file():
        doc.update(read(legacy))
    available={k for k,h in known.items() if doc.get('identities',{}).get(k)==h}
    rows={r['key']:{k:v for k,v in r['versus'].items() if k in available}
          for r in doc['rows'] if r['key'] in available}
    return dict(rows=rows,number=doc['number'],timestamp=int(path.stat().st_mtime),
                previous=doc.get('models')!=models,signature=doc['signature'])

def signature():
    decks=read('decks.json')['decks']
    cfg=production()
    exe=os.environ.get('CARDBOT_BIN','native/cardbot-core/target/release/cardbot-core')
    detail=[digest(exe),digest('decks.json'),[digest(v) for v in decks.values()],
            {k:digest(v) for k,v in cfg['models'].items()}]
    return hashlib.sha256(json.dumps(detail,sort_keys=True).encode()).hexdigest()

def rank(number,threads):
    mark=signature()
    folder=ROOT/f'rank-{number}-{mark[:16]}'
    folder.mkdir(parents=True,exist_ok=True)
    decks=read('decks.json')['decks']
    keys=list(decks)
    req=[read(p) for p in decks.values()]
    specs=[dict(d['myDecider'],useTurnCache=True) for d in req]
    cfg=folder/'config.json'
    save(cfg,production())
    body=dict(rosterDecks=[d['myDeck'] for d in req],aDeciders=specs,bDeciders=specs,
              rosterMulligans=[d.get('mulligan') for d in req],maxTurns=req[0]['maxTurns'])
    pairs=list(itertools.combinations(range(len(keys)),2))
    exe=os.environ.get('CARDBOT_BIN','native/cardbot-core/target/release/cardbot-core')
    env=dict(os.environ,RAYON_NUM_THREADS=str(threads))
    results=[]
    for n,(i,j) in enumerate(pairs):
        tasks=fixtures(100,i,j,1500000000+number*20000+100*n)
        path=folder/f'{i}-{j}.json'
        if path.exists():
            record=read(path)
            if record['tasks']!=tasks:
                raise ValueError('赛程不匹配')
            rows=record['results']
        else:
            p=subprocess.run([exe,'pair_matches_batch',str(cfg)],input=json.dumps(dict(body,tasks=tasks)).encode(),
                             stdout=subprocess.PIPE,env=env,check=True)
            rows=json.loads(p.stdout)['results']
        if len(rows)!=len(tasks) or any(r['rejects'] or r['deciderErrors'] or
                r['winner'] not in ('me','opponent','draw') or
                any(r[k]!=t[k] for k in ('matchIdx','aIdx','bIdx','seat')) for r,t in zip(rows,tasks)):
            raise RuntimeError('排名对局异常')
        if not path.exists():
            save(path,dict(tasks=tasks,results=rows))
        results.extend(rows)
        save(ROOT/'progress.json',dict(number=number,done=n+1,total=len(pairs),signature=mark))
    if signature()!=mark:
        raise RuntimeError('排名期间模型或引擎变更')
    doc=dict(number=number,signature=mark,rows=score(keys,results),
             identities=identities(decks),models=read(cfg)['models'])
    save(folder/'rank.json',doc)
    save(ROOT/'rank.json',doc)

if __name__=='__main__':
    rank(int(sys.argv[1]),int(sys.argv[2]))
