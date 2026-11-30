// 配对统计（文本日志版）：同 seed 对比两份 bench 日志的胜率差（Δpp）。
//
// 用法：node tools/train/tmp_pairtxt.mjs <基线日志> <候选日志> [候选日志2 ...]
//
// 为什么必须配对：不同 seed 的对手牌序不同，绝对胜率的 seed 间方差（σ≈8pp）远大于
// 任何单项改动的真实效应（0.5~3pp）。只有同 seed 逐对求差，噪声才会相互抵消。
// 输出 Δ、SE、t、95%CI，以及「改善 / 变差 / 持平」seed 计数。
import { readFileSync } from 'node:fs';

const RE = /^\s*seed (\d+)\s+(\S+)\s+胜 (\d+) \/ 负 (\d+) \/ 平 (\d+)\s+胜率 ([\d.]+)%/;

function load(file) {
  const out = new Map();
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = RE.exec(line);
    if (m) out.set(`${m[1]}|${m[2]}`, Number(m[6]));
  }
  return out;
}
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);

const [, , baseFile, ...candFiles] = process.argv;
if (!baseFile || !candFiles.length) {
  console.error('用法: node tools/train/tmp_pairtxt.mjs <基线日志> <候选日志...>');
  process.exit(1);
}
const base = load(baseFile);
if (!base.size) { console.error(`基线 ${baseFile} 里没找到 seed 行`); process.exit(1); }
console.log(`基线 ${baseFile}  seeds=${base.size}  均值 ${mean([...base.values()]).toFixed(2)}%\n`);

for (const cf of candFiles) {
  const cand = load(cf);
  const ds = [];
  let better = 0, worse = 0, same = 0;
  for (const [k, v] of cand) {
    if (!base.has(k)) continue;
    const d = v - base.get(k);
    ds.push(d);
    if (d > 1e-9) better += 1; else if (d < -1e-9) worse += 1; else same += 1;
  }
  if (!ds.length) { console.log(`${cf}: 无重叠 seed`); continue; }
  const n = ds.length;
  const m = mean(ds);
  const sd = Math.sqrt(ds.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, n - 1));
  const se = sd / Math.sqrt(n);
  const lo = m - 1.96 * se;
  const hi = m + 1.96 * se;
  const verdict = lo > 0 ? '✔ 显著正，可采纳' : (hi < 0 ? '✘ 显著负，拒绝' : '～ 跨 0，不可采纳');
  console.log(`${cf}`);
  console.log(`  绝对 ${mean([...cand.values()]).toFixed(2)}%   Δ ${m >= 0 ? '+' : ''}${m.toFixed(2)}pp`
    + `  SE ${se.toFixed(2)}  t ${(se > 0 ? m / se : 0).toFixed(2)}`
    + `  95%CI [${lo.toFixed(2)}, ${hi.toFixed(2)}]  改善 ${better} / 变差 ${worse} / 持平 ${same}  ${verdict}`);
}
