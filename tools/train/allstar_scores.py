"""Train All-Star single-card scores from Rust paired-seat games. Run from repo root."""
import sys, os, gzip, csv, json, subprocess, pathlib, time
import numpy as np

root = pathlib.Path(sys.argv[2])
targets = ["2","6","5"]
pool = json.load(open("data/cards/allstar-20261214.json", encoding="utf8"))
names = {c["id"]: c["name"] for c in json.load(open("data/cards/sv-cards.json",encoding="utf8"))}
def read(name):
    return json.loads((root/name).read_text(encoding="utf8"))
def save(name,obj):
    (root/name).write_text(json.dumps(obj, ensure_ascii=False, indent=2),encoding="utf8")
def setup():
    ref = read("board.json")
    ref["5"] = read("focus.json")["5"]
    original = {str(k):{c["id"]:c["score"] if c["cls"] else c["classScores"][k-1] for c in pool if c["cls"] in (0,k)} for k in range(1,8)}
    save("original.json",original)
    save("baseline.json",ref)
    print({k:sum(s!=original[k][i] for i,s in ref[k].items()) for k in ref})
def collect(kind,n,seed):
    cmd=["native/cardbot-core/target/release/examples/sample_allstar.exe",str(root/("baseline.json" if kind=="train" else "original.json")),str(n),str(seed)]
    if kind!="train":cmd.append(str(root/"candidate.json"))
    start=time.monotonic()
    with gzip.open(root/(kind+"-games.jsonl.gz"),"xt",encoding="utf8",compresslevel=1) as log, (root/(kind+"-rows.jsonl")).open("x",encoding="utf8") as summary, subprocess.Popen(cmd,stdout=subprocess.PIPE,env={**os.environ,"RAYON_NUM_THREADS":"6"}) as proc:
        for j,line in enumerate(proc.stdout,1):
            row=json.loads(line)
            for record in row["records"]:
                for g in record["games"]:
                    if g["rejects"] or g["deciderErrors"] or not g["decisions"]:
                        raise RuntimeError((row["seed"],g["rejects"],g["deciderErrors"]))
                    for d in g["decisions"]:
                        for b in (d["before"],d["after"]):
                            for units in [b["hand"]]+[b[s][z] for s in ["actor","foe"] for z in ["board","amulets"]]:
                                for unit in units:unit[0]=names.get(unit[0],unit[0])
                        for a in [d["chosen"]]+d["legal"]:
                            if "cardId" in a:a["cardId"]=names.get(str(a["cardId"]),a["cardId"])
            log.write(json.dumps(row,ensure_ascii=False,separators=(",",":"))+"\n")
            def deck(d):return {c["id"]:c["count"] for c in d["deck"]["cards"]}
            summary.write(json.dumps([row["seed"],row["class"],row["opp"],row["explore"],deck(row["opponent"]),[[deck(r["draft"]),[{"me":1,"draw":.5,"opponent":0}[g["winner"]] for g in r["games"]]] for r in row["records"]]])+"\n")
            if j%210==0 or j==n*21:
                log.flush()
                print(kind,j,"/",n*21,"drafts",round(time.monotonic()-start,1),"s",flush=True)
        assert proc.wait()==0 and j==n*21
def rows(kind):
    with (root/(kind+"-rows.jsonl")).open(encoding="utf8") as f:
        return [json.loads(line) for line in f]
