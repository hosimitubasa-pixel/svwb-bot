// 两个 bench --out JSON 做配对检验（同一 seed = 同一组开局）。
// 用法：node tools/train/tmp_paired.mjs logs/tmp_sig15.json logs/tmp_sig4.json [A名] [B名]
import { readFileSync } from 'node:fs';

const [fileA, fileB, labelA = 'A', labelB = 'B'] = process.argv.slice(2);
if (!fileA || !fileB) {
  console.error('用法: node tools/train/tmp_paired.mjs <A.json> <B.json> [A名] [B名]');
  process.exit(2);
}

const load = (f) => {
  const j = JSON.parse(readFileSync(f, 'utf8'));
  const arm = j.summary?.[0];
  if (!arm) throw new Error(`${f} 里没有 summary[0]`);
  return { seeds: j.seeds, games: j.games, arm: arm.arm, mean: arm.mean, perSeed: arm.perSeed };
};
const A = load(fileA);
const B = load(fileB);

if (A.seeds.length !== B.seeds.length || A.seeds.some((s, i) => s !== B.seeds[i])) {
  console.error(`seed 列表不一致，无法配对：\n  A=${A.seeds.join(',')}\n  B=${B.seeds.join(',')}`);
  process.exit(2);
}
if (A.games !== B.games) console.error(`警告：每 seed 局数不同（A=${A.games}, B=${B.games}）`);

const n = A.perSeed.length;
const diffs = B.perSeed.map((v, i) => v - A.perSeed[i]);
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sd = (xs) => {
  if (xs.length < 2) return NaN;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
};
const md = mean(diffs);
const sdd = sd(diffs);
const se = sdd / Math.sqrt(n);
const t = se > 0 ? md / se : NaN;

// 双尾 p（t 分布，df=n-1）：用不完全贝塔函数的连分数展开，够用且不引依赖。
function betacf(a, b, x) {
  const MAXIT = 200;
  const EPS = 3e-12;
  const FPMIN = 1e-300;
  let qab = a + b;
  let qap = a + 1;
  let qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAXIT; m += 1) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}
function betai(a, b, x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x),
  );
  return x < (a + 1) / (a + b + 2) ? (bt * betacf(a, b, x)) / a : 1 - (bt * betacf(b, a, 1 - x)) / b;
}
function logGamma(z) {
  const g = [76.18009172947146, -86.50532032941677, 24.01409824083091,
    -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let x = z;
  let y = z;
  let tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (const c of g) { y += 1; ser += c / y; }
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}
function logBeta(a, b) { return logGamma(a) + logGamma(b) - logGamma(a + b); }
void logBeta;
const p2 = betai(n / 2, 0.5, n / (n + t * t));

console.log(`配对检验：${labelB} - ${labelA}（同 seed 配对，n=${n} seed × ${A.games} 局）`);
console.log(`  ${labelA} 均值 ${A.mean.toFixed(2)}%    ${labelB} 均值 ${B.mean.toFixed(2)}%`);
console.log(`  逐 seed 差值：${diffs.map((x) => (x >= 0 ? '+' : '') + x.toFixed(2)).join(' ')}`);
console.log(`  配对均值差 ${md >= 0 ? '+' : ''}${md.toFixed(2)}pp   配对SE ${se.toFixed(2)}   t=${t.toFixed(2)} (df=${n - 1})   双尾 p=${p2.toFixed(4)}`);
const up = diffs.filter((x) => x > 0).length;
const down = diffs.filter((x) => x < 0).length;
const flat = diffs.filter((x) => x === 0).length;
console.log(`  方向：${up} 升 / ${down} 降 / ${flat} 平`);
