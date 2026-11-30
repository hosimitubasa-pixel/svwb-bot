// 一次合并 N 份 pairwise 采集（列名对齐后拼接）。
//
// 为什么不用 tmp_merge_pw.mjs 链式合并：它给「旧集」整体加 1e7 的组号偏移，
// 链式 8 份后偏移累积到 7e7，而组号存在 Float32 里（精确整数上限 2^24≈1.677e7），
// 舍入后不同局的 gid 会撞号，偏好对就会跨局乱拼，污染训练标签。
// 这里一次读完所有分片，第 i 片加 i*1e6 偏移（8 片最大 7e6，安全），
// 并且校验每片的组号原始跨度 < 1e6，避免偏移区间互相侵入。
//
// 用法：node tools/train/tmp_merge_many.mjs --src a,b,c --out logs/train/pw_mix
//       （--src 用逗号分隔多个前缀，每个前缀对应 <prefix>.json/.x.f32/.y.f32）

import fs from 'node:fs';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i < 0 || i + 1 >= process.argv.length ? dflt : process.argv[i + 1];
}

const SRC = String(arg('--src', '')).trim();
const OUT = String(arg('--out', 'logs/train/pw_merge_many')).trim();
const STRIDE = Number(arg('--stride', 1e6));

if (!SRC) throw new Error('missing --src');
const parts = SRC.split(',').map((s) => s.trim()).filter(Boolean);
if (parts.length < 2) throw new Error('need at least 2 sources');
if (parts.length * STRIDE >= 2 ** 24) throw new Error(`too many parts for Float32 gid space: ${parts.length}`);

function loadSet(p) {
  const info = JSON.parse(fs.readFileSync(`${p}.json`, 'utf8'));
  const dim = Number(info.dim) || info.names.length;
  const xb = fs.readFileSync(`${p}.x.f32`);
  const x = new Float32Array(xb.buffer, xb.byteOffset, xb.byteLength / 4);
  const yb = fs.readFileSync(`${p}.y.f32`);
  const y = new Float32Array(yb.buffer, yb.byteOffset, yb.byteLength / 4);
  const n = x.length / dim;
  if (!Number.isInteger(n) || y.length !== n * 5) {
    throw new Error(`${p} shape mismatch: x ${x.length}/${dim} y ${y.length}`);
  }
  // 本片内 dpid/gid 的原始跨度必须落在 stride 之内，否则偏移区间会侵入下一片
  let maxD = 0;
  let maxG = 0;
  for (let r = 0; r < n; r++) {
    const d = y[r * 5 + 1];
    const g = y[r * 5 + 2];
    if (d > maxD) maxD = d;
    if (g > maxG) maxG = g;
  }
  if (maxD >= STRIDE || maxG >= STRIDE) {
    throw new Error(`${p} id span too large: dpid ${maxD} / gid ${maxG} >= stride ${STRIDE}`);
  }
  return { p, info, names: info.names, dim, n, x, y, maxD, maxG };
}

const sets = parts.map(loadSet);
// 以维数最高的那份为骨架
let base = sets[0];
for (const s of sets) if (s.dim > base.dim) base = s;
const names = base.names;
const dim = names.length;
const idxOf = new Map(names.map((nm, i) => [nm, i]));

const rows = [];
const yRows = [];
const stats = [];
sets.forEach((set, si) => {
  const colMap = set.names.map((nm) => {
    const j = idxOf.get(nm);
    if (j === undefined) throw new Error(`${set.p} column ${nm} not in skeleton`);
    return j;
  });
  const filled = names.filter((nm) => !set.names.includes(nm));
  const dBase = si * STRIDE;
  const gBase = si * STRIDE;
  for (let r = 0; r < set.n; r++) {
    const out = new Float32Array(dim);
    const src = r * set.dim;
    for (let c = 0; c < colMap.length; c++) out[colMap[c]] = set.x[src + c];
    rows.push(out);
    const sy = r * 5;
    yRows.push([set.y[sy], set.y[sy + 1] + dBase, set.y[sy + 2] + gBase, set.y[sy + 3], set.y[sy + 4]]);
  }
  stats.push({ src: set.p, dim: set.dim, samples: set.n, games: set.info.games ?? null, filledZero: filled.length });
  console.log(`[merge-many] + ${set.p}  ${set.n}x${set.dim}  games=${set.info.games ?? '?'}  filledZero=${filled.length}`);
});

const n = rows.length;
const xOut = new Float32Array(n * dim);
rows.forEach((r, i) => xOut.set(r, i * dim));
const yOut = new Float32Array(n * 5);
yRows.forEach((r, i) => yOut.set(r, i * 5));
const games = sets.reduce((s, x) => s + Number(x.info.games || 0), 0);

const info = {
  ...base.info,
  dim,
  names,
  samples: n,
  games,
  merged: { parts: stats, stride: STRIDE, count: sets.length },
  note: 'tmp_merge_many.mjs: name-aligned concat, per-part id offset i*stride',
};
fs.writeFileSync(`${OUT}.json`, JSON.stringify(info, null, 1), 'utf8');
fs.writeFileSync(`${OUT}.x.f32`, Buffer.from(xOut.buffer, xOut.byteOffset, xOut.byteLength));
fs.writeFileSync(`${OUT}.y.f32`, Buffer.from(yOut.buffer, yOut.byteOffset, yOut.byteLength));
console.log(`[merge-many] out ${OUT}  samples ${n}  dim ${dim}  games ${games}`);
