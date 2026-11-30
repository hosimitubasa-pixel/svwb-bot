"""把多份 pairwise 采集拼成一份（训练用）。

为什么需要拼接：镜像数据（pw_d63new，1200 局全内战）教会 V 内战排序，
异卡组数据（pw_d63v5，含快攻梦魇/打脸龙/组合妖/海盗皇家）才含「被抢脸」的局面；
单用任一份都在评测分布上失衡——前者让 V 从未见过换场压力，后者让 V 丢掉内战。

拼接时必须整体偏移 `dpid`(y[:,1]) 与 `gid`(y[:,2])：
`tmp_pairwise_train.py::groups()` 按 dpid 分组、holdout 按 gid 切分，
两批数据都从 0 各自起号，直接拼会把不同局面塞进同一组——
于是 pairwise 偏好变成「跨局面比较」，holdout 会莫名掉几个点且查不出原因。
这类错不会抛异常，只会静默污染标签。
"""
import json
import sys
from pathlib import Path

import numpy as np


def load(p):
    info = json.loads(Path(p + '.json').read_text(encoding='utf-8'))
    dim = int(info['dim'])
    x = np.fromfile(p + '.x.f32', dtype=np.float32).reshape(-1, dim)
    y = np.fromfile(p + '.y.f32', dtype=np.float32).reshape(-1, 5)
    assert x.shape[0] == y.shape[0], (p, x.shape, y.shape)
    return info, x, y


def main():
    parts = sys.argv[1:-1]
    out = sys.argv[-1]
    if len(parts) < 2:
        raise SystemExit('至少两份输入：<src1> <src2> ... <out>')
    infos, xs, ys = [], [], []
    names = None
    for p in parts:
        info, x, y = load(p)
        if names is None:
            names = info['names']
        assert info['names'] == names, f'{p} 的维度名与首批不一致，不能拼接'
        infos.append(info)
        xs.append(x)
        ys.append(y)

    base_dp = 0
    base_g = 0
    for k, y in enumerate(ys):
        if k > 0:
            y[:, 1] += base_dp
            y[:, 2] += base_g
        base_dp = int(y[:, 1].max()) + 1
        base_g = int(y[:, 2].max()) + 1

    x = np.concatenate(xs, 0)
    y = np.concatenate(ys, 0)
    x.astype(np.float32).tofile(out + '.x.f32')
    y.astype(np.float32).tofile(out + '.y.f32')

    info = dict(infos[0])
    info.update(
        {
            'mode': 'pairwise-counterfactual-merged',
            'games': sum(i['games'] for i in infos),
            'mainWin': sum(i['mainWin'] for i in infos),
            'mainLoss': sum(i['mainLoss'] for i in infos),
            'mainDraw': sum(i['mainDraw'] for i in infos),
            'forks': sum(i['forks'] for i in infos),
            'samples': int(x.shape[0]),
            'pairs': sum(i['pairs'] for i in infos),
            'sources': [str(p) for p in parts],
            'deckMode': 'merged',
            'drop': {
                k: sum(i['drop'].get(k, 0) for i in infos)
                for k in ('replayFailed', 'rejected', 'draw', 'groupsWithNoPreference')
            },
            'warns': [],
            'totalSec': round(sum(i.get('totalSec', 0) for i in infos), 1),
        }
    )
    Path(out + '.json').write_text(
        json.dumps(info, ensure_ascii=False, indent=2), encoding='utf-8'
    )
    print(f"[merge] {out}  samples={x.shape[0]}  pairs={info['pairs']}  games={info['games']}")
    for i, p in enumerate(parts):
        print(
            f"   {p}: samples={xs[i].shape[0]}  deckMode={infos[i].get('deckMode')}"
            f"  weights={infos[i].get('weights')}"
        )


main()
