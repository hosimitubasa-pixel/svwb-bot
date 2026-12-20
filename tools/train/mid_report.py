from mid_eval import *
import csv
schedule=read(HOME/'eval-schedule.json')
rows=[[b for i in range(0,len(schedule),85) for b in read(HOME/f'eval-{k}-{i}.json')] for k in arms]
for group in rows:
    assert len(group)==len(schedule)
    for b,t in zip(group,schedule):
        assert (b['gameIdx'],b['oppId'],b['seat'])==(t['gameIdx'],t['oppId'],t['seat'])
        assert not b['rejects'] and not b['deciderErrors']
n=len(schedule)
wins=np.array([[r['winner']=='me' for r in values] for values in rows],dtype=float)
family=np.array([fam[t['oppIndex']] for t in schedule])
def results(f):
    return wins[:,family==f].mean(1)
def rates(x):return np.round(x*100,2)
print('win counts',wins.sum(1),'rates',rates(wins.mean(1)))
for label,ids in [('main',main),('others',[f for f in range(16) if f not in main]),('all',range(16))]:
    print(label,rates(np.mean([results(f) for f in ids],axis=0)))
with (HOME/'matchups.csv').open('w',newline='',encoding='utf-8-sig') as fp:
    w=csv.writer(fp)
    w.writerow(['对手','每版局数',*arms])
    for f,name in enumerate(families['names']):
        w.writerow([name,int((family==f).sum()),*rates(results(f))])
    for k in keys:
        mask=[t['oppId']==k for t in schedule]
        name=req(k)['myDeck']['name']
        res=rates(wins[:,mask].mean(1))
        w.writerow([name,sum(mask),*res])
        if k in earth+['sephieearth','chimera']:print(k,sum(mask),res)
with (HOME/'paired-games.csv').open('w',newline='',encoding='utf-8-sig') as fp:
    w=csv.writer(fp);w.writerow(['seed','seat','opp',*arms])
    for i,t in enumerate(schedule):w.writerow([t['seed'],t['seat'],t['oppId'],*[r[i]['winner'] for r in rows]])
for i,j in [(2,1),(3,2),(3,1),(3,0)]:
    diff=wins[i]-wins[j]
    # Cluster the three earth-rite variants by common seed.
    m=np.stack([np.array([d for d,t in zip(diff,schedule) if t['oppId']==k]) for k in earth])
    a=diff[family!=5]
    err=1.96*np.sqrt(len(a)*a.var(ddof=1)+m.shape[1]*m.sum(0).var(ddof=1))/n
    print(arms[i],arms[j],sum(diff>0),sum(diff<0),rates(np.array([diff.mean(),diff.mean()-err,diff.mean()+err])))
for k,values in zip(arms,rows):
    t=np.concatenate([r['decisionNs'] for r in values])/1e6
    print(k,len(t),round(t.mean(),3),round(np.percentile(t,95),3),round(t.sum()/n,3))
