// 纯轮换 15 强权威全循环复测（支持 --mulligan off|auto，同基线 15 强同种子对比）
//
// 用法：
//   node tools/train/run-rot15-league.mjs --mulligan off --out-dir logs/league/final-44d-nomull-20261209
//   node tools/train/run-rot15-league.mjs --mulligan auto --out-dir logs/league/final-44d-automull-20261209

import { cpus } from 'node:os';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadDeckFile, normalizeClassName, normalizeDeck } from './meta-pool.mjs';
import { createEvalPool, gameScore } from './parallel-eval.mjs';
import { describeModelForDeck, resolveAutoMulliganPreset } from './decider-factory.mjs';
import { ROSTER_15 } from './tune-seat-mulligan.mjs';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}

function parseBaselineMatrix(mdPath) {
  const map = new Map();
  if (!mdPath || !existsSync(mdPath)) return map;
  const lines = readFileSync(mdPath, 'utf8').split(/\r?\n/);
  for (const ln of lines) {
    if (!ln.startsWith('|')) continue;
    const cols = ln.split('|').map((c) => c.trim());
    // cols: ['', rank, cls, name, model, mull, wld, first, second, diff, wr, ...]
    const rank = Number(cols[1]);
    if (!Number.isFinite(rank) || rank <= 0) continue;
    const name = cols[3];
    const first = cols[7];
    const second = cols[8];
    const wrStr = String(cols[10] ?? '').replace(/\*/g, '').replace('%', '');
    const wr = Number(wrStr);
    if (name && Number.isFinite(wr)) {
      map.set(name, { rank, wr: wr / 100, first, second });
    }
  }
  return map;
}

function buildRoundRobinSchedule(nDecks, rrGames, baseSeed) {
  const pairsPerMatchup = Math.max(1, Math.floor(Number(rrGames) / 2));
  const tasks = [];
  let matchIdx = 0;
  for (let i = 0; i < nDecks; i += 1) {
    for (let j = i + 1; j < nDecks; j += 1) {
      for (let p = 0; p < pairsPerMatchup; p += 1) {
        const pairSeed = baseSeed + ((i * 37 + j) * 1009 + p) * 131;
        tasks.push({ matchIdx: matchIdx++, aIdx: i, bIdx: j, seat: 'first', seed: pairSeed });
        tasks.push({ matchIdx: matchIdx++, aIdx: i, bIdx: j, seat: 'second', seed: pairSeed + 1 });
      }
    }
  }
  return tasks;
}

