// 在已部署表（32 维）上「只追加 x.combo 一维」并扫描其系数，用于测 combo 的边际价值。
// 做法：其余 32 维权重逐比特照抄 anchor，第 33/34 维分别取 k / 0，b 不变。
// 常数偏移不改变同一决策点内的候选排序，所以不必重新标定。
//
// 用法：
//   node tools/train/tmp_mkcombo.mjs --a data/phi-learned-d11-blend-pw.json \
//     --outdir logs/train --k 2,4,6,8,10
import { readFileSync, writeFileSync } from 'node:fs';
import { PHI_VECTOR_NAMES } from '../../src/decide/phi-vector.js';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
};
const A = String(arg('a', ''));
const OUTDIR = String(arg('outdir', 'logs/train'));
const KS = String(arg('k', '2,4,6,8,10'))
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((v) => Number.isFinite(v));
if (!A) throw new Error('--a 必填（锚点表）');

const raw = JSON.parse(readFileSync(A, 'utf8'));
if (!Array.isArray(raw.names)) throw new Error('锚点表缺 names');
const anchorW = new Map(raw.names.map((n, i) => [n, Number(raw.w?.[i]) || 0]));
// 锚点必须是当前 Φ 维度的前缀，否则名字对不齐
PHI_VECTOR_NAMES.slice(0, raw.names.length).forEach((n, i) => {
  if (raw.names[i] !== n) throw new Error(`锚点表第 ${i} 维名不符：${raw.names[i]} vs ${n}`);
});

const names = PHI_VECTOR_NAMES.slice();
for (const k of KS) {
  const w = names.map((n) => (n === 'x.combo' ? k : anchorW.get(n) ?? 0));
  const out = {
    version: 3,
    kind: 'linear',
    hidden: 0,
    names,
    mu: new Array(names.length).fill(0),
    sd: new Array(names.length).fill(1),
    zeroed: raw.zeroed ?? [],
    dropped: [],
    w,
    b: Number(raw.b) || 0,
    train: raw.train ?? null,
    meta: {
      kind: 'combo-sweep',
      a: A,
      k,
      wn: Math.sqrt(w.reduce((s, x) => s + x * x, 0)),
      note: 'anchor 32 维逐比特照抄，只追加 x.combo=k（x.myDeckFollowerBody=0）',
    },
  };
  const p = `${OUTDIR}/phi_combo_k${k}.json`;
  writeFileSync(p, JSON.stringify(out, null, 1), 'utf8');
  console.log(`[combo] k=${k} -> ${p}  |w| ${out.meta.wn.toFixed(3)}`);
}
