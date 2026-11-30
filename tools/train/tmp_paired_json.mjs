// 配对比较两份 bench json 的 perSeed 胜率（同一批 seed、同一牌组/对手/臂）。
import fs from 'node:fs';

const [, , aPath, bPath] = process.argv;
const A = JSON.parse(fs.readFileSync(aPath, 'utf8'));
const B = JSON.parse(fs.readFileSync(bPath, 'utf8'));
const a = A.summary[0];
const b = B.summary[0];
const pa = a.perSeed;
const pb = b.perSeed;
const n = Math.min(pa.length, pb.length);
const d = [];
for (let i = 0; i < n; i += 1) d.push(pb[i] - pa[i]);
const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
const md = mean(d);
const sd = Math.sqrt(d.reduce((s, x) => s + (x - md) ** 2, 0) / (n - 1));
const se = sd / Math.sqrt(n);
const t = md / se;

console.log(`A ${aPath}  mean=${a.mean.toFixed(2)}  (${a.arm})`);
console.log(`B ${bPath}  mean=${b.mean.toFixed(2)}  (${b.arm})`);
console.log(`配对差 (B−A) = ${md >= 0 ? '+' : ''}${md.toFixed(2)}pp  SD=${sd.toFixed(2)}  SE=${se.toFixed(2)}  t=${t.toFixed(2)}  n=${n}`);
console.log('逐 seed:');
for (let i = 0; i < n; i += 1) {
  const flag = Math.abs(d[i]) >= 5 ? '  <<' : '';
  console.log(`  ${A.seeds?.[i] ?? i}  A=${pa[i].toFixed(1)}  B=${pb[i].toFixed(1)}  Δ=${d[i] >= 0 ? '+' : ''}${d[i].toFixed(1)}${flag}`);
}
