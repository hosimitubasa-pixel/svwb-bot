// 只读：对比两张 V 表的系数，以及「删掉敌方场面」的净 ΔV。
// 现役 data/phi-learned-d63new-pw.json vs 训练侧 --drop w.oppBoard 的重训版。
import { readFileSync } from 'node:fs';
import { PHI_VECTOR_NAMES } from '../../src/decide/phi-vector.js';

const TABLES = [
  ['现役', 'data/phi-learned-d63new-pw.json'],
  ['drop-oppBoard', 'logs/tmp_v_noA.json'],
  ['drop-oppBoardAtk', 'logs/tmp_v_noatk.json'],
].map(([label, p]) => [label, JSON.parse(readFileSync(p, 'utf8'))]);
const A = TABLES[0][1];
const a = (m) => m.a ?? m.w;
const out = [];
out.push('表 holdout 对照：' + TABLES.map(([l, m]) => `${l}=${m.holdoutPairAcc?.toFixed(5) ?? m.holdoutPairAcc ?? '?'}`).join('  '));
out.push('');
out.push('idx  名称              ' + TABLES.map(([l]) => l.padStart(17)).join(''));
for (let i = 0; i < PHI_VECTOR_NAMES.length; i += 1) {
  const vals = TABLES.map(([, m]) => Number(a(m)[i]) || 0);
  if (vals.every((v) => Math.abs(v) < 1e-6)) continue;
  out.push(`${String(i).padStart(3)}  ${PHI_VECTOR_NAMES[i].padEnd(18)}${vals.map((v) => v.toFixed(3).padStart(17)).join('')}`);
}
out.push('');
// 删掉敌方场面的净 ΔV：Φ[1] 归一化值 = boardValue(opp)*0.9；B 段是原始 atk/hp/count
const idx = {};
PHI_VECTOR_NAMES.forEach((s, i) => { idx[s] = i; });
const deltaV = (m, phi1, atk, hp, cnt) => {
  const k = a(m);
  return (Number(k[idx['w.oppBoard']]) || 0) * (-phi1)
    + (Number(k[idx['x.oppBoardAtk']]) || 0) * (-atk)
    + (Number(k[idx['x.oppBoardHp']]) || 0) * (-hp)
    + (Number(k[idx['x.oppBoardCount']]) || 0) * (-cnt);
};
const cases = [
  ['单个 3/3', 5.94, 3, 3, 1, 6.60],
  ['单个 5/4 进化', 10.35, 5, 4, 1, 10.35],
  ['案例1 三个进化', 30.96, 14, 14, 3, 30.96],
];
out.push('删掉敌方场面后 ΔV（正数 = V 奖励清场，与 positionValue 同号才对）');
out.push('局面                ' + TABLES.map(([l]) => l.padStart(17)).join('') + '   positionValue');
for (const [label, p1, atk, hp, cnt, pv] of cases) {
  out.push(`${label.padEnd(20)}${TABLES.map(([, m]) => deltaV(m, p1, atk, hp, cnt).toFixed(2).padStart(17)).join('')}${pv.toFixed(2).padStart(15)}`);
}
console.log(out.join('\n'));
