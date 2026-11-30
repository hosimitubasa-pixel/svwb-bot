// 两个 tmp_cross*.txt 的逐对手配对比较：mean / Δ / SE / t / 正负格数。
// 用法：node tools/train/tmp_paircross.mjs tmp_cross130c.txt tmp_cross140b.txt
import { readFileSync } from 'node:fs';

const [aPath, bPath] = process.argv.slice(2);
if (!aPath || !bPath) {
  console.log('用法: node tools/train/tmp_paircross.mjs <A.txt> <B.txt>');
  process.exit(1);
}

function parse(p) {
  const txt = readFileSync(p, 'utf8');
  const re = /^\s*(\d+)\s+([\d.]+)\s+(\d+)张\s+(.+)$/;
  const m = new Map();
  for (const line of txt.split(/\r?\n/)) {
    const g = re.exec(line);
    if (!g) continue;
    // 表格里同一对手可能出现两次（最弱/最强两个榜），取第一次
    const i = Number(g[1]);
    if (!m.has(i)) m.set(i, { wr: Number(g[2]), n: Number(g[3]), name: g[4].trim() });
  }
  return m;
}

const A = parse(aPath);
const B = parse(bPath);
const common = [...A.keys()].filter((k) => B.has(k)).sort((x, y) => x - y);

const diffs = [];
let sa = 0;
let sb = 0;
for (const k of common) {
  const a = A.get(k).wr;
  const b = B.get(k).wr;
  sa += a; sb += b;
  diffs.push({ i: k, a, b, d: b - a, name: A.get(k).name });
}

const n = diffs.length;
const meanA = sa / n;
const meanB = sb / n;
const meanD = diffs.reduce((s, x) => s + x.d, 0) / n;
const sd = Math.sqrt(diffs.reduce((s, x) => s + (x.d - meanD) ** 2, 0) / (n - 1));
const se = sd / Math.sqrt(n);
const t = meanD / se;
const win = diffs.filter((x) => x.d > 0).length;
const lose = diffs.filter((x) => x.d < 0).length;
const tie = n - win - lose;

console.log(`A = ${aPath}   对手 ${A.size}`);
console.log(`B = ${bPath}   对手 ${B.size}`);
console.log(`共同对手 ${n}`);
console.log('');
console.log(`A 均值 ${meanA.toFixed(2)}   B 均值 ${meanB.toFixed(2)}   Δ ${meanD >= 0 ? '+' : ''}${meanD.toFixed(2)}`);
console.log(`SE ${se.toFixed(3)}   t ${t.toFixed(2)}   95%CI [${(meanD - 1.96 * se).toFixed(2)}, ${(meanD + 1.96 * se).toFixed(2)}]`);
console.log(`正 ${win} 格 / 负 ${lose} 格 / 平 ${tie} 格`);
console.log('');

diffs.sort((x, y) => x.d - y.d);
console.log('最差 12 格（B 相对 A 掉最多）：');
for (const x of diffs.slice(0, 12)) {
  console.log(`  ${String(x.i).padStart(3)}  ${x.a.toFixed(2)} -> ${x.b.toFixed(2)}  ${(x.d >= 0 ? '+' : '')}${x.d.toFixed(2)}  ${x.name}`);
}
console.log('');
console.log('最好 12 格（B 相对 A 涨最多）：');
for (const x of diffs.slice(-12).reverse()) {
  console.log(`  ${String(x.i).padStart(3)}  ${x.a.toFixed(2)} -> ${x.b.toFixed(2)}  ${(x.d >= 0 ? '+' : '')}${x.d.toFixed(2)}  ${x.name}`);
}
