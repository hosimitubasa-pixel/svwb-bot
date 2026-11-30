// 多对手 × 多 arm 评估矩阵：同 seed、同对手，逐个 arm 跑 bench，输出胜率表和相对基线的差。
//
// 为什么需要它：此前所有防守类 knob（badTradePenalty / oppAtkPenalty / attackOverflowPenalty…）
// 都是在 d11 内战胜率上判的死。d11 是镜像内战，双方都没有「抢脸」压力，那类局面在
// 该分布里根本不存在 —— 在内战上测防守参数，等于在没有样本的地方做统计。
// 全卡组矩阵显示真正短板是对快攻（d19 71.1 / d2 75.0 / d81 77.4，而中位数 95.9），
// 所以这批 knob 必须换到快攻对手上重测。
//
// 用法：
//   node tools/train/tmp_multi.mjs --config tmp_arms.json --opps 19,2,81 --seed-count 48 --games 60 --k 36
// config 形如 [{"label":"base","args":[]},{"label":"bt8","args":["--bad-trade-penalty","8"]}]
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return dflt;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? dflt : v;
}
function argNum(name, dflt) {
  const v = arg(name, null);
  const n = Number(v);
  return v !== null && Number.isFinite(n) ? n : dflt;
}

const DECK = argNum('deck', 130);
const GAMES = argNum('games', 60);
const K = argNum('k', 36);
const SEED_COUNT = argNum('seed-count', 48);
const THROTTLE = argNum('throttle', 3);
const SEED_START = argNum('seed-start', 20260101);
const CONFIG = arg('config', 'tmp_arms.json');
const OPP_TREND = arg('opps', '19;2;81');
const OUT = arg('out', 'tmp_multi.out.txt');

// opps 用 `;` 分主/副表，`,` 分隔：默认主表 19/2/81，副表空
const groups = OPP_TREND.split(';').map((g) => g.split(',').map(Number).filter(Number.isInteger));
const opps = [...new Set(groups.flat())];

const seeds = [];
for (let i = 0; i < SEED_COUNT; i += 1) seeds.push(SEED_START + i);
const seedStr = seeds.join(',');

const arms = JSON.parse(readFileSync(path.join(root, CONFIG), 'utf8'));

function parseBench(txt) {
  const lines = txt.split(/\r?\n/).filter(Boolean);
  const bench = [...lines].reverse().find((l) => l.includes('BENCH\t') || l.startsWith('BENCH'));
  if (!bench) return null;
  const m = bench.match(/r12mixAT0=([0-9.]+)/) ?? bench.match(/=([0-9]+\.[0-9]+)/);
  return m ? Number(m[1]) : null;
}

function runOne(arm, opp) {
  return new Promise((resolve) => {
    const log = `tmp_m_${arm.label}_o${opp}.log`;
    const args = [
      path.join(here, 'bench.mjs'),
      // ⚠️ arm.args 必须排在硬编码默认值之前：bench.mjs 的 arg() 取**第一个**匹配，
      // 排在后面的话臂里的 `--phi-model <path>` 会被这里的 'auto' 静默吃掉
      // （实测 c_raw / c_mh25 两臂与 base 逐位相同就是这个原因）。
      ...arm.args,
      '--deck-index', String(DECK),
      '--opp-deck', String(opp),
      '--games', String(GAMES),
      '--k', String(K),
      '--max-turns', '40',
      '--phi-model', 'auto',
      '--seeds', seedStr,
      '--arms', arm.arm ?? 'r12mixAT0',
    ];
    const child = spawn(process.execPath, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    child.stdout.on('data', (b) => { out += b.toString(); });
    child.stderr.on('data', (b) => { out += b.toString(); });
    child.on('error', () => resolve({ arm: arm.label, opp, wr: null }));
    child.on('close', () => {
      writeFileSync(path.join(root, log), out, 'utf8');
      resolve({ arm: arm.label, opp, wr: parseBench(out) });
    });
  });
}

const cells = [];
const total = arms.length * opps.length;
let cursor = 0;
let done = 0;
const t0 = Date.now();

async function worker() {
  for (;;) {
    const idx = cursor;
    cursor += 1;
    if (idx >= total) return;
    const arm = arms[Math.floor(idx / opps.length)];
    const opp = opps[idx % opps.length];
    const r = await runOne(arm, opp);
    cells.push(r);
    done += 1;
    console.log(`  [${done}/${total}] ${r.arm} vs ${r.opp} = ${r.wr ?? 'ERR'}`);
  }
}

await Promise.all(Array.from({ length: Math.min(THROTTLE, total) }, () => worker()));

const byKey = new Map(cells.map((c) => [`${c.arm}|${c.opp}`, c.wr]));
const base = arms[0].label;
function cellOf(arm, opp) { return byKey.get(`${arm}|${opp}`) ?? null; }

const header = ['arm'.padEnd(16), ...opps.map((o) => `o${o}`.padStart(8)), 'mean'.padStart(8), 'Δbase'.padStart(8)];
const lines = [header.join('')];
const baseMean = (() => {
  const v = opps.map((o) => cellOf(base, o)).filter((x) => x !== null);
  return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null;
})();
for (const arm of arms) {
  const vals = opps.map((o) => cellOf(arm.label, o));
  const ok = vals.filter((x) => x !== null);
  const mean = ok.length ? ok.reduce((s, x) => s + x, 0) / ok.length : null;
  const delta = mean !== null && baseMean !== null ? mean - baseMean : null;
  lines.push([
    arm.label.padEnd(16),
    ...vals.map((v) => (v === null ? 'ERR'.padStart(8) : v.toFixed(2).padStart(8))),
    (mean === null ? 'ERR' : mean.toFixed(2)).padStart(8),
    (delta === null ? 'ERR' : (delta >= 0 ? '+' : '') + delta.toFixed(2)).padStart(8),
  ].join(''));
}
const text = `${lines.join('\n')}\n`;
writeFileSync(path.join(root, OUT), text, 'utf8');
console.log(`\n${text}`);
console.log(`用时 ${Math.round((Date.now() - t0) / 1000)}s，写入 ${OUT}`);