def fit():
    baseline=read("baseline.json")
    candidate=read("baseline.json")
    with open("docs/全明星双选评分对照-20261214.csv",encoding="utf-8-sig") as f:
        locked={r["卡牌ID"] for r in csv.DictReader(f)}
    train=rows("train")
    assert len(train)==10500
    details={}
    for k in targets:
        subset=[r for r in train if str(r[1])==k]
        assert len(subset)==3500
        ids=list(baseline[k])
        # A paired-seat draft is one independent observation. Account for opposing class,
        # opposing draft score and exploration, but never use those inputs during picking.
        x=np.array([[mine.get(i,0) for i in ids]+[int(o==c) for c in range(1,8)]+
            [sum(baseline[str(o)][i]*n for i,n in enemy.items())/100,int(explore)]
            for _,_,o,explore,enemy,[(mine,_)] in subset],dtype=float)
        y=np.array([np.mean(r[5][0][1]) for r in subset])
        x-=x.mean(0)
        x=np.column_stack([x,np.ones(len(x))])
        def solve(x,y):
            penalty=np.diag([80.]*(x.shape[1]-10)+[2.]*9+[0.])
            w=np.zeros(x.shape[1])
            for _ in range(12):
                p=1/(1+np.exp(-x@w))
                h=x.T@(x*(p*(1-p))[:,None])+penalty
                step=np.linalg.solve(h,x.T@(y-p)-penalty@w)
                w+=step
                if abs(step).max()<1e-8:break
            return w
        cut=2800
        hold=solve(x[:cut],y[:cut])
        def loss(p):
            return float(np.mean(np.logaddexp(0,p)-y[cut:]*p))
        w=solve(x,y)
        counts={i:sum(i in r[5][0][0] for r in subset) for i in ids}
        for c in pool:
            i=c["id"]
            if str(c["cls"])!=k or i in locked:continue
            # Bound changes and shrink poorly observed cards.
            delta=round(np.clip(w[ids.index(i)]*32*counts[i]/(counts[i]+60),-6,6))
            candidate[k][i]=int(np.clip(baseline[k][i]+delta,31,69))
        details[k]=dict(weights=dict(zip(ids,w[:len(ids)])),appearances=counts,
            holdoutLogLoss=loss(x[cut:]@hold),contextOnlyLoss=loss(x[cut:,len(ids):]@solve(x[:cut,len(ids):],y[:cut])),
            changed=sum(v!=baseline[k][i] for i,v in candidate[k].items()))
        print(k,details[k]["changed"],details[k]["holdoutLogLoss"],details[k]["contextOnlyLoss"],flush=True)
    save("candidate.json",candidate)
    save("training.json",details)
def evaluate():
    test=rows("test")
    assert len(test)==5250
    result={}
    deployed=read("original.json")
    candidate=read("candidate.json")
    for k in targets:
        subset=[r for r in test if str(r[1])==k]
        a=np.array([[g[1] for g in r[5]] for r in subset])
        assert a.shape==(1750,2,2)
        diff=(a[:,1]-a[:,0]).mean(axis=1)
        half=1.96*diff.std(ddof=1)/np.sqrt(len(diff))
        promote=bool(diff.mean()>half)
        if promote:deployed[k]=candidate[k]
        result[k]=dict(old=float(a[:,0].mean()),new=float(a[:,1].mean()),gain=float(diff.mean()),halfWidth=float(half),promote=promote,
            decksChanged=sum(r[5][0][0]!=r[5][1][0] for r in subset),
            byOpponent={str(o):a[[r[2]==o for r in subset]].mean(axis=(0,2)).tolist() for o in range(1,8)})
        print(k,result[k],flush=True)
    save("results.json",result)
    save("selected.json",deployed)

def export():
    labels = ["中立","精灵","皇家","巫师","龙族","梦魇","主教","复仇者"]
    original,base,model,selected=[read(p+".json") for p in ("original","baseline","candidate","selected")]
    with open("docs/全明星双选评分对照-20261214.csv",encoding="utf-8-sig") as f:
        locked={r["卡牌ID"] for r in csv.DictReader(f)}
    weights=read("training.json")
    with (root/"单卡调整.csv").open("w",encoding="utf-8-sig",newline="") as f:
        writer=csv.writer(f)
        writer.writerow(["职业","编号","卡名","原分","校准分","训练分","推荐分","训练入组次数","社区锁定"])
        for k in original:
            if k not in targets:
                assert original[k]==model[k]==selected[k]
                continue
            for i,s in original[k].items():
                if i in locked:
                    assert s==base[k][i]==model[k][i]
                writer.writerow([labels[int(k)],i,names[i],s,base[k][i],model[k][i],selected[k][i],weights[k]["appearances"][i],i in locked])
            save("draft-"+k+".json",{"class":int(k),"seed":37,"scores":model[k]})
    with (root/"盲测矩阵.csv").open("w",encoding="utf-8-sig",newline="") as f:
        writer=csv.writer(f)
        writer.writerow(["职业","策略",*labels[1:],"平均得分率"])
        for k,r in read("results.json").items():
            for j,arm in enumerate(["old","new"]):
                writer.writerow([labels[int(k)],["原版","训练版"][j],*[f"{r['byOpponent'][str(o)][j]:.2%}" for o in range(1,8)],f"{r[arm]:.2%}"])

if sys.argv[1]=="collect":
    setup()
    collect("train",500,261315000)
elif sys.argv[1]=="fit":
    fit()
    collect("test",250,471215000)
    evaluate()
    export()
elif sys.argv[1]=="report":
    evaluate()
    export()

