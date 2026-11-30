// 权重方向插值：w(t) = (1-t)·w_anchor + t·w_new，再标定到 anchor 的 v 均值/标准差。
// 用来回答：旧表方向是不是局部最优？加多少新信号才不退化？
// t=0 逐比特等于 anchor 表（自检），t=1 等于新表（相对 anchor 标定后）。
//
// 用法：
//   node tools/train/tmp_blend.mjs --a data/phi-learned-d11-pw.json --b data/phi-learned-d11b-pw.json \
//     --src logs/train/pw_d11,logs/train/pw_d11b_s1,... --t 0.2 --out logs/tmp_blend_t20.json
import { readFileSync, writeFileSync } from 'node:fs';
import { PHI_VECTOR_DIM } from '../../src/decide/phi-vector.js';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
};
const dim = PHI_VECTOR_DIM;
const A = String(arg('a', ''));
const B = String(arg('b', ''));
const OUT = String(arg('out', 'logs/tmp_blend.json'));
const T = Number(arg('t', 0.2));
const SRCS = String(arg('src', ''))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
if (!A || !B) throw new Error('--a 与 --b 必填');

function fold(raw) {
  // loadPhiModel 的折算：a_i = w_i/|sd_i|，c = b − Σ a_i·mu_i
  const w = new Float64Array(dim);
  let c = Number(raw.b) || 0;
  let sumAMu = 0;
  for (let i = 0; i < dim; i += 1) {
    const sdj = Math.abs(Number(raw.sd?.[i] ?? 1)) || 1;
    const aj = (Number(raw.w?.[i]) || 0) / sdj;
    w[i] = aj;
    sumAMu += aj * (Number(raw.mu?.[i]) || 0);
  }
  c -= sumAMu;
  return { w, c, names: raw.names, raw };
}
const ta = fold(JSON.parse(readFileSync(A, 'utf8')));
const tb = fold(JSON.parse(readFileSync(B, 'utf8')));
const names = (ta.names?.length ?? 0) >= (tb.names?.length ?? 0) ? ta.names : tb.names;
// Φ 维度只允许末尾追加（v2 32 维 → v3 34 维），所以两张表的名字必须互为前缀，
// 否则就是重排/插入，插值出来的 w 会整体错位。较短那张表的缺维在 fold 里已补 0。
{
  const short = (ta.names?.length ?? 0) <= (tb.names?.length ?? 0) ? ta.names : tb.names;
  const long = short === ta.names ? tb.names : ta.names;
  if (short && short.length > long.length) throw new Error('两表 names 长度方向异常');
  for (let i = 0; i < (short?.length ?? 0); i += 1) {
    if (short[i] !== long[i]) throw new Error(`两表 names 不是前缀关系（第 ${i} 维：${short[i]} vs ${long[i]}）`);
  }
}
// b 表按名字对齐到 a 表维度
const idxB = new Map((tb.names || names).map((n, i) => [n, i]));
const wB = new Float64Array(dim);
names.forEach((n, i) => {
  const j = idxB.get(n);
  if (j != null) wB[i] = tb.w[j];
});

const w = new Float64Array(dim);
for (let i = 0; i < dim; i += 1) w[i] = (1 - T) * ta.w[i] + T * wB[i];

// 读样本，算 v 的均值/标准差（标定用）
let s1 = 0;
let s2 = 0;
let cnt = 0;
const meanSD = (ww, bb) => {
  s1 = 0;
  s2 = 0;
  cnt = 0;
  for (const p of SRCS) {
    const buf = readFileSync(`${p}.x.f32`);
    const rows = buf.length / 4 / dim;
    const x = new Float32Array(rows * dim);
    for (let k = 0; k < x.length; k += 1) x[k] = buf.readFloatLE(k << 2);
    for (let r = 0; r < rows; r += 1) {
      let s = bb;
      const o = r * dim;
      for (let c = 0; c < dim; c += 1) s += ww[c] * x[o + c];
      s1 += s;
      s2 += s * s;
      cnt += 1;
    }
  }
  const m = s1 / cnt;
  return { mean: m, sd: Math.sqrt(Math.max(0, s2 / cnt - m * m)), n: cnt };
};

const st = meanSD(w, 0);
const anchorStat = meanSD(ta.w, ta.c);
const f = st.sd > 0 ? anchorStat.sd / st.sd : 1;
const wf = new Float64Array(dim);
for (let i = 0; i < dim; i += 1) wf[i] = w[i] * f;
const b = anchorStat.mean - f * st.mean;

const out = {
  version: ta.raw.version ?? 1,
  kind: 'linear',
  hidden: 0,
  names,
  mu: new Array(dim).fill(0),
  sd: new Array(dim).fill(1),
  zeroed: ta.raw.zeroed ?? [],
  dropped: [],
  w: Array.from(wf),
  b,
  train: ta.raw.train ?? null,
  meta: {
    kind: 'blend',
    a: A,
    b: B,
    t: T,
    calib: { f, anchorMean: anchorStat.mean, anchorSd: anchorStat.sd, samples: st.n },
    wn: Math.sqrt(Array.from(wf).reduce((s, x) => s + x * x, 0)),
    note: 'w=(1-t)*w_a+t*w_b, then scaled so v keeps anchor mean/sd',
  },
};
writeFileSync(OUT, JSON.stringify(out, null, 1), 'utf8');
console.log(
  `[blend] t=${T} -> ${OUT}\n  |w| ${out.meta.wn.toFixed(3)}  f=${f.toFixed(4)}  b=${b.toFixed(4)}  anchor(mean ${anchorStat.mean.toFixed(3)}, sd ${anchorStat.sd.toFixed(3)}, n ${st.n})`,
);
