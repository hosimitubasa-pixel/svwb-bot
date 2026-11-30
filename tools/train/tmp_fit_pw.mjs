// 线性 V 表训练器：把 pairwise 采集分片（<prefix>.{json,x.f32,y.f32}）训成
// data/phi-learned-*.json（loadPhiModel 可直接读）。
//
// 数据口径（tmp_pairwise.mjs 导出）：
//   x.f32  N × PHI_VECTOR_DIM = ΦVec 各维
//   y.f32  N × 5  = [y 胜负, dpid 决策点编号, gid 局编号, leafPhi 叶局面 Φ 标量, hp 终局血量差]
//
// 设计要点（对齐已部署的 data/phi-learned-d11-pw.json）：
//   1) 在「原始 Φ 空间」训练，不标准化：v(x) = w·x + b。原表 mu=0/sd=1 就是这个口径。
//      （标准化会让近常量维的 1/sd 爆炸，实测 win rate 直接崩到 17.88%）
//   2) pair 概率用温度 T（原表 meta.scale=33.7297）：σ((v_a − v_b)/T)。
//   3) 截距 b 冻结（pairwise 差分会抵消 b，数据对它没有任何约束）：沿用 --init 表的 b，
//      缺省 -101.4707（deck 11 已验证值）。让 b 自由漂移会改变 V 的绝对基准，
//      进而破坏 rollout 叶值 Φ + 1·V 里 V 与 Φ 的配比。
//   4) --init 可用旧表热启动继续训练：新数据只做增量修正，退化风险最小。
//   5) --match-anchor <表>：训练后把 v 的均值/标准差对齐到该表（只改 w 幅度与 b 平移，
//      不改方向）。这样 A/B 实验只差「权重方向」，量纲一致，rollout 里的 Φ+1·V 配比不变。
//
// 用法：
//   node tools/train/tmp_fit_pw.mjs --src logs/train/pw_d11,logs/train/pw_d11b_s1,...,s8 \
//     --init data/phi-learned-d11-pw.json --out data/phi-learned-d11b-pw.json \
//     --deck-index 11 --deck-name 组合妖（进化妖）
import { readFileSync, writeFileSync } from 'node:fs';
import { PHI_VECTOR_DIM, PHI_VECTOR_VERSION } from '../../src/decide/phi-vector.js';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
};

