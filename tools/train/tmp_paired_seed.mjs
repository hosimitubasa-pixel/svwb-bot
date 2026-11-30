// 同 seed 配对：从两个 bench log 里抽每 seed 胜率，配对求 Δ 与 bootstrap 95% CI。
// 用法：node tools/train/tmp_paired_seed.mjs tmp_m_base_o19.log tmp_m_myHp25_o19.log [...]
import { readFileSync } from 'node:fs';

const files = process.argv.slice(2);
if (files.length < 2 || files.length % 2 !== 0) {
  console.error('需要偶数个 log，成对传入（A1 B1 A2 B2 ...）');
  process.exit(1);
}

function parse(file) {
  const txt = readFileSync(file, 'utf8');
  const rows = [];
  for (const line of txt.split(/\r?\n/)) {
    // "  seed 20260101  r12mixAT0  胜 43 / 负 18 / 平 0  胜率 70.49%  [...]"
    const m = line.match(/seed\s+(\d+)\s+\S+\s+胜\s+(\d+)\s*\/\s*负\s+(\d+)\s*\/\s*平\s+(\d+)/);
    if (!m) continue;
    const [seed, w, l, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    const n = w + l + d;
    if (n > 0) rows.push({ seed, wr: w / n });
  }
  return rows;
}

let poolA = [];
let poolB = [];
const pairs = [];
for (let i = 0; i < files.length; i += 2) {
  const a = parse(files[i]);
  const b = parse(files[i + 1]);
  const bm = new Map(b.map((r) => [r.seed, r.wr]));
  const dc = [];
  for (const r of a) {
    const x = bm.get(r.seed);
    if (x === undefined) continue;
    dc.push(x - r.wr);
  }
  const mean = (v) => (v.length ? v.reduce((s, x) => s + x, 0) / v.length : 0);
  console.log(`${files[i]} vs ${files[i + 1]}  n=${dc.length}  Δ=${(mean(dc) * 100).toFixed(3)}pp` +
    `  升${dc.filter((x) => x > 1e-9).length}/降${dc.filter((x) => x < -1e-9).length}/平${dc.filter((x) => Math.abs(x) <= 1e-9).length}`);
  poolA = poolA.concat(a.map((r) => r.wr));
  poolB = poolB.concat(b.map((r) => r.wr));
  for (const x of dc) pairs.push(x);
}

const mean = (v) => v.reduce((s, x) => s + x, 0) / v.length;
const obs = mean(pairs);
// bootstrap over paired deltas
let cnt = 0;
const B = 20000;
for (let b = 0; b < B; b += 1) {
  let s = 0;
  for (let i = 0; i < pairs.length; i += 1) s += pairs[(Math.random() * pairs.length) | 0];
  if (s / pairs.length <= 0) cnt += 1;
}
const sorted = pairs.slice().sort((x, y) => x - y);
const lo = sorted[Math.floor(pairs.length * 0.025)];
const hi = sorted[Math.floor(pairs.length * 0.975)];
const se = Math.sqrt(pairs.reduce((s, x) => s + (x - obs) ** 2, 0) / Math.max(1, pairs.length - 1) / pairs.length);
console.log('');
console.log(`pooled A=${(mean(poolA) * 100).toFixed(2)}  B=${(mean(poolB) * 100).toFixed(2)}  Δ=${(obs * 100).toFixed(3)}pp  SE=${(se * 100).toFixed(3)}pp  t=${(obs / se).toFixed(2)}`);
console.log(`bootstrap 95%CI(paired)=[${(lo * 100).toFixed(3)}, ${(hi * 100).toFixed(3)}]pp  P(Δ≤0)=${(cnt / B).toFixed(3)}`);
