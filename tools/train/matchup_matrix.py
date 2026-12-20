import csv
import gzip
import json
import sys
from collections import Counter, defaultdict
from pathlib import Path


def main():
    counts = defaultdict(Counter)
    seeds = defaultdict(set)
    variants = defaultdict(list)
    opponents = {}
    for directory in map(Path, sys.argv[2:]):
        for path in sorted(directory.glob('*.json.gz')):
            with gzip.open(path, 'rt', encoding='utf8') as f:
                g = json.load(f)
            task = g['task']
            stage, kind = g['stage'], g['kind']
            if g['lambda'] is not None:
                kind += ' λ=' + str(g['lambda'])
            if kind not in variants[stage]:
                variants[stage].append(kind)
            opp = task['oppName']
            opponents[opp] = g['oppIndex']
            key = stage, kind, opp
            sample = (task['seed'], g['seat'])
            if sample in seeds[key]:
                raise ValueError(f'Duplicate {key} {sample}')
            seeds[key].add(sample)
            counts[key][g['winner']] += 1
            counts[stage, kind, '合计'][g['winner']] += 1
    order = ['base','public','forecast','followup']
    labels = dict(zip(order, ['基线','公开反击','关键牌预测','跨回合推演']))
    titles = {'test':'预测与跨回合对照','blind':'训练首测','confirm':'训练独立复验'}
    lines = ['# 连击妖终极4 对战胜率矩阵','',
             '每行的局数为每列各自对局数。各列使用相同的种子和先后手。合计按实际局数汇总，不使用环境权重。胜率按胜局加半数平局除以总局数计算。','']
    prefix = Path(sys.argv[1])
    with prefix.with_suffix('.csv').open('w', encoding='utf-8-sig', newline='') as f:
        writer = csv.writer(f)
        writer.writerow(['阶段','对手','每种配置局数','配置','胜','负','平','胜率'])
        for stage in ['test','blind','confirm']:
            if stage not in variants:
                continue
            cols = order if stage == 'test' else variants[stage]
            lines.extend(['## '+titles[stage],'','|对手|每列局数|'+'|'.join(labels.get(k,k) for k in cols)+'|',
                          '|---|'+'---:|'*(len(cols)+1)])
            for opp in sorted(opponents, key=opponents.get)+['合计']:
                if not counts[stage,'base',opp]:
                    continue
                row = [opp,str(sum(counts[stage,'base',opp].values()))]
                for kind in cols:
                    assert seeds[stage,kind,opp] == seeds[stage,'base',opp], (stage,kind,opp)
                    c = counts[stage,kind,opp]
                    n=sum(c.values())
                    rate=(c['me']+0.5*c['draw'])/n
                    writer.writerow([titles[stage],opp,n,labels.get(kind,kind),c['me'],c['opponent'],c['draw'],f'{rate:.2%}'])
                    row.append(f'{rate:.1%}')
                lines.append('|'+'|'.join(row)+'|')
            lines.append('')
    prefix.with_suffix('.md').write_text('\n'.join(lines), encoding='utf8')


if __name__ == '__main__':
    main()
