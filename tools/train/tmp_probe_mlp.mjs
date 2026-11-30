// 诊断工具：对比不同 V 表在真实叶面上的
//   (a) 输出分布（是否量纲/形状对齐 anchor）
//   (b) pairwise holdout accuracy（是否真的比线性表更会排序）
//
// 用法：
//   node tools/train/tmp_probe_mlp.mjs --holdAcc \
//     --srcs logs/train/pw_d142pool,logs/train/pw_d142pool_1,... \
//     --models data/phi-learned-d11-pw.json,data/phi-learned-d142-mlp10.json
import { readFileSync } from 'node:fs';
import { PHI_VECTOR_DIM } from '../../src/decide/phi-vector.js';
import { loadPhiModel, phiLearnedScore } from '../../src/decide/phi-learned.js';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
};
const SRC_ALL = String(arg('srcs', 'logs/train/pw_d142pool')).split(',').filter(Boolean);
const MODELS = String(arg('models', '')).split(',').filter(Boolean);
const HOLD_EVERY = Number(arg('hold-every', 5));
const REPORT_ACC = argv.includes('--holdAcc');
const STRIDE = 1000000;

function readF32(path) {
  const buf = readFileSync(path);
  const out = new Float32Array(buf.length >> 2);
  for (let k = 0; k < out.length; k += 1) out[k] = buf.readFloatLE(k << 2);
  return out;
}

// ---- 载入所有分片 ----
let X = null;
let Y = null;
{
  const xs = [];
  const ys = [];
  SRC_ALL.forEach((p, si) => {
    const x = readF32(`${p}.x.f32`);
    const y = readF32(`${p}.y.f32`);
    const m = x.length / PHI_VECTOR_DIM;
    if (y.length !== m * 5) throw new Error(`${p} y 长度不符`);
    for (let i = 0; i < m; i += 1) {
      y[i * 5 + 1] += si * STRIDE;
      y[i * 5 + 2] += si * STRIDE;
    }
    xs.push(x);
    ys.push(y);
  });
  const total = xs.reduce((s, a) => s + a.length, 0);
  X = new Float32Array(total);
  let off = 0;
  for (const a of xs) {
    X.set(a, off);
    off += a.length;
  }
  const ytot = ys.reduce((s, a) => s + a.length, 0);
  Y = new Float32Array(ytot);
  off = 0;
  for (const a of ys) {
    Y.set(a, off);
    off += a.length;
  }
}
const n = X.length / PHI_VECTOR_DIM;
console.log(`[data] shards=${SRC_ALL.length} samples=${n}`);

// ---- 逐样本分数 ----
const scores = new Map();
for (const m of MODELS) {
  const model = loadPhiModel(m);
  const v = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    v[i] = phiLearnedScore(X.subarray(i * PHI_VECTOR_DIM, (i + 1) * PHI_VECTOR_DIM), model);
  }
  scores.set(m, { v, kind: model.kind, hidden: model.hidden ?? 0 });
  const vals = Array.from(i => v[i]);
  const sorted = Float64Array.from(v).sort();
  let sum = 0;
  for (const x of sorted) sum += x;
  const mean = sum / n;
  let v2 = 0;
  for (const x of sorted) v2 += (x - mean) ** 2;
  const sd = Math.sqrt(v2 / n);
  const q = (p) => sorted[Math.min(n - 1, Math.floor(p * (n - 1)))];
  console.log(
    `${m}\n  kind=${model.kind} hidden=${model.hidden ?? 0} mean=${mean.toFixed(3)} sd=${sd.toFixed(3)} ` +
      `min=${sorted[0].toFixed(1)} max=${sorted[n - 1].toFixed(1)} p1=${q(0.01).toFixed(2)} ` +
      `p5=${q(0.05).toFixed(2)} p50=${q(0.5).toFixed(2)} p95=${q(0.95).toFixed(2)} p99=${q(0.99).toFixed(2)}`,
  );
  void vals;
}

if (!REPORT_ACC) process.exit(0);

// ---- 生成偏好对：同 dpid 内按 (胜负, hp) 排序后取相邻 ----
const order = [];
for (let i = 0; i < n; i += 1) order.push(i);
order.sort((a, b) => {
  const da = Y[a * 5 + 1];
  const db = Y[b * 5 + 1];
  if (da !== db) return da - db;
  if (Y[a * 5] !== Y[b * 5]) return Y[b * 5] - Y[a * 5];
  return Y[b * 5 + 4] - Y[a * 5 + 4];
});
const PAIRS_PER_GROUP = Number(arg('pairs-per-group', 30));
const pa = [];
const pb = [];
{
  let s = 0;
  while (s < n) {
    let e = s + 1;
    while (e < n && Y[order[e] * 5 + 1] === Y[order[s] * 5 + 1]) e += 1;
    const m = e - s;
    const K = Math.min(PAIRS_PER_GROUP, m - 1);
    for (let k = 1; k <= K; k += 1) {
      for (let i = s; i + k < e; i += 1) {
        const a = order[i];
        const b = order[i + k];
        const ya = Y[a * 5];
        const yb = Y[b * 5];
        if (ya === yb && Y[a * 5 + 4] === Y[b * 5 + 4]) continue;
        pa.push(a);
        pb.push(b);
      }
    }
    s = e;
  }
}
const nPairs = pa.length;
let holdN = 0;
for (let k = 0; k < nPairs; k += 1) {
  const ha = Math.round(Y[pa[k] * 5 + 2]) % HOLD_EVERY === 0;
  const hb = Math.round(Y[pb[k] * 5 + 2]) % HOLD_EVERY === 0;
  if (ha || hb) holdN += 1;
}
console.log(`[pairs] total=${nPairs} train=${nPairs - holdN} hold=${holdN}`);

const phiLeaf = (i) => Y[i * 5 + 3];
const report = [];
for (const [m, s] of scores.entries()) {
  const acc = (sel) => {
    let ok = 0;
    let tot = 0;
    for (let k = 0; k < nPairs; k += 1) {
      const ha = Math.round(Y[pa[k] * 5 + 2]) % HOLD_EVERY === 0;
      const hb = Math.round(Y[pb[k] * 5 + 2]) % HOLD_EVERY === 0;
      const hold = ha || hb;
      if (sel === 'hold' ? !hold : hold) continue;
      const d = s.v[pa[k]] - s.v[pb[k]];
      if (d > 0) ok += 1;
      else if (d === 0) ok += 0.5;
      tot += 1;
    }
    return tot ? ok / tot : 0;
  };
  const r = { model: m, kind: s.kind, hidden: s.hidden, accAll: acc('all'), accTrain: acc('train'), accHold: acc('hold') };
  report.push(r);
}
let ok = 0;
let tot = 0;
for (let k = 0; k < nPairs; k += 1) {
  const d = phiLeaf(pa[k]) - phiLeaf(pb[k]);
  if (d > 0) ok += 1;
  else if (d === 0) ok += 0.5;
  tot += 1;
}
report.push({ model: '(leaf Φ only, no V)', kind: 'phi', hidden: 0, accAll: ok / tot, accTrain: NaN, accHold: NaN });
for (const r of report) {
  console.log(
    `${r.model.padEnd(46)} kind=${String(r.kind).padEnd(7)} h=${String(r.hidden).padEnd(3)} ` +
      `all=${r.accAll.toFixed(4)} train=${Number.isNaN(r.accTrain) ? '  n/a ' : r.accTrain.toFixed(4)} ` +
      `hold=${Number.isNaN(r.accHold) ? '  n/a ' : r.accHold.toFixed(4)}`,
  );
}
