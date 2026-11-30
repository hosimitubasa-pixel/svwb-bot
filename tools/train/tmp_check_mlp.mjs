// 校验 phi-learned.js 的 MLP 推理分支：这条路径在 MLP 表出现之前从未被真实数据跑过，
// 一旦加载器折叠错了，部署侧的 V 会静默变成另一个函数，bench 的结论就全不可信。
//
// 用法：node tools/train/tmp_check_mlp.mjs [表路径]
import { readFileSync } from 'node:fs';
import { loadPhiModel, phiLearnedScore } from '../../src/decide/phi-learned.js';
import { PHI_VECTOR_DIM } from '../../src/decide/phi-vector.js';

const argv = process.argv.slice(2);
const path = argv[0] ?? 'data/phi-learned-d63v2-mlp.json';
const raw = JSON.parse(readFileSync(path, 'utf8'));
const m = loadPhiModel(path);

console.log(`表 ${path}`);
console.log(`  kind=${m.kind} hidden=${m.hidden ?? 0} dim=${raw.names.length} ` +
  `holdout=${raw.meta?.holdoutPairAcc?.toFixed(4) ?? '?'} scale=${raw.meta?.scale?.toFixed(4) ?? '?'}`);

if (raw.kind !== 'mlp') {
  console.log('  [跳过] 不是 MLP 表');
  process.exit(0);
}
if (raw.names.length !== PHI_VECTOR_DIM) {
  console.error(`  [败] 维度 ${raw.names.length} != ${PHI_VECTOR_DIM}`);
  process.exit(1);
}

// 参考实现：不复用 phiLearnedScore，直接按表字段定义的公式重算
function ref(vec) {
  const H = raw.w1.length;
  let out = raw.b2;
  for (let h = 0; h < H; h += 1) {
    let z = raw.b1[h];
    const row = raw.w1[h];
    for (let i = 0; i < vec.length; i += 1) {
      z += row[i] * ((vec[i] - raw.mu[i]) / raw.sd[i]);
    }
    out += raw.w2[h] * (z > 0 ? z : 0);
  }
  return out;
}

// 确定性伪随机向量（避免每次跑出不同结论）
function rnd(seed) {
  let s = seed >>> 0;
  const v = [];
  for (let i = 0; i < PHI_VECTOR_DIM; i += 1) {
    s = (s * 1664525 + 1013904223) >>> 0;
    v.push(((s >>> 8) % 20000) / 1000 - 10);
  }
  return Float32Array.from(v);
}

let worst = 0;
for (let k = 1; k <= 8; k += 1) {
  const v = rnd(k * 7919);
  const a = phiLearnedScore(v, m);
  const b = ref(v);
  worst = Math.max(worst, Math.abs(a - b));
}
console.log(`  最大偏差 ${worst.toExponential(3)}（要求 < 1e-4）`);

// --drop 的维必须在部署时也不影响打分，否则清零只是训练侧的一厢情愿
const drop = raw.zeroed ?? [];
if (drop.length) {
  const v = rnd(424242);
  const before = phiLearnedScore(v, m);
  const v2 = Float32Array.from(v);
  for (const nm of drop) {
    const i = raw.names.indexOf(nm);
    if (i >= 0) v2[i] = 123.456;
  }
  const after = phiLearnedScore(v2, m);
  const dv = Math.abs(before - after);
  console.log(`  zeroed ${drop.length} 维被扰动后打分变化 ${dv.toExponential(3)}（要求 ≈0）`);
  if (dv > 1e-6) {
    console.error('  [败] zeroed 维仍在参与打分');
    process.exit(1);
  }
}

// 非零维度普查：整列为 0 的输入维说明该特征在训练里没被用到
const colAbs = raw.w1[0].map((_, i) => raw.w1.reduce((s, row) => s + Math.abs(row[i]), 0));
const dead = raw.names.filter((_, i) => colAbs[i] < 1e-9);
console.log(`  第一层整列为 0 的维 ${dead.length}：${dead.join(',') || 'none'}`);

if (worst < 1e-4) console.log('  [通过] MLP 推理与表定义一致');
else {
  console.error('  [败] MLP 推理与表定义不一致');
  process.exit(1);
}
