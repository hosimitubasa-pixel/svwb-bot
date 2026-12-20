// 全池去重海选 + 15 × 15 双边 te(8000) Rust 全循环权威 15 强排名脚本
//
// 用法：
//   node tools/train/rank-top15.mjs --workers 18 --backend rust

import { cpus } from 'node:os';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadDeckFile, normalizeClassName, normalizeDeck } from './meta-pool.mjs';
import { createEvalPool, gameScore } from './parallel-eval.mjs';
import { describeModelForDeck } from './decider-factory.mjs';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}

function buildCandidate26(v4StatePath) {
  const list = [];
  const seenKey = new Set();
  const pushDeck = (key, deck, source) => {
    if (seenKey.has(key)) return;
    seenKey.add(key);
    list.push({ key, deck: normalizeDeck(deck, key), source });
  };

  if (existsSync(v4StatePath)) {
    const st = JSON.parse(readFileSync(v4StatePath, 'utf8'));
    for (const r of st.roster ?? []) {
      if (r.slot === 7) continue; // Slot #7 已替换为拉拉证据土，原愚者增幅4-c60 单独纳入对照
      if (r.slot === 0 && existsSync('data/decks/zzzz-meta-巫师-拉拉土4.json')) {
        pushDeck('拉拉土4', loadDeckFile('data/decks/zzzz-meta-巫师-拉拉土4.json'), 'v5-slot0-tuned');
        continue;
      }
      pushDeck(r.deck.name || r.key, r.deck, `v4-slot${r.slot}`);
    }
    pushDeck('拉拉证据土', loadDeckFile('data/decks/zzzzz-meta-巫师-拉拉证据土.json'), 'v5-slot7');
    const slot7 = (st.roster ?? []).find((r) => r.slot === 7);
    if (slot7) {
      pushDeck(slot7.deck.name || '愚者增幅4', slot7.deck, 'v4-slot7-replaced');
    }
  } else {
    pushDeck('拉拉证据土', loadDeckFile('data/decks/zzzzz-meta-巫师-拉拉证据土.json'), 'v5-slot7');
    pushDeck('愚者增幅4', loadDeckFile('data/decks/zzz-meta-巫师-愚者增幅4.json'), 'meta');
  }

  const extraSpecs = [
    ['证据土3', 'data/decks/z-meta-巫师-证据土3.json'],
    ['证据皇2', 'data/decks/svwb-龟-证据皇家-01.json'],
    ['控制跳费龙', 'data/decks/zzzzz-meta-龙-控制跳费龙.json'],
    ['快攻梦魇', 'data/decks/tournament/503018-アグロナイトメア.json'],
    ['打脸龙', 'data/decks/tournament/503021-フェイスドラゴン.json'],
    ['护符主教', 'data/decks/tournament/546339-アミュレットビショップ.json'],
    ['宇宙复仇者', 'data/decks/tournament/573928-ハイランダーネメシス.json'],
    ['神器复仇者', 'data/decks/tournament/503019-AFネメシス.json'],
    ['曲奇白主教', 'data/decks/tournament/537754-クキシロビショップ.json'],
    ['进化复仇者', 'data/decks/tournament/544862-進化ネメシス.json'],
    ['魔手巫师', 'data/decks/tournament/546341-魔手ウィッチ.json'],
    ['连携皇家', 'data/decks/tournament/559138-連携ロイヤル.json'],
    ['进化主教', 'data/decks/tournament/565666-進化ビショップ.json'],
    ['赛菲巫师', 'data/decks/tournament/573926-セフィーウィッチ.json'],
    ['监狱主教', 'data/decks/tournament/580404-監獄ビショップ.json'],
  ];

  for (const [k, rel] of extraSpecs) {
    if (!existsSync(rel)) continue;
    const d = loadDeckFile(rel);
    pushDeck(d.name || k, d, rel);
  }

  return list;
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

function summarizeTopN(entries, matchResults) {
  const n = entries.length;
  const matrix = Array.from({ length: n }, () =>
    Array.from({ length: n }, () => ({ games: 0, scoreSum: 0, wins: 0, losses: 0, draws: 0 })),
  );
  const overall = entries.map((e, i) => ({
    idx: i,
    cls: normalizeClassName(e.deck),
    name: e.deck.name,
    id: e.deck.id,
    source: e.source,
    tryWr: e.tryWr,
    model: describeModelForDeck(e.deck, 'auto'),
    games: 0,
    wins: 0,
    losses: 0,
    draws: 0,
    firstGames: 0,
    firstScore: 0,
    secondGames: 0,
    secondScore: 0,
    scoreSum: 0,
    winrate: 0,
    firstWr: 0,
    secondWr: 0,
  }));

  let totalRejects = 0;
  let totalErrors = 0;

  for (const m of matchResults) {
    totalRejects += Number(m.rejects || 0);
    totalErrors += Number(m.deciderErrors || 0);
    const sA = gameScore(m.winner);
    const sB = 1 - sA;

    const cAB = matrix[m.aIdx][m.bIdx];
    const cBA = matrix[m.bIdx][m.aIdx];
    cAB.games += 1;
    cAB.scoreSum += sA;
    cBA.games += 1;
    cBA.scoreSum += sB;

    overall[m.aIdx].games += 1;
    overall[m.aIdx].scoreSum += sA;
    overall[m.bIdx].games += 1;
    overall[m.bIdx].scoreSum += sB;

    if (m.seat === 'first') {
      overall[m.aIdx].firstGames += 1;
      overall[m.aIdx].firstScore += sA;
      overall[m.bIdx].secondGames += 1;
      overall[m.bIdx].secondScore += sB;
    } else {
      overall[m.aIdx].secondGames += 1;
      overall[m.aIdx].secondScore += sA;
      overall[m.bIdx].firstGames += 1;
      overall[m.bIdx].firstScore += sB;
    }

    if (m.winner === 'me') {
      cAB.wins += 1;
      cBA.losses += 1;
      overall[m.aIdx].wins += 1;
      overall[m.bIdx].losses += 1;
    } else if (m.winner === 'opponent') {
      cAB.losses += 1;
      cBA.wins += 1;
      overall[m.aIdx].losses += 1;
      overall[m.bIdx].wins += 1;
    } else {
      cAB.draws += 1;
      cBA.draws += 1;
      overall[m.aIdx].draws += 1;
      overall[m.bIdx].draws += 1;
    }
  }

  for (const row of overall) {
    row.winrate = row.games > 0 ? row.scoreSum / row.games : 0;
    row.firstWr = row.firstGames > 0 ? row.firstScore / row.firstGames : 0;
    row.secondWr = row.secondGames > 0 ? row.secondScore / row.secondGames : 0;
  }

  const ranked = [...overall].sort((a, b) => b.winrate - a.winrate || b.tryWr - a.tryWr || a.idx - b.idx);
  return { overall, ranked, matrix, totalRejects, totalErrors };
}

function renderTop15Md({ ranked, matrix, tryoutAll, meta }) {
  const pct = (x) => `${(x * 100).toFixed(1)}%`;
  const lines = [
    '# 全池海选 + 15 × 15 双边满血全循环 15 强权威榜单',
    '',
    `- 对战配置: \`backend=${meta.backend}\`, 海选 \`${meta.tryoutCount}套 × ${meta.tryoutGames}局 (te=${meta.tryoutCap})\` → 循环 \`${ranked.length}×${ranked.length} (${meta.rrTotalGames}局, te=${meta.rrCap}, 每对${meta.rrGames}局)\``,
    `- 拒收: ${meta.totalRejects} | 决策错误: ${meta.totalErrors}`,
    '',
    '## 按循环胜率排序 — 15 强总榜',
    '| 排名 | 职业 | 卡组 | 模型配置 | 战绩 (W/L/D) | 先手 | 后手 | 循环胜率 | 海选胜率 |',
    '|---:|---|---|---|---|---:|---:|---:|---:|',
    ...ranked.map((r, i) => {
      const mod = r.model.modelName ? `${r.model.archetype} (${r.model.modelName}, λ=${r.model.lambda})` : `${r.model.archetype} (纯Φ)`;
      return `| ${i + 1} | ${r.cls} | ${r.name} | ${mod} | ${r.wins}/${r.losses}/${r.draws} | ${pct(r.firstWr)} | ${pct(r.secondWr)} | **${pct(r.winrate)}** | ${pct(r.tryWr)} |`;
    }),
    '',
    '## 15 × 15 对局胜率矩阵（行 = 我方，列 = 对手名次）',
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
    '',
    '## 阶段 1：全部 26 套海选胜率榜（strong 池）',
    '| 海选排名 | 职业 | 卡组 | 模型配置 | 加权胜率 | 入围15强 |',
    '|---:|---|---|---|---:|---|',
    ...tryoutAll.map((t, i) => {
      const mod = t.model.modelName ? `${t.model.archetype} (${t.model.modelName}, λ=${t.model.lambda})` : `${t.model.archetype} (纯Φ)`;
      return `| ${i + 1} | ${t.cls} | ${t.name} | ${mod} | ${pct(t.tryWr)} | ${i < 15 ? 'YES' : '—'} |`;
    }),
  ];
  return lines.join('\n');
}

export async function runTop15Ranking(opts = {}) {
  const workers = Number(opts.workers ?? Math.min(18, Math.max(1, cpus().length - 2)));
  const backend = String(opts.backend ?? 'rust');
  const tryoutGames = Math.trunc(Number(opts.tryoutGames ?? 48));
  const tryoutCap = Math.trunc(Number(opts.tryoutCap ?? 6000));
  const rrGames = Math.max(2, Math.floor(Number(opts.rrGames ?? 10) / 2) * 2);
  const rrCap = Math.trunc(Number(opts.rrCap ?? 8000));
  const seed = Math.trunc(Number(opts.seed ?? 20261220));
  const outDir = String(opts.outDir ?? join('logs', 'league', 'top15-ranking-20261209'));
  const v4StatePath = String(opts.v4State ?? join('logs', 'league', 'rust-fullpower-v4-20261209', 'state.json'));

  mkdirSync(outDir, { recursive: true });
  const candidates = buildCandidate26(v4StatePath);
  console.log(`[Top15] 阶段 1 海选：${candidates.length} 套去重候选，每套 ${tryoutGames} 局 (te=${tryoutCap}, backend=${backend}, w=${workers})...`);

  const tryPool = createEvalPool({
    backend,
    workers,
    profile: 'strong',
    oppArm: 'te',
    oppTeNodeCap: tryoutCap,
  });

  const tryScored = [];
  try {
    for (let i = 0; i < candidates.length; i += 1) {
      const c = candidates[i];
      const res = await tryPool.evaluate(c.deck, {
        meArm: 'te',
        teNodeCap: tryoutCap,
        games: tryoutGames,
        baseSeed: seed,
        deckKey: `try-${i}-${c.key}`,
      });
      const cls = normalizeClassName(c.deck);
      const model = describeModelForDeck(c.deck, 'auto');
      tryScored.push({ ...c, cls, name: c.deck.name, model, tryWr: res.weightedWinrate, rejects: res.rejects, errors: res.deciderErrors });
      console.log(
        `  [${String(i + 1).padStart(2)}/${candidates.length}] [${cls.padEnd(3)}] ${c.deck.name.padEnd(18)} ` +
        `胜率=${(res.weightedWinrate * 100).toFixed(2)}% (rejects=${res.rejects} errs=${res.deciderErrors})`,
      );
    }
  } finally {
    await tryPool.close();
  }

  tryScored.sort((a, b) => b.tryWr - a.tryWr);
  const top15 = tryScored.slice(0, 15);
  console.log(`\n[Top15] 阶段 2 权威全循环：前 15 强 15×15 (105对 × ${rrGames}局 = ${105 * rrGames}局, te=${rrCap})...`);

  const rrPool = createEvalPool({
    backend,
    workers,
    profile: 'strong',
    oppArm: 'te',
    oppTeNodeCap: rrCap,
  });

  let matchResults;
  try {
    const schedule = buildRoundRobinSchedule(top15.length, rrGames, seed + 50000);
    matchResults = await rrPool.runPairMatches({
      rosterKey: 'top15-final',
      rosterDecks: top15.map((x) => x.deck),
      tasks: schedule,
      meArm: 'te',
      oppArm: 'te',
      teNodeCap: rrCap,
      oppTeNodeCap: rrCap,
    });
  } finally {
    await rrPool.close();
  }

  const { ranked, matrix, totalRejects, totalErrors } = summarizeTopN(top15, matchResults);
  const md = renderTop15Md({
    ranked,
    matrix,
    tryoutAll: tryScored,
    meta: {
      backend,
      tryoutCount: candidates.length,
      tryoutGames,
      tryoutCap,
      rrTotalGames: matchResults.length,
      rrGames,
      rrCap,
      totalRejects,
      totalErrors,
    },
  });

  writeFileSync(join(outDir, 'matrix.md'), md, 'utf8');
  writeFileSync(
    join(outDir, 'summary.json'),
    JSON.stringify({ ranked, tryoutAll: tryScored, totalRejects, totalErrors }, null, 2),
    'utf8',
  );

  console.log(`\n[Top15 完成] rejects=${totalRejects} errs=${totalErrors} | 榜单写入: ${join(outDir, 'matrix.md')}`);
  ranked.forEach((r, i) => {
    console.log(`  #${String(i + 1).padStart(2)} [${r.cls.padEnd(3)}] ${r.name.padEnd(18)} ${(r.winrate * 100).toFixed(1)}% (${r.wins}W/${r.losses}L/${r.draws}D)`);
  });
  return { outDir, ranked, totalRejects, totalErrors };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runTop15Ranking({
    workers: arg('--workers', Math.min(18, Math.max(1, cpus().length - 2))),
    backend: arg('--backend', 'rust'),
    tryoutGames: arg('--tryout-games', 48),
    tryoutCap: arg('--tryout-cap', 6000),
    rrGames: arg('--rr-games', 10),
    rrCap: arg('--rr-cap', 8000),
    seed: arg('--seed', 20261220),
    outDir: arg('--out-dir', undefined),
    v4State: arg('--v4-state', undefined),
  });
}
