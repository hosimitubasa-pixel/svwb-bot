"""Paired evaluation with the Rust engine. Only the cloud production map is mutable."""
import hashlib, json, os, subprocess, sys
from pathlib import Path

LIVE = Path('runs/live.json')

def read(path):
    return json.loads(Path(path).read_bytes())

def save(path, value):
    tmp = path.with_suffix('.writing')
    tmp.write_text(json.dumps(value, ensure_ascii=False), encoding='utf8')
    tmp.replace(path)

def production():
    conf=read(LIVE if LIVE.exists() else 'config.json')
    if Path('decks.json').exists():
        for k,v in read('decks.json').get('aliases',{}).items():
            conf['models'].setdefault(k,v)
    return conf

def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()

def promote(old, new, games):
    return games > 0 and (new-old)*100 > games

def summarize(rows):
    def wins(a, seat=None):
        return sum(r['winner']=='me' for r in rows if r['aIdx']==a and (not seat or r['seat']==seat))
    n=len(rows)//2
    return dict(games=n, old=wins(0), new=wins(1), first=wins(1,'first'),
                second=wins(1,'second'), oldFirst=wins(0,'first'),oldSecond=wins(0,'second'),
                swing=sum(rows[i]['winner']!=rows[i+1]['winner'] for i in range(0,len(rows),2)))

def evaluate(request, candidate, threads, uri):
    from gcp_store import bucket_path
    req=read(request)
    home=candidate.parent.parent
    report=home/'matrix.json'
    model=read(candidate)
    if len(model['names'])!=93 or model['train']['games']!=len(req['tasks']) or model['unifiedBoard']:
        raise ValueError('候选特征或局数不匹配')
    if req.get('progressFeature') and model['names'][86]!=req['progressFeature']:
        raise ValueError('候选未使用当前卡组的进度特征')
    conf=production()
    me=dict(req['myDecider'],useTurnCache=True)
    key=me['modelKey']
    base=conf['models'][key]
    sha=digest(candidate)
    if report.exists() and read(report).get('sha')==sha and read(report).get('complete'):
        print('已有相同候选的完整验收记录')
        return
    seed=2100000000+int(req.get('cycle',1))*100000
    work=home/('eval-'+sha[:16])
    work.mkdir(exist_ok=True)
    cfg=work/'config.json'
    cfgdata=dict(conf,models={**conf['models'],'candidate':str(candidate)})
    save(cfg,cfgdata)
    opp=[dict(x,useTurnCache=True) for x in req['oppDeciders']]
    specs=[me,dict(me,modelKey='candidate')]+opp
    body=dict(rosterDecks=[req['myDeck']]*2+req['oppDecks'],aDeciders=specs,bDeciders=specs,
              rosterMulligans=[req.get('mulligan')]*2+req['oppMulligans'],maxTurns=req['maxTurns'])
    names={t['oppIndex']:t['oppName'] for t in req['tasks']}
    exe=os.environ.get('CARDBOT_BIN','native/cardbot-core/target/release/cardbot-core')
    env=dict(os.environ,RAYON_NUM_THREADS=str(threads))
    matrix=dict(sha=sha,candidate=candidate.name,base=base,baselineSha=digest(base),seed=seed,
                rows=[],complete=False,deployed=False)
    results=[]
    for j in range(len(opp)):
        tasks=[dict(matchIdx=2*i+a,aIdx=a,bIdx=j+2,seat=('first','second')[i%2],
                    seed=seed+j*1000+i) for i in range(100) for a in (0,1)]
        data=json.dumps(dict(body,tasks=tasks)).encode()
        path=work/f'{j}.json'
        stamp=hashlib.sha256(data+cfg.read_bytes()+matrix['baselineSha'].encode()).hexdigest()
        if path.exists() and read(path)['stamp']==stamp:
            rows=read(path)['results']
        else:
            p=subprocess.run([exe,'pair_matches_batch',str(cfg)],input=data,stdout=subprocess.PIPE,
                             env=env,check=True)
            rows=json.loads(p.stdout)['results']
        if len(rows)!=len(tasks) or any(r['rejects'] or r['deciderErrors'] or
                r['winner'] not in ('me','opponent','draw') or
                any(r[k]!=t[k] for k in ('matchIdx','aIdx','bIdx','seat')) for r,t in zip(rows,tasks)):
            raise RuntimeError('对照对局不完整或存在决策错误')
        save(path,dict(stamp=stamp,results=rows))
        results.extend(rows)
        matrix['rows'].append(dict(name=names[j],**summarize(rows)))
        matrix['total']=summarize(results)
        save(report,matrix)
        print(names[j],matrix['rows'][-1]['old'],'→',matrix['rows'][-1]['new'],flush=True)
    t=matrix['total']
    if production()!=conf or digest(candidate)!=sha or digest(base)!=matrix['baselineSha']:
        raise RuntimeError('验收过程模型发生变更')
    deploy=promote(t['old'],t['new'],t['games'])
    matrix.update(complete=True,deployed=deploy)
    if uri:
        bucket,prefix=bucket_path(uri)
        bucket.blob(prefix+'/evaluation/'+sha+'.json').upload_from_string(json.dumps(matrix))
    if deploy:
        conf['models'][key]=str(candidate)
        save(LIVE,conf)
    save(report,matrix)
    print(t,'已部署' if deploy else '保留现役',flush=True)

if __name__=='__main__':
    evaluate(sys.argv[1],Path(sys.argv[2]),int(sys.argv[3]),sys.argv[4])
