"""Offline audit of paired phi features. Run from repository root."""
import csv
import json
import os
from pathlib import Path
from itertools import combinations

os.environ["OPENBLAS_NUM_THREADS"] = "1"
import numpy as np

ROOT = Path("logs/train_v/v5-261217")
DEST = ROOT / "feature-audit"
DEST.mkdir(exist_ok=True)
REPS = 40
SETS = ("comboelf", "midnm", "ctrlroyal")


def load(path):
    return json.loads(path.read_bytes())


def write(file, headers, rows):
    with (DEST / file).open("w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(headers)
        w.writerows(rows)


def forward(x, model):
    h = (x - np.asarray(model["mu"], "f")) / np.asarray(model["sd"], "f")
    for i, layer in enumerate(model["layers"]):
        z = h @ np.asarray(layer["w"], "f").T + np.asarray(layer["b"], "f")
        z = z / (1 + np.exp(-np.clip(z, -80, 80)))
        if i and model["residual"] and h.shape[-1] == z.shape[-1]:
            z += h
        h = z
    return h @ np.asarray(model["wOut"], "f") + model["bOut"]


rows, duplicates, ablations = [], [], []
names = load(ROOT / SETS[0] / "data93.json")["names"]
historical = list(Path("logs/train_v/loop-66d-20261216").glob("*/samples/data.json"))
historical += list(Path("logs/league/elite18-261217").glob("round-[12]/*/data.json"))
historical += [Path("logs/train_v/midnm-kernel-20261217/midnm/data.json")]
history = []
for path in sorted(historical):
    meta = load(path)
    assert meta["names"] == names[:66]
    x = np.memmap(path.with_suffix(".x.f32"), dtype="<f4", mode="r").reshape(-1, 66)
    history.append([path.parent.parent.name + "/" + path.parent.name, len(x), *map(int,np.ptp(x, axis=0)>0)])
write("history.csv", ["历史样本批次", "行数", *names[:66]], history)
hist = np.asarray([r[2:] for r in history]).sum(0)
print("historical",len(history),sum(r[1] for r in history), "always flat",np.where(hist==0)[0])

for deck in SETS:
    d = ROOT / deck
    m = load(d / "d3-93.json")
    assert m["names"] == names and m["act"] == "silu"
    X = np.fromfile(d / "data93.x.f32", "<f4").reshape(-1, 93)
    Y = np.fromfile(d / "data93.y.f32", "<f4").reshape(-1, 5)
    assert np.isfinite(X).all()
    groups = [np.where(Y[:, 1] == i)[0] for i in np.unique(Y[:, 1])]
    varied = np.asarray([np.ptp(X[g],axis=0)>0 for g in groups]).sum(0)
    flat = np.ptp(X,axis=0) == 0
    corr = np.corrcoef(X[:,~flat].T)
    for i,j in combinations(range(len(corr)),2):
        if abs(corr[i,j]) >= .98:
            a,b = np.where(~flat)[0][[i,j]]
            duplicates.append([deck,a,names[a],b,names[b],round(corr[i,j],7)])
    hold = Y[:,2] % m["meta"]["holdEvery"] == 0
    x,y = X[hold],Y[hold]
    gs = [np.where(y[:,1] == i)[0] for i in np.unique(y[:,1])]
    hd = np.asarray([np.ptp(x[g],axis=0)>0 for g in gs]).sum(0)
    a,b = np.where((y[:,1,None]==y[:,1]) & ((y[:,0,None]>y[:,0]) |
                     ((y[:,0,None]==y[:,0]) & (y[:,4,None]>y[:,4]))))

    def acc(t):
        s = forward(t,m).reshape(-1,len(y))
        return 100*((s[:,a]>s[:,b])+0.5*(s[:,a]==s[:,b])).mean(1)

    ref = acc(x)[0]
    assert abs(ref/100-m["train"]["holdAcc"]) < 1e-6
    rng = np.random.default_rng(261217)
    perms = np.tile(np.arange(len(y)),(REPS,1))
    for p in perms:
        for g in gs:
            p[g] = rng.permutation(g)

    def evaluate(cols):
        z = x.copy()
        z[:,cols] = np.asarray(m["mu"])[cols]
        mask = ref - acc(z)[0]
        if not hd[cols].any():
            return 0.,mask
        z = np.tile(x,(REPS,1,1))
        z[:,:,cols] = x[perms][:,:,cols]
        return ref - acc(z.reshape(-1,93)).mean(),mask

    for j,n in enumerate(names):
        delta,mask = evaluate([j])
        rows.append([deck,j,n,len(X),float(X[:,j].min()),float(X[:,j].max()),len(groups),varied[j],len(gs),hd[j],
                     round(delta,4),round(mask,4),hist[j] if j<66 else ""])
    for tag,cols in {"全部新增":list(range(66,93)), "纹章分桶":list(range(66,75)),
                     "场面分布":list(range(75,81)), "护符倒计时":[81,82,83],
                     "手牌与牌库":[84,85,86,87], "对方资源":[88,89,90],
                     "爆发预测":[91,92], "职业":list(range(44,51)),
                     "血量":[2,3,7,8], "纹章总数":[33,65]}.items():
        p,q=evaluate(cols)
        ablations.append([deck,tag,len(a),round(ref,4),round(p,4),round(q,4)])
    print(deck,len(X),len(groups),len(gs),len(a),ref,"flat",flat.sum(),"context",sum(~flat&(varied==0)),"varies",sum(varied>0))
write("features.csv",["卡组","索引","特征","行数","最小","最大","总决策组","组内变化组","留出组","留出变化组","组内置换下降pp","均值遮蔽下降pp","历史变化批次数"],rows)
write("groups.csv",["卡组","特征组","留出比较对","原准确率%","组内置换下降pp","均值遮蔽下降pp"],ablations)
write("correlations.csv",["卡组","索引1","名称1","索引2","名称2","相关系数"],duplicates)
