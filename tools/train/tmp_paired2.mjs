// 多批 bench 结果的合并配对检验：把若干 (anchor, variant) 文件对里逐 seed 差值拼在一起再算 t。
// 用途：单批 seed 太少（8 个）时扩大统计力，同时避免不同 seed 批次的均值混在一起比。
// 用法：node tools/train/tmp_paired2.mjs --pairs a1.json:b1.json,a2.json:b2.json --labelA anchor --labelB d11c
import { readFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
};

const PAIRS = String(arg('pairs', ''))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => {
    const [a, b] = s.split(':');
    if (!a || !b) throw new Error(`坏的文件对：${s}`);
    return [a, b];
  });
const LABEL_A = String(arg('labelA', 'A'));
const LABEL_B = String(arg('labelB', 'B'));
if (!PAIRS.length) throw new Error('--pairs 必填（a.json:b.json,...）');

const load = (f) => {
  const j = JSON.parse(readFileSync(f, 'utf8'));
  const arm = j.summary?.[0];
  if (!arm) throw new Error(`${f} 里没有 summary[0]`);
  return { seeds: j.seeds, games: j.games, perSeed: arm.perSeed };
};

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sd = (xs) => {
  if (xs.length < 2) return NaN;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
};

const diffs = [];
let gamesPerSeed = null;
for (const [fa, fb] of PAIRS) {
  const A = load(fa);
  const B = load(fb);
  if (A.seeds.length !== B.seeds.length || A.seeds.some((s, i) => s !== B.seeds[i])) {
    throw new Error(`seed 列表不一致：${fa} vs ${fb}`);
  }
  if (gamesPerSeed === null) gamesPerSeed = A.games;
  else if (gamesPerSeed !== A.games) throw new Error(`各批每 seed 局数不同（${gamesPerSeed} vs ${A.games}）`);
  for (let i = 0; i < A.perSeed.length; i += 1) diffs.push(B.perSeed[i] - A.perSeed[i]);
}

const n = diffs.length;
const md = mean(diffs);
const se = sd(diffs) / Math.sqrt(n);
const t = se > 0 ? md / se : NaN;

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
function betacf(a, b, x) {
  const MAXIT = 200;
  const EPS = 3e-12;
  const FPMIN = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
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
  const bt = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? (bt * betacf(a, b, x)) / a : 1 - (bt * betacf(b, a, 1 - x)) / b;
}
const p2 = betai(n / 2, 0.5, n / (n + t * t));

console.log(`${LABEL_B} - ${LABEL_A} 合并配对检验（${PAIRS.length} 批，n=${n} seed × ${gamesPerSeed} 局 = ${n * gamesPerSeed} 局/臂）`);
for (const [fa, fb] of PAIRS) console.log(`  ${fa} : ${fb}`);
console.log(`  配对均值差 ${md >= 0 ? '+' : ''}${md.toFixed(2)}pp   配对SE ${se.toFixed(2)}   t=${t.toFixed(2)} (df=${n - 1})   双尾 p=${p2.toFixed(4)}`);
const up = diffs.filter((x) => x > 0).length;
const down = diffs.filter((x) => x < 0).length;
const flat = diffs.filter((x) => x === 0).length;
console.log(`  方向：${up} 升 / ${down} 降 / ${flat} 平`);
