from mid_film import *
arms=['live','plain','film','film.experts']
def evaluate():
    cfg=read(BASE/'smoke-config.json')
    for k in arms[1:]:
        cfg['models'][k]=str(HOME/(k+'.json'))
    save(HOME/'eval-config.json',cfg)
    schedule=tasks(False)
    # Identical seat/seed lists across the three Lala builds as well as the four arms.
    for key in earth:
        for seat in ('first','second'):
            subset=[t for t in schedule if t['oppId']==key and t['seat']==seat]
            assert len(subset)==50
            for i,t in enumerate(subset):t['seed']=178400000+i*2+(seat=='second')
    save(HOME/'eval-schedule.json',schedule)
    r=roster(1000)
    r.update(captureDecisions=False,collectCards=False)
    incumbent=r['myDecider']['modelKey']
    for j in range(0,len(schedule),85):
        r['tasks']=schedule[j:j+85]
        for i in range(4):
            key=arms[(i+j//85)%4]
            f=HOME/f'eval-{key}-{j}.json'
            if f.exists():continue
            r['myDecider']['modelKey']=incumbent if key=='live' else key
            rows=run(EXE,'eval_matches_batch',r,HOME/'eval-config.json')['results']
            assert len(rows)==len(r['tasks'])
            for t,b in zip(r['tasks'],rows):
                assert all(b[k]==t[k] for k in ('gameIdx','oppId','seat'))
                assert not b['rejects'] and not b['deciderErrors'] and b['decisionNs']
            save(f,rows)
            print(j,key,sum(x['winner']=='me' for x in rows),flush=True)
if __name__=='__main__':evaluate()
