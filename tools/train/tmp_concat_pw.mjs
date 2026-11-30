// 把 N 份**同 Φ 维数**的 pairwise 采集按顺序拼成一份。
//
// 与 tmp_merge_pw.mjs 的区别：那个是「不同维数、按列名对齐、缺列填 0」；
// 这里所有分片的 names 完全一致，只做纵向拼接，唯一要处理的是 `dpid`/`gid`
// 这两个组号——分片各自从 0 开始编号，不偏移的话不同分片的决策点会被
// 拼进同一个偏好对组里，训练信号直接污染。
//
// 偏移量刻意取小：y 是 Float32Array，float32 对 >2^23 (8388608) 的整数
// 不再精确。每片 dpid 上限约等于 forks（几百），所以按 1e5 步进、gid 按
// 1e4 步进，8 片最多 7e5 / 7e4，远在安全区内。
//
// 用法：node tools/train/tmp_concat_pw.mjs --srcs a,b,c --out 输出前缀

import fs from 'node:fs';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i < 0 || i + 1 >= process.argv.length ? dflt : process.argv[i + 1];
}

const SRCS = String(arg('--srcs', '')).split(',').map((s) => s.trim()).filter(Boolean);
const OUT = String(arg('--out', 'logs/train/pw_concat')).trim();
if (SRCS.length === 0) throw new Error('需要 --srcs a,b,c');

const DPID_STEP = 1e5;
const GID_STEP = 1e4;

function loadSet(p) {
  const info = JSON.parse(fs.readFileSync(`${p}.json`, 'utf8'));
  const dim = Number(info.dim) || info.names.length;
  const xb = fs.readFileSync(`${p}.x.f32`);
  const x = new Float32Array(xb.buffer, xb.byteOffset, xb.byteLength / 4);
  const yb = fs.readFileSync(`${p}.y.f32`);
  const y = new Float32Array(yb.buffer, yb.byteOffset, yb.byteLength / 4);
  const n = x.length / dim;
  if (!Number.isInteger(n) || y.length !== n * 5) {
    throw new Error(`${p} 形状不符：x ${x.length}/${dim} y ${y.length}`);
  }
  return { p, info, names: info.names, dim, n, x, y };
}

const sets = SRCS.map(loadSet);
const dim = sets[0].dim;
const names = sets[0].names;
for (const s of sets) {
  if (s.dim !== dim) throw new Error(`${s.p} 维数 ${s.dim} ≠ ${dim}`);
  if (s.names.join('|') !== names.join('|')) throw new Error(`${s.p} 列名与首份不一致`);
}

const total = sets.reduce((a, s) => a + s.n, 0);
const xOut = new Float32Array(total * dim);
const yOut = new Float32Array(total * 5);

let off = 0;
const parts = [];
sets.forEach((s, i) => {
  xOut.set(s.x, off * dim);
  for (let r = 0; r < s.n; r++) {
    const sy = r * 5;
    const dy = (off + r) * 5;
    yOut[dy] = s.y[sy];
    yOut[dy + 1] = s.y[sy + 1] + i * DPID_STEP;
    yOut[dy + 2] = s.y[sy + 2] + i * GID_STEP;
    yOut[dy + 3] = s.y[sy + 3];
    yOut[dy + 4] = s.y[sy + 4];
  }
  off += s.n;
  parts.push({ src: s.p, samples: s.n, games: s.info.games ?? null, seed: s.info.seed ?? null });
});

const info = {
  ...sets[0].info,
  samples: total,
  games: sets.reduce((a, s) => a + Number(s.info.games || 0), 0),
  forks: sets.reduce((a, s) => a + Number(s.info.forks || 0), 0),
  dim,
  names,
  merged: { parts, dpidStep: DPID_STEP, gidStep: GID_STEP },
  note: 'tmp_concat_pw.mjs 纵向拼接同维分片；dpid/gid 按分片索引偏移，避免跨片组号冲突',
};
fs.writeFileSync(`${OUT}.json`, JSON.stringify(info, null, 1), 'utf8');
fs.writeFileSync(`${OUT}.x.f32`, Buffer.from(xOut.buffer, xOut.byteOffset, xOut.byteLength));
fs.writeFileSync(`${OUT}.y.f32`, Buffer.from(yOut.buffer, yOut.byteOffset, yOut.byteLength));

console.log(`[concat] ${sets.length} 片 → ${OUT}  samples ${total}  games ${info.games}  dim ${dim}`);
for (const p of parts) console.log(`  ${p.src}  n=${p.samples}  games=${p.games}  seed=${p.seed}`);
