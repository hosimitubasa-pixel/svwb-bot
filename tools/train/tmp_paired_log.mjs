// 从两份 bench **日志**里按 seed 提取逐 seed 胜率，做同种子配对检验 + 95% CI。
// 用法：node tools/train/tmp_paired_log.mjs <A.log> <B.log> [A名] [B名] [<A2.log> <B2.log>] ...
// 日志行格式：  seed 20260144  r12mixAT0  胜 48 / 负 13 / 平 0  胜率 78.69%  [...]
import { readFileSync } from 'node:fs';

const RE = /^\s*seed\s+(\d+)\s+(\S+)\s+胜\s+(\d+)\s*\/\s*负\s+(\d+)\s*\/\s*平\s+(\d+)/;

// PowerShell 的 `*>` 重定向默认写 UTF-16LE（带 ff fe BOM），必须按 BOM 分派解码。
function readText(path) {
  const buf = readFileSync(path);
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.toString('utf16le').replace(/^\uFEFF/, '');
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.toString('utf8').slice(1);
  return buf.toString('utf8');
}

function parse(path) {
  const out = new Map();
  for (const line of readText(path).split(/\r?\n/)) {
    const m = RE.exec(line);
    if (!m) continue;
    const w = Number(m[3]);
    const l = Number(m[4]);
    const d = Number(m[5]);
    const n = w + l + d;
    // 平局记半分，与 bench 的均值口径保持可比
    out.set(Number(m[1]), n > 0 ? ((w + d * 0.5) / n) * 100 : NaN);
  }
  return out;
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sd = (xs) => {
  if (xs.length < 2) return NaN;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
};

const argv = process.argv.slice(2);
const groups = [];
for (let i = 0; i + 1 < argv.length; i += 2) groups.push([argv[i], argv[i + 1]]);

const pooled = [];
for (const [fa, fb] of groups) {
  const A = parse(fa);
  const B = parse(fb);
  const diffs = [];
  const missing = [];
  for (const [seed, v] of B) {
    if (!A.has(seed)) { missing.push(seed); continue; }
    diffs.push(v - A.get(seed));
  }
  if (missing.length) console.log(`  !! ${fb} 有 ${missing.length} 个 seed 在 ${fa} 里找不到`);
  const n = diffs.length;
  const md = mean(diffs);
  const s = sd(diffs);
  const se = s / Math.sqrt(n);
  const up = diffs.filter((x) => x > 0).length;
  const down = diffs.filter((x) => x < 0).length;
  const flat = diffs.filter((x) => x === 0).length;
  console.log(
    `${fb} - ${fa}\n` +
    `  n=${n}  Δ=${md >= 0 ? '+' : ''}${md.toFixed(2)}pp  95%CI[${(md - 1.96 * se).toFixed(2)}, ${(md + 1.96 * se).toFixed(2)}]` +
    `  SE=${se.toFixed(2)}  方向 ${up}升/${down}降/${flat}平`,
  );
  pooled.push(...diffs);
}

if (groups.length > 1) {
  const n = pooled.length;
  const md = mean(pooled);
  const se = sd(pooled) / Math.sqrt(n);
  console.log(
    `\n合并 ${groups.length} 组\n` +
    `  n=${n}  Δ=${md >= 0 ? '+' : ''}${md.toFixed(2)}pp  95%CI[${(md - 1.96 * se).toFixed(2)}, ${(md + 1.96 * se).toFixed(2)}]` +
    `  方向 ${pooled.filter((x) => x > 0).length}升/${pooled.filter((x) => x < 0).length}降`,
  );
}
