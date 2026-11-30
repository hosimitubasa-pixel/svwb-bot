// 打印 deck130 V 表的全部 Φ 维度系数，量化「敌方 vs 我方场面」的隐含汇率。
// 目的：判断「修汇率」这条路（调 V 表 a 数组单个系数）是否可行、需要改哪几维。
import { PHI_VECTOR_NAMES } from '../../src/decide/phi-vector.js';
import { loadPhiModel } from '../../src/decide/phi-learned.js';
import { VALUE } from '../../src/decide/heuristic.js';

const m = loadPhiModel('data/phi-learned-d130-pw.json');
const a = m.a ?? [];
console.log('V 表 = data/phi-learned-d130-pw.json');
console.log('b =', m.b, ' scale =', m.scale, ' center =', m.center);
console.log('Φ 维度数 =', PHI_VECTOR_NAMES.length, ' a.length =', a.length);
console.log('VALUE.unitWeight =', VALUE.unitWeight, ' VALUE.oppUnitDiscount =', VALUE.oppUnitDiscount);
console.log('VALUE.faceDamage =', VALUE.faceDamage, ' VALUE.selfDamage =', VALUE.selfDamage);

const rows = PHI_VECTOR_NAMES.map((n, i) => ({ i, n, w: Number(a[i] ?? 0) }));
console.log('\n--- 按 |系数| 降序 ---');
for (const r of [...rows].sort((x, y) => Math.abs(y.w) - Math.abs(x.w))) {
  console.log(`  [${String(r.i).padStart(2)}] ${r.n.padEnd(18)} ${r.w.toFixed(6).padStart(12)}`);
}

const get = (n) => Number(a[PHI_VECTOR_NAMES.indexOf(n)] ?? 0);
console.log('\n--- 场面汇率诊断 ---');
const myB = get('w.myBoard');
const oppB = get('w.oppBoard');
console.log(`w.myBoard  = ${myB.toFixed(6)}`);
console.log(`w.oppBoard = ${oppB.toFixed(6)}`);
console.log(`加权口径：敌方 1 点场面价值 / 我方 1 点 = |w.oppBoard| / w.myBoard = ${(Math.abs(oppB) / Math.abs(myB || 1)).toFixed(4)}`);
console.log(`  （还要乘 oppUnitDiscount=${VALUE.oppUnitDiscount} ⇒ 实际汇率 ${(Math.abs(oppB) / Math.abs(myB || 1) * NUMBER_SAFE(VALUE.oppUnitDiscount)).toFixed(4)}）`);

function NUMBER_SAFE(x) {
  const v = Number(x);
  return Number.isFinite(v) ? v : 1;
}

for (const [mn, on] of [['x.myBoardAtk', 'x.oppBoardAtk'], ['x.myBoardHp', 'x.oppBoardHp'], ['x.myBoardCount', 'x.oppBoardCount']]) {
  const mv = get(mn);
  const ov = get(on);
  const ratio = Math.abs(mv) > 1e-12 ? Math.abs(ov) / Math.abs(mv) : NaN;
  console.log(`${mn}=${mv.toFixed(6)}  ${on}=${ov.toFixed(6)}  ⇒ 汇率 ${Number.isFinite(ratio) ? ratio.toFixed(4) : 'N/A(我方系数≈0)'}`);
}
