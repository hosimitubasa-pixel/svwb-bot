// 对比两张 V(Φ) 线性表的折算系数 a_i（loadPhiModel 口径：a_i = w_i/|sd_i|）。
// 用法：node tools/train/tmp_cmp_w.mjs --a <anchor.json> --b <new.json> [--top 12]
import { readFileSync } from 'node:fs';
import { PHI_VECTOR_DIM } from '../../src/decide/phi-vector.js';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
};

function fold(path) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const names = Array.isArray(raw.names) ? raw.names : [];
  const n = names.length || Number(raw.dim) || PHI_VECTOR_DIM;
  const a = new Float64Array(n);
  const sdOut = [];
  for (let i = 0; i < n; i += 1) {
    const sdj = Math.abs(Number(raw.sd?.[i] ?? 1)) || 1;
    a[i] = (Number(raw.w?.[i]) || 0) / sdj;
    if (sdj < 0.99 || sdj > 1.01) sdOut.push(`${names[i]}=${sdj.toFixed(3)}`);
  }
  return { names, a, raw, sdOut };
}

const A = fold(String(arg('a', '')));
const B = fold(String(arg('b', '')));
const TOP = Number(arg('top', 12));
const n = Math.min(A.names.length, B.names.length);

const normA = Math.sqrt(A.a.reduce((s, v) => s + v * v, 0)) || 1;
const normB = Math.sqrt(B.a.reduce((s, v) => s + v * v, 0)) || 1;
let dot = 0;
for (let i = 0; i < n; i += 1) dot += A.a[i] * B.a[i];
const cos = dot / (normA * normB);

console.log(`A=${arg('a', '')}  |a|=${normA.toFixed(3)}  n=${A.names.length}`);
console.log(`B=${arg('b', '')}  |a|=${normB.toFixed(3)}  n=${B.names.length}`);
console.log(`cos(A,B)=${cos.toFixed(4)}`);
if (A.sdOut.length) console.log(`A sd≠1: ${A.sdOut.join(' ')}`);
if (B.sdOut.length) console.log(`B sd≠1: ${B.sdOut.join(' ')}`);

const rows = [];
for (let i = 0; i < n; i += 1) {
  rows.push({ i, name: A.names[i] ?? `#${i}`, a: A.a[i], b: B.a[i], d: B.a[i] - A.a[i] });
}
rows.sort((x, y) => Math.abs(y.d) - Math.abs(x.d));
console.log(`\n-- 变化最大的 ${TOP} 维（B-A）--`);
console.log('idx name                            a_anchor     a_new      delta');
for (const r of rows.slice(0, TOP)) {
  console.log(
    `${String(r.i).padStart(3)} ${r.name.padEnd(30)} ${r.a.toFixed(4).padStart(10)} ${r.b.toFixed(4).padStart(10)} ${r.d.toFixed(4).padStart(10)}`,
  );
}
console.log(`\n-- 按 |a_new| 排序前 ${TOP}（新表真正在用的维度）--`);
const byB = rows.slice().sort((x, y) => Math.abs(y.b) - Math.abs(x.b));
for (const r of byB.slice(0, TOP)) {
  console.log(`${String(r.i).padStart(3)} ${r.name.padEnd(30)} a_new ${r.b.toFixed(4).padStart(10)}  a_anchor ${r.a.toFixed(4).padStart(10)}`);
}
