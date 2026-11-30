// 全卡组交叉对战调度器：deck 130 对每个其它卡组各跑一遍 bench，收集胜率轮廓。
// 用 node 自己调度子进程（本机只有 Windows PowerShell 5.1，没有 ForEach-Object -Parallel）。
//
// 用法：
//   node tools/train/tmp_cross130.mjs [--games 40] [--k 16] [--seed-count 12] [--throttle 4]
//                                    [--opps 11,57,63] [--out tmp_cross130.txt] [--deck 130]
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

function arg(name, dflt) {
  const key = `--${name}`;
  const i = process.argv.indexOf(key);
  if (i < 0) return dflt;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? dflt : v;
}
function argNum(name, dflt) {
  const v = Number(arg(name, ''));
  return Number.isFinite(v) && arg(name, '') !== '' ? v : dflt;
}

const DECK = argNum('deck', 130);
const GAMES = argNum('games', 40);
const K = argNum('k', 16);
const SEED_COUNT = argNum('seed-count', 12);
const THROTTLE = argNum('throttle', 4);
const OUT = arg('out', 'tmp_cross130.txt');
const OPPS_ARG = arg('opps', '').trim();
const ARMS = arg('arms', 'r12mixAT0');
// ⚠️ 不能用上面的 arg()：--extra 的典型值 "--phi-model data/phi-learned-d130-pw.json"
// 本身以 '--' 开头，arg() 会把它当成"下一个开关"而返回默认空串，导致 extra 静默失效
// （已实测：deck 135/140 全扫全部走 auto 默认表、结果作废）。这里直接裸取下一个 argv。
const EXTRA = (() => {
  const i = process.argv.indexOf('--extra');
  if (i < 0) return '';
  const v = process.argv[i + 1];
  return v === undefined ? '' : String(v).trim();
})();
const SEED_START = argNum('seed-start', 20260101);

const seeds = [];
for (let i = 0; i < SEED_COUNT; i += 1) seeds.push(SEED_START + i);
const seedStr = seeds.join(',');

const { loadDecks } = await import(pathToFileURL(path.join(root, 'src/knowledge/decks.js')).href);
const pool = loadDecks().decks;
const manifest = [];
pool.forEach((d, i) => {
  if (!d) return;
  manifest.push({ i, name: d.name ?? null, n: (d.cards ?? []).length });
});

const targets = OPPS_ARG
  ? OPPS_ARG.split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n))
  : manifest.filter((m) => m.i !== DECK).map((m) => m.i);

console.log(
  `cross-play: deck ${DECK} vs ${targets.length} 个对手，每对 ${SEED_COUNT} seed × ${GAMES} 局，`
  + `k=${K}，arms=${ARMS}，并发 ${THROTTLE}，总 ${SEED_COUNT * GAMES * targets.length} 局`,
);

const extraArgs = EXTRA ? EXTRA.split(/\s+/).filter(Boolean) : [];

function parseWinRate(logPath) {
  if (!existsSync(logPath)) return null;
  let txt = '';
  try {
    txt = readFileSync(logPath, 'utf8');
  } catch {
    try {
      txt = readFileSync(logPath, 'utf16le');
    } catch {
      return null;
    }
  }
  const lines = txt.split(/\r?\n/).filter(Boolean);
  const bench = [...lines].reverse().find((l) => l.includes('BENCH\t') || l.startsWith('BENCH'));
  if (!bench) return null;
  const m = bench.match(/r12mixAT0=([0-9.]+)/) ?? bench.match(/=([0-9]+\.[0-9]+)/);
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isFinite(v) ? v : null;
}

function runOne(opp) {
  return new Promise((resolve) => {
    const log = `tmp_cross_d${DECK}_o${opp}.log`;
    const args = [
      path.join(here, 'bench.mjs'),
      // ⚠️ extra 必须排在 '--phi-model auto' 之前：bench.mjs 的 arg() 取第一个匹配，
      // 否则 --extra "--phi-model <path>" 会被后面的 'auto' 静默吃掉（同 tmp_multi 的坑）。
      ...extraArgs,
      '--deck-index', String(DECK),
      '--opp-deck', String(opp),
      '--games', String(GAMES),
      '--k', String(K),
      '--max-turns', '40',
      '--phi-model', 'auto',
      '--seeds', seedStr,
      '--arms', ARMS,
    ];
    const t0 = Date.now();
    const child = spawn(process.execPath, args, {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    child.stdout.on('data', (b) => { out += b.toString(); });
    child.stderr.on('data', (b) => { out += b.toString(); });
    child.on('error', () => {
      resolve({ opp, wr: null, secs: 0, log });
    });
    child.on('close', () => {
      writeFileSync(path.join(root, log), out, 'utf8');
      resolve({ opp, wr: parseWinRate(path.join(root, log)), secs: (Date.now() - t0) / 1000, log });
    });
  });
}

const results = [];
let cursor = 0;
let done = 0;
const t0 = Date.now();

async function worker() {
  for (;;) {
    const idx = cursor;
    cursor += 1;
    if (idx >= targets.length) return;
    const opp = targets[idx];
    const r = await runOne(opp);
    results.push(r);
    done += 1;
    if (done % 10 === 0 || done === targets.length) {
      const el = (Date.now() - t0) / 1000;
      const eta = (el / done) * (targets.length - done);
      console.log(`  ${done}/${targets.length}  已用 ${Math.round(el)}s  预计剩余 ${Math.round(eta)}s`);
    }
  }
}

await Promise.all(Array.from({ length: Math.min(THROTTLE, targets.length) }, () => worker()));

const byOpp = new Map(results.map((r) => [r.opp, r]));
const rows = manifest
  .map((m) => ({ ...m, wr: byOpp.get(m.i)?.wr ?? null }))
  .filter((r) => byOpp.has(r.i))
  .sort((a, b) => {
    if (a.wr === null && b.wr === null) return a.i - b.i;
    if (a.wr === null) return 1;
    if (b.wr === null) return -1;
    return a.wr - b.wr;
  });

const lines = rows.map((r) => `${String(r.i).padStart(4)}  ${
  r.wr === null ? '   ERR' : r.wr.toFixed(2).padStart(6)
}  ${String(r.n).padStart(3)}张  ${r.name ?? ''}`);
writeFileSync(path.join(root, OUT), `${lines.join('\n')}\n`, 'utf8');

const ok = rows.filter((r) => r.wr !== null);
const mean = ok.reduce((s, r) => s + r.wr, 0) / Math.max(1, ok.length);
console.log(`\n有效对手 ${ok.length}/${rows.length}，总体均胜率 ${mean.toFixed(2)}`);
console.log(`\n最弱 12 个对手：`);
lines.slice(0, 12).forEach((l) => console.log(l));
console.log(`\n最强 5 个对手：`);
lines.slice(-5).forEach((l) => console.log(l));
console.log(`\n完整表已写入 ${OUT}（用时 ${Math.round((Date.now() - t0) / 1000)}s）`);
