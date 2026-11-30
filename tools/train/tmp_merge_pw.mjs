// 把两份 pairwise 采集按**列名**对齐后拼成一份，用于「保留旧口径的基准能力 +
// 叠加新维度经验」的重训。
//
// 背景：Φ 加维后旧 checkpoint 全部失效，只能重训；但直接用**开着变身**采集的
// 数据重训，V 的基准能力会掉（实测 mirror 82.99 → 79.87），而关着变身采集
// 又学不到变身后的局面（`x.myHasteAtk` 等恒 0）。两份数据各自缺一半，所以合并：
//
//   - 旧数据 pw_d63new（32 维，变身 OFF）：A/B 段分布与现役表一致，保基准能力；
//   - 新数据 pw_d63e3（37 维，变身 ON）：提供变身/疾驰局面的读数。
//
// 对齐方式：以**新数据的 names 为准**，旧数据按名取列，新维填 0（旧采集里确实
// 不存在疾驰随从，填 0 是真实取值而不是缺失填充）。`dpid`/`gid` 给旧数据加
// 大偏移，否则两批数据的组号撞车，偏好对会跨局乱拼。
//
// 用法：node tools/train/tmp_merge_pw.mjs [--a 旧集] [--b 新集] [--out 输出前缀]

import fs from 'node:fs';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i < 0 || i + 1 >= process.argv.length ? dflt : process.argv[i + 1];
}

const A = String(arg('--a', 'logs/train/pw_d63new')).trim();   // 旧：变身 OFF
const B = String(arg('--b', 'logs/train/pw_d63e3')).trim();    // 新：变身 ON
const OUT = String(arg('--out', 'logs/train/pw_mix37')).trim();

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

const a = loadSet(A);
const b = loadSet(B);
// 以维数更高的那份为骨架（列名以它为准）
const base = b.dim >= a.dim ? b : a;
const names = base.names;
const dim = names.length;
const idxOf = new Map(names.map((nm, i) => [nm, i]));

const rows = [];
const yRows = [];
function push(set, dpidBase, gidBase) {
  const colMap = set.names.map((nm) => {
    const j = idxOf.get(nm);
    if (j === undefined) throw new Error(`${set.p} 的列 ${nm} 不在骨架里`);
    return j;
  });
  const miss = names.length - colMap.length;
  for (let r = 0; r < set.n; r++) {
    const out = new Float32Array(dim); // 未映射的新维保持 0
    const src = r * set.dim;
    for (let c = 0; c < colMap.length; c++) out[colMap[c]] = set.x[src + c];
    rows.push(out);
    const sy = r * 5;
    yRows.push([
      set.y[sy],                       // y（胜负）
      set.y[sy + 1] + dpidBase,        // dpid
      set.y[sy + 2] + gidBase,         // gid
      set.y[sy + 3],                   // phi（Φ 本体打分，与维数无关）
      set.y[sy + 4],                   // hp（终局血量差）
    ]);
  }
  return miss;
}

const missA = push(a, 1e7, 0);            // 旧数据组号整体偏移
push(b, 0, 0);

const n = rows.length;
const xOut = new Float32Array(n * dim);
rows.forEach((r, i) => xOut.set(r, i * dim));
const yOut = new Float32Array(n * 5);
yRows.forEach((r, i) => yOut.set(r, i * 5));

const info = {
  ...base.info,
  dim,
  names,
  samples: n,
  games: Number(a.info.games || 0) + Number(b.info.games || 0),
  merged: {
    a: { src: A, dim: a.dim, samples: a.n, games: a.info.games ?? null },
    b: { src: B, dim: b.dim, samples: b.n, games: b.info.games ?? null },
    filledZero: names.filter((_, i) => !a.names.includes(names[i])),
  },
  note: 'tmp_merge_pw.mjs 合并：旧集(变身 OFF) 提供基准能力，新集(变身 ON) 提供变身经验；旧集缺的新维填 0',
};
fs.writeFileSync(`${OUT}.json`, JSON.stringify(info, null, 1), 'utf8');
fs.writeFileSync(`${OUT}.x.f32`, Buffer.from(xOut.buffer, xOut.byteOffset, xOut.byteLength));
fs.writeFileSync(`${OUT}.y.f32`, Buffer.from(yOut.buffer, yOut.byteOffset, yOut.byteLength));

console.log(`[merge] ${A} (${a.n}×${a.dim}) + ${B} (${b.n}×${b.dim})`);
console.log(`[merge] out ${OUT}  samples ${n}  dim ${dim}  旧集填 0 的列 ${missA}: ${info.merged.filledZero.join(',') || '无'}`);