const SRCS = String(arg('src', ''))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const OUT = String(arg('out', 'logs/tmp_fit_pw.json'));
const INIT = String(arg('init', '')).trim();
const EPOCHS = Number(arg('epochs', 400));
const LR = Number(arg('lr', 0.02));
const WD = Number(arg('wd', 1e-6));
const SEED = Number(arg('seed', 1));
const TEMP = Number(arg('temp', 33.7297));
const HOLD_EVERY = Number(arg('hold-every', 5)); // gid % 5 === 0 → holdout
const B0 = Number(arg('b0', -101.47074885433655)); // b 初值（无 --init 时）
const B_FREEZE = arg('freeze-b', '1') !== '0';
const MATCH = String(arg('match-anchor', '')).trim(); // 训练后把 v 的均值/方差对齐到该表
const DECK_INDEX = Number(arg('deck-index', 0));
const DECK_NAME = String(arg('deck-name', ''));
const ZERO = String(
  arg('zero', 'x.terminal,x.turn,x.maxResource,x.myDeckCount,x.oppDeckCount,x.oppHandCount,w.hand,x.oppAmuletCount'),
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
if (!SRCS.length) throw new Error('--src 必填（逗号分隔的前缀列表）');

const dim = PHI_VECTOR_DIM;

// 读 f32：不依赖 Buffer 字节对齐，逐 4 字节读。
function readF32(path) {
  const buf = readFileSync(path);
  const out = new Float32Array(buf.length >> 2);
  for (let k = 0; k < out.length; k += 1) out[k] = buf.readFloatLE(k << 2);
  return out;
}

let names = null;
const Xparts = [];
const Yparts = [];
const partStats = [];
let games = 0;
const STRIDE = 1000000;
SRCS.forEach((p) => {
  const info = JSON.parse(readFileSync(`${p}.json`, 'utf8'));
  if (!names) names = info.names;
  else if (info.names.join(',') !== names.join(',')) throw new Error(`${p} 的 names 与首个分片不一致`);
  const xs = readF32(`${p}.x.f32`);
  const ys = readF32(`${p}.y.f32`);
  if (xs.length % dim !== 0) throw new Error(`${p}.x.f32 长度 ${xs.length} 不是 ${dim} 的整数倍`);
  const n = xs.length / dim;
  if (ys.length !== n * 5) throw new Error(`${p}.y.f32 长度 ${ys.length} != ${n}*5`);
  Xparts.push(xs);
  Yparts.push(ys);
  games += Number(info.games || 0);
  partStats.push({ src: p, samples: n, games: info.games ?? null });
});
if (!names || names.length !== dim) throw new Error(`names 维度不符：${names?.length} != ${dim}`);

const n = Xparts.reduce((s, a) => s + a.length / dim, 0);
const X = new Float32Array(n * dim);
const Y = new Float32Array(n * 5);
{
  let row = 0;
  SRCS.forEach((_, si) => {
    const xs = Xparts[si];
    const ys = Yparts[si];
    const m = xs.length / dim;
    X.set(xs, row * dim);
    const dOff = si * STRIDE;
    for (let i = 0; i < m; i += 1) {
      const o = (row + i) * 5;
      Y[o] = ys[i * 5];
      Y[o + 1] = ys[i * 5 + 1] + dOff;
      Y[o + 2] = ys[i * 5 + 2] + dOff;
      Y[o + 3] = ys[i * 5 + 3];
      Y[o + 4] = ys[i * 5 + 4];
    }
    row += m;
  });
}

// 同 dpid 内生成偏好对：按 (y, hp) 字典序
const byDp = new Map();
for (let i = 0; i < n; i += 1) {
  const d = Y[i * 5 + 1];
  let g = byDp.get(d);
  if (!g) {
    g = [];
    byDp.set(d, g);
  }
  g.push(i);
}
const Pa = [];
const Pb = [];
for (const g of byDp.values()) {
  for (let i = 0; i < g.length; i += 1) {
    for (let j = i + 1; j < g.length; j += 1) {
      const a = g[i];
      const b = g[j];
      const ya = Y[a * 5];
      const yb = Y[b * 5];
      let cmp = 0;
      if (ya !== yb) cmp = ya > yb ? 1 : -1;
      else {
        const ha = Y[a * 5 + 4];
        const hb = Y[b * 5 + 4];
        if (ha > hb) cmp = 1;
        else if (ha < hb) cmp = -1;
      }
      if (cmp === 0) continue;
      if (cmp > 0) {
        Pa.push(a);
        Pb.push(b);
      } else {
        Pa.push(b);
        Pb.push(a);
      }
    }
  }
}
const nPairs = Pa.length;

// train / holdout 按 gid 分组（同一局的样本必在同一侧）
const isHold = new Uint8Array(n);
for (let i = 0; i < n; i += 1) isHold[i] = HOLD_EVERY > 1 && Math.round(Y[i * 5 + 2]) % HOLD_EVERY === 0 ? 1 : 0;
const trainPairs = [];
let nHoldPairs = 0;
for (let k = 0; k < nPairs; k += 1) {
  if (isHold[Pa[k]] || isHold[Pb[k]]) nHoldPairs += 1;
  else trainPairs.push(k);
}

const zeroMask = new Uint8Array(dim);
names.forEach((nm, c) => {
  if (ZERO.includes(nm)) zeroMask[c] = 1;
});

// 初始化：原始尺度 v = w·x + b
const w = new Float64Array(dim);
let b = B0;
let initInfo = `zeros (b=${B0.toFixed(4)})`;
if (INIT) {
  const raw = JSON.parse(readFileSync(INIT, 'utf8'));
  // 允许「旧表是当前维度的前缀」（Φ v2 32 维 → v3 34 维）：按名字对齐，新维取 0。
  // 严格大于才报错——反向（旧代码读新表、或名字对不上）不该静默通过。
  if (!Array.isArray(raw.names) || raw.names.length > dim) {
    throw new Error(`--init 表维度不符：${INIT}`);
  }
  const idx = new Map(raw.names.map((nm, i) => [nm, i]));
  // 按名字对齐，折算成原始尺度系数 a = w/|sd|，c = b − Σ a·mu
  let c0 = Number(raw.b) || 0;
  const a0 = new Array(dim).fill(0);
  let sumAMu = 0;
  names.forEach((nm, c) => {
    const j = idx.get(nm);
    if (j == null) return;
    const sdj = Math.abs(Number(raw.sd?.[j] ?? 1)) || 1;
    const aj = (Number(raw.w?.[j]) || 0) / sdj;
    a0[c] = aj;
    sumAMu += aj * (Number(raw.mu?.[j]) || 0);
  });
  c0 -= sumAMu;
  for (let c = 0; c < dim; c += 1) w[c] = zeroMask[c] ? 0 : a0[c];
  b = c0;
  initInfo = `${INIT} (b=${c0.toFixed(4)})`;
}

function scoreRow(row) {
  let s = b;
  const o = row * dim;
  for (let c = 0; c < dim; c += 1) s += w[c] * X[o + c];
  return s;
}
function meanV(rows) {
  if (!rows.length) return 0;
  let s = 0;
  for (const i of rows) s += scoreRow(i);
  return s / rows.length;
}
function meanLeafPhi() {
  let s = 0;
  for (let i = 0; i < n; i += 1) s += Y[i * 5 + 3];
  return s / n;
}
// 在给定样本行上算 linear(ww,bb) 的均值和标准差
function stat2(rows, ww, bb) {
  if (!rows.length) return { mean: 0, sd: 0 };
  let s1 = 0;
  let s2 = 0;
  for (const i of rows) {
    let s = bb;
    const o = i * dim;
    for (let c = 0; c < dim; c += 1) s += ww[c] * X[o + c];
    s1 += s;
    s2 += s * s;
  }
  const m = s1 / rows.length;
  const varr = Math.max(0, s2 / rows.length - m * m);
  return { mean: m, sd: Math.sqrt(varr) };
}
function pairAcc(sel) {
  let ok = 0;
  let tot = 0;
  for (let k = 0; k < nPairs; k += 1) {
    const hold = isHold[Pa[k]] || isHold[Pb[k]];
    if (sel === 'hold' && !hold) continue;
    if (sel === 'train' && hold) continue;
    const d = scoreRow(Pa[k]) - scoreRow(Pb[k]);
    if (d > 0) ok += 1;
    else if (d === 0) ok += 0.5;
    tot += 1;
  }
  return tot ? ok / tot : 0;
}
function phiAcc() {
  let ok = 0;
  let tot = 0;
  for (let k = 0; k < nPairs; k += 1) {
    const d = Y[Pa[k] * 5 + 3] - Y[Pb[k] * 5 + 3];
    if (d > 0) ok += 1;
    else if (d === 0) ok += 0.5;
    tot += 1;
  }
  return tot ? ok / tot : 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(SEED);
const mW = new Float64Array(dim);
const vW = new Float64Array(dim);
let mB = 0;
let vB = 0;
const B1 = 0.9;
const B2 = 0.999;
const EPS = 1e-8;
const BATCH = 512;
const acc0 = pairAcc('all');
const t0 = Date.now();
let step = 0;
console.log(
  `[fit] init=${initInfo}  samples ${n}  pairs ${nPairs}  acc(all)=${acc0.toFixed(4)}  meanV=${meanV(trainRowsOf()).toFixed(3)}`,
);
function trainRowsOf() {
  const a = [];
  for (let i = 0; i < n; i += 1) if (!isHold[i]) a.push(i);
  return a;
}
for (let ep = 0; ep < EPOCHS; ep += 1) {
  for (let i = trainPairs.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rnd() * (i + 1));
    const t = trainPairs[i];
    trainPairs[i] = trainPairs[j];
    trainPairs[j] = t;
  }
  let lossSum = 0;
  for (let s0 = 0; s0 < trainPairs.length; s0 += BATCH) {
    const end = Math.min(s0 + BATCH, trainPairs.length);
    const gW = new Float64Array(dim);
    let gB = 0;
    const inv = 1 / (end - s0) / TEMP;
    for (let t = s0; t < end; t += 1) {
      const k = trainPairs[t];
      const a = Pa[k];
      const c2 = Pb[k];
      const d = (scoreRow(a) - scoreRow(c2)) / TEMP;
      lossSum += Math.log1p(Math.exp(-Math.abs(d))) + Math.max(-d, 0);
      const p = 1 / (1 + Math.exp(-d));
      const g = -(1 - p) * inv;
      const oa = a * dim;
      const ob = c2 * dim;
      for (let c = 0; c < dim; c += 1) gW[c] += g * (X[oa + c] - X[ob + c]);
      gB += g;
    }
    step += 1;
    const c1 = 1 - Math.pow(B1, step);
    const c2b = 1 - Math.pow(B2, step);
    for (let c = 0; c < dim; c += 1) {
      let gc = zeroMask[c] ? 0 : gW[c] + WD * w[c];
      mW[c] = B1 * mW[c] + (1 - B1) * gc;
      vW[c] = B2 * vW[c] + (1 - B2) * gc * gc;
      w[c] -= (LR * (mW[c] / c1)) / (Math.sqrt(vW[c] / c2b) + EPS);
      if (zeroMask[c]) w[c] = 0;
    }
    mB = B1 * mB + (1 - B1) * gB;
    vB = B2 * vB + (1 - B2) * gB * gB;
    if (!B_FREEZE) b -= (LR * (mB / c1)) / (Math.sqrt(vB / c2b) + EPS);
  }
  if (ep === 0 || (ep + 1) % 100 === 0 || ep === EPOCHS - 1) {
    console.log(
      `[fit] ep ${ep + 1}/${EPOCHS} loss=${(lossSum / Math.max(1, trainPairs.length)).toFixed(4)} ` +
        `trainAcc=${pairAcc('train').toFixed(4)} holdAcc=${pairAcc('hold').toFixed(4)} ${((Date.now() - t0) / 1000).toFixed(1)}s`,
    );
  }
}

// 诊断：V 的绝对量级（不参与决策，仅记录；b 冷冻，故 meanV 只随 w 变化）
const rowsAll = [];
for (let i = 0; i < n; i += 1) rowsAll.push(i);

// 训练后标定（可选）：让 v 的均值/标准差与 anchor 表一致 —— 只改量纲，不改权重方向。
// 这样「换数据」的 A/B 实验不会被 |w| 漂移污染。
let calInfo = 'none';
if (MATCH) {
  const raw = JSON.parse(readFileSync(MATCH, 'utf8'));
  const idx = new Map(raw.names.map((nm, i) => [nm, i]));
  const aw = new Float64Array(dim);
  let ab = Number(raw.b) || 0;
  let sumAMu = 0;
  names.forEach((nm, c) => {
    const j = idx.get(nm);
    if (j == null) return;
    const sdj = Math.abs(Number(raw.sd?.[j] ?? 1)) || 1;
    const aj = (Number(raw.w?.[j]) || 0) / sdj;
    aw[c] = aj;
    sumAMu += aj * (Number(raw.mu?.[j]) || 0);
  });
  ab -= sumAMu;
  const statA = stat2(rowsAll, aw, ab);
  const statM = stat2(rowsAll, w, 0);
  const f = statM.sd > 0 ? statA.sd / statM.sd : 1;
  for (let c = 0; c < dim; c += 1) w[c] = zeroMask[c] ? 0 : w[c] * f;
  b = statA.mean - f * statM.mean;
  calInfo = `anchor=${MATCH} f=${f.toFixed(4)} mean=${statA.mean.toFixed(2)} sd=${statA.sd.toFixed(3)} b=${b.toFixed(4)}`;
}

const mv = meanV(rowsAll);
const mlp = meanLeafPhi();
const w0Norm = Math.sqrt(w.map((x) => x * x).reduce((s, x) => s + x, 0));

const fullAcc = pairAcc('all');
const holdAcc = pairAcc('hold');
const trainAcc = pairAcc('train');
const baseAcc = phiAcc();

const table = {
  // 不再是硬编码 1：v2 表 32 维、v3 表 34 维，版本号要能对上，否则事后分不清
  // 这张表是「旧口径训练」还是「带 E 段两维训练」。加载端只看 names，不校验本字段。
  version: PHI_VECTOR_VERSION,
  kind: 'linear',
  hidden: 0,
  names,
  mu: new Array(dim).fill(0),
  sd: new Array(dim).fill(1),
  zeroed: ZERO,
  dropped: [],
  w: Array.from(w),
  b,
  train: { deckIndex: DECK_INDEX, deckName: DECK_NAME, samples: n, games },
  meta: {
    src: SRCS.join(','),
    kind: 'linear-pairwise',
    init: initInfo,
    samples: n,
    pairs: nPairs,
    trainPairs: trainPairs.length,
    holdoutPairs: nHoldPairs,
    decisionPoints: byDp.size,
    holdoutPairAcc: holdAcc,
    trainPairAcc: trainAcc,
    fullPairAcc: fullAcc,
    phiBaselinePairAcc: baseAcc,
    epochs: EPOCHS,
    lr: LR,
    wd: WD,
    seed: SEED,
    temp: TEMP,
    holdEvery: HOLD_EVERY,
    bMode: B_FREEZE ? 'frozen' : 'free',
    matchAnchor: MATCH || null,
    cal: calInfo,
    meanLeafPhi: mlp,
    meanV: mv,
    wn: w0Norm,
    objective: 'pairwise-logloss over (win, hp-margin) preference, raw-Φ scale, frozen intercept',
    fittedAt: new Date().toISOString(),
    parts: partStats,
  },
};
writeFileSync(OUT, JSON.stringify(table, null, 1), 'utf8');
console.log(
  `[fit] -> ${OUT}\n  samples ${n}  games ${games}  dp ${byDp.size}  pairs ${nPairs} (train ${trainPairs.length} / hold ${nHoldPairs})\n` +
    `  pairAcc full ${fullAcc.toFixed(5)}  train ${trainAcc.toFixed(5)}  hold ${holdAcc.toFixed(5)}  phiBaseline ${baseAcc.toFixed(5)}\n` +
    `  Δhold-vs-phi ${((holdAcc - baseAcc) * 100).toFixed(2)}pp\n` +
    `  b=${b.toFixed(4)} (${B_FREEZE ? 'frozen' : 'free'})  meanV ${mv.toFixed(2)}  meanLeafPhi ${mlp.toFixed(2)}  |w| ${w0Norm.toFixed(2)}\n` +
    `  cal: ${calInfo}`,
);
