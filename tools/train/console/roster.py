"""Immutable training rosters. decks.json is the atomic activation pointer."""
from pathlib import Path
import secrets, copy
from gcp_eval import read,save
from gcp_progress import FEATURES
from families import identify, recipes

def catalog():
    return {str(c['id']):dict(id=str(c['id']),cardId=str(c['id']),name=c['name'],
              cost=c['cost'],cls=c['cls'],limit=c['deckLimit'])
            for c in read('data/cards/sv-cards.json') if not c['isToken'] and c['deckLimit']>0}

def cards_for(counts,cls):
    if not isinstance(counts,dict) or len(counts)>40:
        raise ValueError('无效卡表')
    db=catalog()
    out=[]
    for cid,n in counts.items():
        c=db.get(cid)
        if not c or c['cls'] not in (cls,'中立') or type(n)!=int or not 1<=n<=c['limit']:
            raise ValueError('请检查卡牌职业与张数 '+str(cid))
        out.append(dict({k:c[k] for k in ('id','cardId','name','cost')},count=n))
    if sum(c['count'] for c in out)!=40:
        raise ValueError('卡组必须正好 40 张')
    return sorted(out,key=lambda c:(c['cost'],c['id']))

def prepare(old,key,body,live):
    if body.get('revision')!=old.get('revision','initial'):
        raise ValueError('卡池已更新，请刷新页面')
    rev=secrets.token_hex(8)
    folder=Path('runs/rosters')/rev
    pool={k:read(v) for k,v in old['decks'].items()}
    opponents={t['oppId']:r['oppDeciders'][t['oppIndex']] for r in pool.values()
               for t in r['tasks'][::1000]}
    for req in pool.values():
        req.pop('tasks',None)
    aliases=old.get('aliases',{}).copy()
    action=body['action']
    if action=='meta-261219':
        pool,opponents=season(pool,opponents,aliases,live)
    elif action=='remove':
        if len(pool)<=2:
            raise ValueError('至少保留两套卡组')
        del pool[key]
    elif action in ('add','edit'):
        name=body['name'].strip()
        if not 1<=len(name)<=48 or not name.isprintable() or any(
                r['myDeck']['name']==name for k,r in pool.items() if action=='add' or k!=key):
            raise ValueError('卡组名称为空、过长或重复')
        if action=='add':
            source=key
            key='custom'+rev
            pool[key]=copy.deepcopy(pool[source])
            opponents[key]=copy.deepcopy(opponents[source])
            pool[key]['myDeck']['id']=key
            alias='phi-learned-'+key+'.json'
            aliases[alias]=live['models'][pool[source]['myDecider']['modelKey']]
            live['models'][alias]=aliases[alias]
            for spec in [pool[key]['myDecider'],pool[key]['forkDecider'],opponents[key]]:
                spec['modelKey']=alias
        deck=pool[key]['myDeck']
        deck.update(name=name,cards=cards_for(body['counts'],deck['class']))
    else:
        raise ValueError('未知操作')
    default=old['default'] if old['default'] in pool else next(iter(pool))
    folder.mkdir(parents=True)
    save(folder/'previous.json',old)
    tags={k:identify(r['myDeck']['cards']) for k,r in pool.items()}
    paths={}
    for i,(k,r) in enumerate(pool.items()):
        others=[j for j in pool if j!=k]
        r.update(oppDecks=[pool[j]['myDeck'] for j in others],
                 oppDeciders=[opponents[j] for j in others],
                 oppMulligans=[pool[j].get('mulligan') for j in others],
                 tasks=[],roundConfig=live,engineSchema=6,cycle=1,rosterRevision=rev)
        if k in FEATURES:r['progressFeature']=FEATURES[k]
        for j,other in enumerate(others):
            for n in range(1000):
                idx=len(r['tasks'])
                r['tasks'].append(dict(gameIdx=idx,oppIndex=j,oppId=other,
                    oppName=pool[other]['myDeck']['name'],seat=('first','second')[n%2],
                    seed=800000000+i*100000+idx))
        path=folder/(k+'.json')
        save(path,r)
        paths[k]=str(path)
    return dict(default=default,decks=paths,groups=tags,aliases=aliases,revision=rev),key if key in pool else default



def season(pool,opponents,aliases,live):
    # Avoid silently replacing hand-edited rosters on a second installation.
    data=recipes()
    expected={r['template'] for r in data.values()}
    if set(pool)-{'rampage'}!=expected:
        raise ValueError('当前名单与原始 17 套不符，需先核对自定义构筑')
    output,other={},{}
    for key,entry in data.items():
        base=entry['template']
        r=copy.deepcopy({k:v for k,v in pool[base].items()
                        if k not in ('tasks','oppDecks','oppMulligans','oppDeciders')})
        opp=copy.deepcopy(opponents[base])
        d=r['myDeck']
        counts=entry['counts']
        if entry['source']=='round-1' and {c['id']:c['count'] for c in d['cards']}!=counts:
            raise ValueError('已编辑的卡组 '+key)
        d.update(name=entry['family']+'·'+entry['variant'],cards=cards_for(counts,d['class']))
        if identify(d['cards'])['family']!=entry['family']:
            raise ValueError('主干规则冲突 '+key)
        if key!=base:
            d['id']='meta-261219-'+key
            alias='phi-learned-261219-'+key+'.json'
            aliases[alias]=live['models'][r['myDecider']['modelKey']]
            live['models'][alias]=aliases[alias]
            for spec in [r['myDecider'],r['forkDecider'],opp]:
                spec['modelKey']=alias
                if entry['family']!=data[base]['family']:
                    spec['teConfig']={}
            if entry['family']!=data[base]['family']:
                r['mulligan']=None
        output[key]=r
        other[key]=opp
    return output,other
