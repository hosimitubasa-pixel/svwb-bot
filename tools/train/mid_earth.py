"""All Lala variants use the same weights, pregame policy and search settings."""
from mid_eval import *
schedule=read(HOME/'eval-schedule.json')
r=roster(1000)
ref=keys.index('lala4')
for key in earth:
    idx=keys.index(key)
    r['oppDeciders'][idx]=r['oppDeciders'][ref]
    r['oppMulligans'][idx]=r['oppMulligans'][ref]
for arm in ['live','film.experts']:
    data=[b for i in range(0,len(schedule),85) for b in read(HOME/f'eval-{arm}-{i}.json') if b['oppId']=='lala4']
    if arm!='live':r['myDecider']['modelKey']=arm
    r.update(tasks=[t for t in schedule if t['oppId'] in earth[1:]],captureDecisions=False,collectCards=False)
    rows=run(EXE,'eval_matches_batch',r,HOME/'eval-config.json')['results']
    assert len(rows)==200 and not any(b['rejects'] or b['deciderErrors'] for b in rows)
    data+=rows
    save(HOME/f'earth-{arm}.json',data)
    wins=[]
    for k in earth:
        games={schedule[b['gameIdx']]['seed']:int(b['winner']=='me') for b in data if b['oppId']==k}
        assert len(games)==100
        wins.append(np.array([games[178400000+i] for i in range(100)]))
    print(arm,np.sum(wins,axis=1),[round(19.6*np.std(wins[0]-v,ddof=1),1) for v in wins[1:]])