export async function runRot15League({
  mulliganMode = 'off',
  rrGames = 10,
  rrCap = 8000,
  seed = 20261800,
  workers = Math.min(18, Math.max(1, cpus().length - 2)),
  outDir = join('logs', 'league', 'final-44d-20261209'),
  baselineMd = join('logs', 'league', 'rot-top15-svwb5v5-retrain-20261209', 'matrix.md'),
} = {}) {
  mkdirSync(outDir, { recursive: true });
  const entries = ROSTER_15.map((r) => {
    const deck = normalizeDeck(loadDeckFile(r.deckPath), r.name);
    const cls = normalizeClassName(deck);
    const model = describeModelForDeck(deck, 'auto');
    const mullPreset = mulliganMode === 'auto' ? resolveAutoMulliganPreset(deck) : mulliganMode;
    return { key: r.presetKey, name: r.name, cls, deck, model, mullPreset };
  });

  const n = entries.length;
  const tasks = buildRoundRobinSchedule(n, rrGames, seed);
  console.log(`\n[Elite${n} League] ${n}×${n} 全循环 (${tasks.length} 局, te=${rrCap}, mulligan=${mulliganMode}, seed=${seed})...`);

  const pool = createEvalPool({
    backend: 'rust',
    workers,
    profile: 'strong',
    oppArm: 'te',
    oppTeNodeCap: rrCap,
  });

  let results;
  try {
    results = await pool.runPairMatches({
      rosterKey: `rot15-${mulliganMode}`,
      rosterDecks: entries.map((e) => e.deck),
      tasks,
      meArm: 'te',
      oppArm: 'te',
      teNodeCap: rrCap,
      oppTeNodeCap: rrCap,
      mulliganMode,
    });
  } finally {
    await pool.close();
  }

  const matrix = Array.from({ length: n }, () =>
    Array.from({ length: n }, () => ({ games: 0, scoreSum: 0 })),
  );
  const overall = entries.map((e, i) => ({
    idx: i,
    cls: e.cls,
    name: e.name,
    model: e.model,
    mullPreset: e.mullPreset,
    wins: 0,
    losses: 0,
    draws: 0,
    games: 0,
    scoreSum: 0,
    firstGames: 0,
    firstScore: 0,
    secondGames: 0,
    secondScore: 0,
  }));

  let totalRejects = 0;
  let totalErrors = 0;
  for (const r of results) {
    totalRejects += Number(r.rejects || 0);
    totalErrors += Number(r.deciderErrors || 0);
    const sA = gameScore(r.winner);
    const sB = 1 - sA;
    const a = overall[r.aIdx];
    const b = overall[r.bIdx];
    a.games += 1;
    b.games += 1;
    a.scoreSum += sA;
    b.scoreSum += sB;
    if (sA === 1) {
      a.wins += 1;
      b.losses += 1;
    } else if (sA === 0) {
      a.losses += 1;
      b.wins += 1;
    } else {
      a.draws += 1;
      b.draws += 1;
    }
    if (r.seat === 'first') {
      a.firstGames += 1;
      a.firstScore += sA;
      b.secondGames += 1;
      b.secondScore += sB;
    } else {
      a.secondGames += 1;
      a.secondScore += sA;
      b.firstGames += 1;
      b.firstScore += sB;
    }
    matrix[r.aIdx][r.bIdx].games += 1;
    matrix[r.aIdx][r.bIdx].scoreSum += sA;
    matrix[r.bIdx][r.aIdx].games += 1;
    matrix[r.bIdx][r.aIdx].scoreSum += sB;
  }

  for (const o of overall) {
    o.winrate = o.games > 0 ? o.scoreSum / o.games : 0;
    o.firstWr = o.firstGames > 0 ? o.firstScore / o.firstGames : 0;
    o.secondWr = o.secondGames > 0 ? o.secondScore / o.secondGames : 0;
  }
  for (let i = 0; i < n; i += 1) {
    let wSum = 0;
    let weightedSum = 0;
    for (let j = 0; j < n; j += 1) {
      if (i === j) continue;
      const cell = matrix[i][j];
      if (cell.games <= 0) continue;
      const oppW = overall[j].winrate;
      const pij = cell.scoreSum / cell.games;
      wSum += oppW;
      weightedSum += oppW * pij;
    }
    overall[i].oppWeightSum = wSum;
    overall[i].weightedScore = wSum > 0 ? weightedSum / wSum : overall[i].winrate;
    overall[i].weightedDelta = overall[i].weightedScore - overall[i].winrate;
  }
  const ranked = [...overall].sort(
    (a, b) => b.weightedScore - a.weightedScore || b.winrate - a.winrate || b.wins - a.wins,
  );
  const baseMap = parseBaselineMatrix(baselineMd);

  const pct = (x) => `${(x * 100).toFixed(1)}%`;
  const pp = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}pp`;
  const lines = [
    `# 纯轮换强敌 ${n} × ${n} 对手胜率加权终榜（mulligan=${mulliganMode}）`,
    '',
    `- 对战配置: backend=rust, 全循环 ${n}×${n} (${rrGames}局/对, 共${results.length}局, 双边 te=${rrCap}, seed=${seed}, mulligan=${mulliganMode})`,
    '- 最终评分公式: $S_i = \\sum_{j \\neq i}(W_j \\cdot P_{i,j}) / \\sum_{j \\neq i} W_j$（剔除低胜率沙包后按对手原始胜率 $W_j$ 加权排序）',
    `- 拒收/错误: ${totalRejects}/${totalErrors}`,
    '',
    '| 排名 | 职业 | 卡组 | 生效模型 | 留牌预设 | 战绩 (W/L/D) | 先手 | 后手 | 先-后差 | 原始胜率 | 加权终评 (Δ) | 与旧基线对比 |',
    '|---:|---|---|---|---|---:|---:|---:|---:|---:|---:|---|',
    ...ranked.map((r, i) => {
      const mod = r.model.modelName
        ? `${r.model.archetype} (${r.model.modelName}, λ=${r.model.lambda})`
        : `${r.model.archetype} (纯Φ)`;
      const mp = typeof r.mullPreset === 'string' ? r.mullPreset : (r.mullPreset ? 'custom' : 'off');
      const b = baseMap.get(r.name);
      const cmpStr = b
        ? `${pct(b.wr)} (#${b.rank}, ${pp(r.weightedScore - b.wr)}, 先${b.first}/后${b.second})`
        : '—';
      return `| ${i + 1} | ${r.cls} | ${r.name} | ${mod} | ${mp} | ${r.wins}/${r.losses}/${r.draws} | ` +
        `${pct(r.firstWr)} | ${pct(r.secondWr)} | ${pp(r.firstWr - r.secondWr)} | ${pct(r.winrate)} | **${pct(r.weightedScore)}** (${pp(r.weightedDelta)}) | ${cmpStr} |`;
    }),
    '',
    `## ${n} × ${n} 对局胜率矩阵（行 = 我方，列 = 对手名次）`,
    `| 排名/卡组 \\ 对手 | ${ranked.map((_, i) => `#${i + 1}`).join(' | ')} |`,
    `|---|${ranked.map(() => '---:').join('|')}|`,
    ...ranked.map((r, ri) => {
      const cells = ranked.map((c, ci) => {
        if (ri === ci) return '—';
        const cell = matrix[r.idx][c.idx];
        return cell.games > 0 ? pct(cell.scoreSum / cell.games) : 'N/A';
      });
      return `| #${ri + 1} ${r.name} | ${cells.join(' | ')} |`;
    }),
  ];

  writeFileSync(join(outDir, 'matrix.md'), lines.join('\n'), 'utf8');
  writeFileSync(join(outDir, 'summary.json'), JSON.stringify({ ranked, totalRejects, totalErrors }, null, 2), 'utf8');
  console.log(`[Elite${n} 完成] rejects=${totalRejects} errs=${totalErrors} | 榜单: ${join(outDir, 'matrix.md')}`);
  ranked.forEach((r, i) => {
    console.log(
      `  #${String(i + 1).padStart(2)} [${r.cls}] ${r.name.padEnd(10)} 加权=${pct(r.weightedScore)} (原${pct(r.winrate)}, Δ${pp(r.weightedDelta)}, 先${pct(r.firstWr)}/后${pct(r.secondWr)})`,
    );
  });
  return { ranked, totalRejects, totalErrors };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runRot15League({
    mulliganMode: arg('--mulligan', 'off'),
    rrGames: Number(arg('--rr-games', 10)),
    rrCap: Number(arg('--rr-cap', 8000)),
    seed: Number(arg('--seed', 20261800)),
    workers: Number(arg('--workers', Math.min(18, Math.max(1, cpus().length - 2)))),
    outDir: arg('--out-dir', join('logs', 'league', 'final-44d-20261209')),
    baselineMd: arg('--baseline-md', join('logs', 'league', 'rot-top15-svwb5v5-retrain-20261209', 'matrix.md')),
  });
}
