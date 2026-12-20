// 新 15 强全员构筑微调 + 15×15 双边 te(8000) 终榜对比流水线
//
// 流程：
//   1. 从排名 JSON 读取新 15 强阵容（挂载各自最新专属 V 表）；
//   2. 在“微调前”跑一次 15×15 全循环 (1050 局, te=8000) 作为同配置基线；
//   3. 按微调前 15 强环境胜率加权作对手池，逐套调用 optimizeSingleDeck 分层赛马微调（锁核心、单卡归因变异、R3 同种子门禁）；
//   4. 全部 15 套完成后，用相同种子再跑一次 15×15 全循环 (1050 局, te=8000) 输出终榜与微调前后对照战报。
//
// 用法：
//   node tools/train/tune-top15-builds.mjs --workers 18 --backend rust --gens 2 --pop 12 --r1 64 --r2 140 --r3 240 --resume

import { cpus } from 'node:os';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadCards } from '../../src/knowledge/cards.js';
import { normalizeClassName, normalizeDeck } from './meta-pool.mjs';
import { createEvalPool, gameScore } from './parallel-eval.mjs';
import { describeModelForDeck } from './decider-factory.mjs';
import {
  buildCandidatePool,
  countsFromDeck,
  detectDeckSynergies,
  inferCoreLock,
  optimizeSingleDeck,
  summarizeDiff,
} from './auto-build.mjs';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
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

function summarizeRoundRobin(entries, matchResults) {
  const n = entries.length;
  const matrix = Array.from({ length: n }, () =>
    Array.from({ length: n }, () => ({ games: 0, scoreSum: 0, wins: 0, losses: 0, draws: 0 })),
  );
  const overall = entries.map((e, i) => ({
    idx: i,
    cls: normalizeClassName(e.deck),
    name: e.deck.name,
    id: e.deck.id,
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

  const ranked = [...overall].sort((a, b) => b.winrate - a.winrate || a.idx - b.idx);
  return { overall, ranked, matrix, totalRejects, totalErrors };
}

function loadTop15Entries(rankingJsonPath) {
  const raw = JSON.parse(readFileSync(rankingJsonPath, 'utf8'));
  const tryout = raw.tryoutAll ?? [];
  const ranked = raw.ranked ?? [];
  if (ranked.length === 0 || tryout.length === 0) {
    throw new Error(`排名文件缺少 ranked/tryoutAll: ${rankingJsonPath}`);
  }
  return ranked.map((r, pos) => {
    const src = (tryout[r.idx] && tryout[r.idx].deck?.id === r.id && tryout[r.idx].name === r.name)
      ? tryout[r.idx]
      : tryout.find((t) => (t.deck?.id === r.id && t.name === r.name) || (t.source === r.source && t.name === r.name));
    if (!src?.deck) throw new Error(`找不到排第 ${pos + 1} 位卡组「${r.name}」的完整牌表`);
    return {
      rankInit: pos + 1,
      origIdx: r.idx,
      cls: normalizeClassName(src.deck),
      name: src.deck.name,
      id: src.deck.id,
      deck: normalizeDeck(src.deck, src.deck.name),
    };
  });
}

function renderTuneSummaryMd(records, beforeSt, afterSt) {
  const pct = (x) => `${(x * 100).toFixed(1)}%`;
  const pp = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}pp`;
  const afterRankByIdx = new Map((afterSt?.ranked ?? []).map((r, i) => [r.idx, { rank: i + 1, winrate: r.winrate }]));
  const lines = [
    '# 新 15 强逐套构筑微调明细（同组件优先 + 实盘防退化双门禁）',
    '',
    '| 初始排名 | 职业 | 卡组 | 体系 (同组件候选) | 模型 | 核心锁/限编 | 微调与实盘门禁结论 | 改卡明细 | 微调前循环 | 微调后循环 (新名次) |',
    '|---:|---|---|---|---|---|---|---|---:|---|',
  ];
  for (const r of records) {
    const beforeRow = beforeSt.overall[r.idx];
    const afterInfo = afterRankByIdx.get(r.idx);
    const afterCell = afterInfo
      ? `**${pct(afterInfo.winrate)}** (${pp(afterInfo.winrate - beforeRow.winrate)}, #${afterInfo.rank})`
      : '—';
    const mod = r.model?.modelName ? `${r.model.modelName} (λ=${r.model.lambda})` : '纯Φ';
    const synDesc = `${(r.synergies ?? []).join('+') || '通用'} (${r.synCandCount ?? 0}张)`;
    const lockDesc = `${r.lockedCount}张${r.isHighlander ? '/宇宙1' : ''}`;
    const tag = r.status === 'ACCEPTED'
      ? '**ACCEPTED**'
      : (r.status === 'REVERTED_BY_RR' || r.status === 'REVERTED_BY_FINAL_RR' ? `**${r.status}**` : 'KEEP');
    const resStr = `${tag} (${r.r3Note})`;
    lines.push(
      `| #${r.rankInit} | ${r.cls} | ${r.name} | ${synDesc} | ${mod} | ${lockDesc} | ${resStr} | ${r.diffText || '无'} | ${pct(beforeRow.winrate)} | ${afterCell} |`,
    );
  }
  return lines.join('\n');
}

function renderMatrixMd({ entries, beforeSt, afterSt, records, meta }) {
  const pct = (x) => `${(x * 100).toFixed(1)}%`;
  const pp = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}pp`;
  const beforeRankByIdx = new Map(beforeSt.ranked.map((r, i) => [r.idx, { rank: i + 1, winrate: r.winrate }]));
  const recByIdx = new Map(records.map((r) => [r.idx, r]));
  const ranked = afterSt.ranked;

  const lines = [
    '# 新 15 强专属 V 补齐 + 构筑微调后 15 × 15 双边满血全循环终榜',
    '',
    `- 对战配置: \`backend=${meta.backend}\`, 全循环 \`15×15 (${meta.rrGames}局/对, 共${meta.rrTotalGames}局, 双边 te=${meta.rrCap})\``,
    `- 微调前拒收/错误: ${beforeSt.totalRejects}/${beforeSt.totalErrors} | 微调后拒收/错误: ${afterSt.totalRejects}/${afterSt.totalErrors}`,
    '',
    '## 按微调后循环胜率排序 — 15 强终榜及前后对比',
    '| 终榜排名 | 职业 | 卡组 | 生效模型 | 战绩 (W/L/D) | 先手 | 后手 | 终榜胜率 | 微调前 (旧名次) | 改卡 |',
    '|---:|---|---|---|---:|---:|---:|---:|---:|---|',
    ...ranked.map((r, i) => {
      const mod = r.model.modelName ? `${r.model.archetype} (${r.model.modelName}, λ=${r.model.lambda})` : `${r.model.archetype} (纯Φ)`;
      const bef = beforeRankByIdx.get(r.idx);
      const rec = recByIdx.get(r.idx);
      const befStr = bef ? `${pct(bef.winrate)} (#${bef.rank}, ${pp(r.winrate - bef.winrate)})` : '—';
      const diffStr = rec?.promoted ? (rec.diffText || '微调') : '未变';
      return `| ${i + 1} | ${r.cls} | ${r.name} | ${mod} | ${r.wins}/${r.losses}/${r.draws} | ${pct(r.firstWr)} | ${pct(r.secondWr)} | **${pct(r.winrate)}** | ${befStr} | ${diffStr} |`;
    }),
    '',
    '## 15 × 15 对局胜率矩阵（行 = 我方，列 = 对手终榜名次）',
    `| 排名/卡组 \\ 对手 | ${ranked.map((_, i) => `#${i + 1}`).join(' | ')} |`,
    `|---|${ranked.map(() => '---:').join('|')}|`,
    ...ranked.map((r, ri) => {
      const cells = ranked.map((c, ci) => {
        if (ri === ci) return '—';
        const cell = afterSt.matrix[r.idx][c.idx];
        return cell.games > 0 ? pct(cell.scoreSum / cell.games) : 'N/A';
      });
      return `| #${ri + 1} ${r.name} | ${cells.join(' | ')} |`;
    }),
  ];
  return lines.join('\n');
}

async function evalSlotInRoster({ evalPool, rosterDecks, slotIdx, rrSchedule, rrCap, rosterKey }) {
  const subTasks = rrSchedule.filter((t) => t.aIdx === slotIdx || t.bIdx === slotIdx);
  const results = await evalPool.runPairMatches({
    rosterKey,
    rosterDecks,
    tasks: subTasks,
    meArm: 'te',
    oppArm: 'te',
    teNodeCap: rrCap,
    oppTeNodeCap: rrCap,
  });
  let scoreSum = 0;
  for (const m of results) {
    const sA = gameScore(m.winner);
    scoreSum += m.aIdx === slotIdx ? sA : (1 - sA);
  }
  return {
    winrate: results.length > 0 ? scoreSum / results.length : 0,
    results,
  };
}

export async function runTuneTop15(opts = {}) {
  const workers = Number(opts.workers ?? Math.min(18, Math.max(1, cpus().length - 2)));
  const backend = String(opts.backend ?? 'rust');
  const rankingJson = String(opts.rankingJson ?? join('logs', 'league', 'top15-ranking-bigv-20261209', 'summary.json'));
  const outDir = String(opts.outDir ?? join('logs', 'league', 'top15-tuned-20261209'));
  const gens = Math.max(1, Math.trunc(Number(opts.gens ?? 2)));
  const pop = Math.max(4, Math.trunc(Number(opts.pop ?? 12)));
  const r1Games = Math.max(16, Math.trunc(Number(opts.r1 ?? 64)));
  const r2Games = Math.max(32, Math.trunc(Number(opts.r2 ?? 140)));
  const r3Games = Math.max(48, Math.trunc(Number(opts.r3 ?? 240)));
  const teNodeCap = Math.trunc(Number(opts.teNodeCap ?? 6000));
  const rrCap = Math.trunc(Number(opts.rrCap ?? 8000));
  const rrGames = Math.max(2, Math.floor(Number(opts.rrGames ?? 10) / 2) * 2);
  const minT = Number(opts.minT ?? 0.6);
  const seed = Math.trunc(Number(opts.seed ?? 20261400));
  const resume = Boolean(opts.resume);

  mkdirSync(join(outDir, 'decks'), { recursive: true });
  const statePath = join(outDir, 'state.json');
  const cardsLib = loadCards();
  const entries = loadTop15Entries(rankingJson);
  const rrSchedule = buildRoundRobinSchedule(entries.length, rrGames, seed + 50000);

  let beforeSt = null;
  const recordsMap = new Map();
  const tunedDecks = entries.map((e) => e.deck);

  if (resume && existsSync(statePath)) {
    const ck = JSON.parse(readFileSync(statePath, 'utf8'));
    if (ck.beforeSt) beforeSt = ck.beforeSt;
    for (const r of ck.records ?? []) recordsMap.set(r.idx, r);
    for (let i = 0; i < entries.length; i += 1) {
      if (ck.tunedDecks?.[i]) tunedDecks[i] = normalizeDeck(ck.tunedDecks[i], entries[i].name);
    }
  }

  if (!beforeSt) {
    console.log(`[TuneTop15] 阶段 1：运行微调前 15×15 基线全循环 (${rrSchedule.length} 局, te=${rrCap}, backend=${backend})...`);
    const rrPool = createEvalPool({ backend, workers, profile: 'strong', oppArm: 'te', oppTeNodeCap: rrCap });
    let matchResults;
    try {
      matchResults = await rrPool.runPairMatches({
        rosterKey: 'top15-before-tune',
        rosterDecks: entries.map((e) => e.deck),
        tasks: rrSchedule,
        meArm: 'te',
        oppArm: 'te',
        teNodeCap: rrCap,
        oppTeNodeCap: rrCap,
      });
    } finally {
      await rrPool.close();
    }
    beforeSt = summarizeRoundRobin(entries, matchResults);
    console.log(`[TuneTop15] 微调前基线完成: rejects=${beforeSt.totalRejects} errs=${beforeSt.totalErrors}`);
    beforeSt.ranked.forEach((r, i) => {
      const mod = r.model.modelName ? `${r.model.modelName}(λ=${r.model.lambda})` : '纯Φ';
      console.log(`  #${String(i + 1).padStart(2)} [${r.cls.padEnd(3)}] ${r.name.padEnd(16)} ${(r.winrate * 100).toFixed(1)}% | ${mod}`);
    });
  }

  const saveCheckpoint = (afterSt = null) => {
    const recs = entries.map((e, i) => recordsMap.get(i)).filter(Boolean);
    writeFileSync(
      statePath,
      JSON.stringify({ beforeSt, records: recs, tunedDecks, afterSt }, null, 2),
      'utf8',
    );
    writeFileSync(join(outDir, 'tune-summary.md'), renderTuneSummaryMd(recs, beforeSt, afterSt), 'utf8');
  };
  saveCheckpoint();

  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (resume && recordsMap.has(i)) {
      console.log(`[TuneTop15] 跳过已完成 #${e.rankInit} ${e.name}`);
      continue;
    }

    const cls = e.cls;
    const { coreLock, maxCopy, isHighlander } = inferCoreLock(e.deck, cardsLib);
    const lockedCount = Object.values(coreLock).reduce((a, b) => a + b, 0);
    const synergies = detectDeckSynergies(e.deck, cardsLib);
    const candPool = buildCandidatePool(cardsLib, cls, e.deck);
    const synCandCount = candPool.filter((c) => c.synergyMatch).length;
    const beforeRow = beforeSt.overall[i];
    const customOppPool = entries
      .filter((_, j) => j !== i)
      .map((opp) => ({
        key: `top15-${opp.id}`,
        oppId: opp.id,
        name: opp.name,
        weight: Math.max(0.25, (beforeSt.overall.find((o) => o.id === opp.id && o.name === opp.name)?.winrate ?? 0.5) + 0.25),
        deck: opp.deck,
      }));

    console.log(
      `\n[TuneTop15 ${i + 1}/${entries.length}] === #${e.rankInit} ${e.name} (${cls}${isHighlander ? '/宇宙1' : ''}) ` +
      `| 体系=${synergies.join('+') || '通用'} | 锁卡=${lockedCount}张 | 同组件候选=${synCandCount}/${candPool.length}张 ===`,
    );

    const evalPoolFinal = createEvalPool({ workers, customPool: customOppPool, oppArm: 'te', oppTeNodeCap: teNodeCap, backend });
    const evalPoolR1 = createEvalPool({ workers, customPool: customOppPool, oppArm: 'r12mix', oppTeNodeCap: 3000, backend });

    let optRes;
    try {
      optRes = await optimizeSingleDeck({
        baseDeck: e.deck,
        coreLock,
        maxCopy,
        candidatePool: candPool,
        evalPoolR1,
        evalPoolFinal,
        meArm: 'te',
        r1Arm: 'r12mix',
        teNodeCap,
        r1Games,
        r2Games,
        r3Games,
        pop,
        gens,
        seed: seed + i * 7919,
        minT,
        cardsLib,
      });
    } finally {
      await evalPoolFinal.close();
      await evalPoolR1.close();
    }

    const candDeck = optRes.promoted
      ? normalizeDeck({ ...optRes.champ.deck, name: e.deck.name, nameZh: e.deck.nameZh ?? e.deck.name }, e.deck.name)
      : e.deck;
    const baseCounts = countsFromDeck(e.deck, cardsLib);
    const candCounts = countsFromDeck(candDeck, cardsLib);

    if (e.name.includes('拉拉证据土') && (candCounts.get('11034120') ?? 0) !== 3) {
      throw new Error(`护栏触发：拉拉证据土 劫焰奇美拉(11034120) 张数变为 ${candCounts.get('11034120') ?? 0} !== 3`);
    }
    if (e.name.includes('拉拉证据土') && (candCounts.get('10732110') ?? 0) !== (baseCounts.get('10732110') ?? 0)) {
      throw new Error(`护栏触发：拉拉证据土 迷人怪兽(10732110) 张数发生变化`);
    }

    let finalDeck = e.deck;
    let status = 'KEEP';
    let promoted = false;
    let r3Note = optRes.gensLog.at(-1)?.note || '保持原构筑';

    if (optRes.promoted) {
      // 单套 15 强实盘同种子验证门禁：仅把 slot i 换成 candDeck，其余 14 套保持原版，严格跑 140 局 te(8000)
      const tempRosterDecks = entries.map((ent, idx) => (idx === i ? candDeck : ent.deck));
      const rrSlotPool = createEvalPool({ backend, workers, profile: 'strong', oppArm: 'te', oppTeNodeCap: rrCap });
      let candRR;
      try {
        candRR = await evalSlotInRoster({
          evalPool: rrSlotPool,
          rosterDecks: tempRosterDecks,
          slotIdx: i,
          rrSchedule,
          rrCap,
          rosterKey: `verify-slot-${i}`,
        });
      } finally {
        await rrSlotPool.close();
      }
      const rrDelta = candRR.winrate - beforeRow.winrate;
      const pct = (x) => `${(x * 100).toFixed(1)}%`;
      const pp = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}pp`;
      if (rrDelta > 0.005) {
        finalDeck = candDeck;
        status = 'ACCEPTED';
        promoted = true;
        r3Note = `15强实盘 ${pct(beforeRow.winrate)}→${pct(candRR.winrate)} (${pp(rrDelta)})`;
      } else {
        finalDeck = e.deck;
        status = 'REVERTED_BY_RR';
        promoted = false;
        r3Note = `R3晋升但15强实盘 ${pct(candRR.winrate)} <= 原版 ${pct(beforeRow.winrate)} (${pp(rrDelta)})，自动回滚保留原构筑`;
      }
    }

    const finalCounts = countsFromDeck(finalDeck, cardsLib);
    const diff = summarizeDiff(finalCounts, baseCounts, cardsLib);
    const diffText = [...diff.added, ...diff.removed].join(' / ') || '无';

    tunedDecks[i] = finalDeck;
    const outDeckFile = join(outDir, 'decks', `rank${String(i + 1).padStart(2, '0')}-${e.name.replace(/[\\/:*?"<>|]/g, '_')}.json`);
    writeFileSync(outDeckFile, JSON.stringify(finalDeck, null, 2), 'utf8');

    recordsMap.set(i, {
      idx: i,
      rankInit: e.rankInit,
      cls,
      name: e.name,
      id: e.id,
      synergies,
      synCandCount,
      model: describeModelForDeck(finalDeck, 'auto'),
      lockedCount,
      isHighlander,
      promoted,
      status,
      diffText,
      r3Note,
      outDeckFile,
    });
    console.log(`  => [${status}] ${diffText} | ${r3Note}`);
    saveCheckpoint();
  }

  console.log(`\n[TuneTop15] 阶段 3：运行微调后 15×15 终榜全循环 (${rrSchedule.length} 局, te=${rrCap})...`);
  const rrPoolAfter = createEvalPool({ backend, workers, profile: 'strong', oppArm: 'te', oppTeNodeCap: rrCap });
  let afterMatchResults;
  let afterSt;
  try {
    afterMatchResults = await rrPoolAfter.runPairMatches({
      rosterKey: 'top15-after-tune',
      rosterDecks: tunedDecks,
      tasks: rrSchedule,
      meArm: 'te',
      oppArm: 'te',
      teNodeCap: rrCap,
      oppTeNodeCap: rrCap,
    });
    afterSt = summarizeRoundRobin(
      entries.map((e, i) => ({ ...e, deck: tunedDecks[i] })),
      afterMatchResults,
    );

    // 终榜联合防回撤复核：若任何已晋升卡组在终榜中胜率低于微调前，则对照当前环境原构筑胜率，若原构筑更优立即回滚
    for (let i = 0; i < entries.length; i += 1) {
      const rec = recordsMap.get(i);
      if (!rec?.promoted) continue;
      const beforeWr = beforeSt.overall[i].winrate;
      const afterWr = afterSt.overall[i].winrate;
      if (afterWr < beforeWr) {
        console.log(
          `\n[联合防回撤复核] #${i + 1} ${rec.name} 终榜胜率 ${(afterWr * 100).toFixed(1)}% < 微调前 ${(beforeWr * 100).toFixed(1)}%，实测原构筑在当前终榜环境下表现...`,
        );
        const origRoster = tunedDecks.map((d, idx) => (idx === i ? entries[i].deck : d));
        const origCheck = await evalSlotInRoster({
          evalPool: rrPoolAfter,
          rosterDecks: origRoster,
          slotIdx: i,
          rrSchedule,
          rrCap,
          rosterKey: `final-revert-check-${i}`,
        });
        if (origCheck.winrate >= afterWr) {
          console.log(
            `  -> 原构筑在当前终榜环境下胜率 ${(origCheck.winrate * 100).toFixed(1)}% >= 微调版 ${(afterWr * 100).toFixed(1)}%，回滚保留原构筑！`,
          );
          tunedDecks[i] = entries[i].deck;
          writeFileSync(rec.outDeckFile, JSON.stringify(entries[i].deck, null, 2), 'utf8');
          const byId = new Map(origCheck.results.map((u) => [u.matchIdx, u]));
          afterMatchResults = afterMatchResults.map((m) => byId.get(m.matchIdx) ?? m);
          afterSt = summarizeRoundRobin(
            entries.map((e, idx) => ({ ...e, deck: tunedDecks[idx] })),
            afterMatchResults,
          );
          recordsMap.set(i, {
            ...rec,
            promoted: false,
            status: 'REVERTED_BY_FINAL_RR',
            diffText: '无',
            r3Note: `联合终榜回撤 (${(afterWr * 100).toFixed(1)}% < 原版 ${(origCheck.winrate * 100).toFixed(1)}%)，已自动回滚`,
          });
        } else {
          console.log(
            `  -> 确认微调版 ${(afterWr * 100).toFixed(1)}% 仍优于当前环境下原构筑 ${(origCheck.winrate * 100).toFixed(1)}%，保留微调版。`,
          );
        }
      }
    }
  } finally {
    await rrPoolAfter.close();
  }
  const records = entries.map((_, i) => recordsMap.get(i));
  saveCheckpoint(afterSt);

  const matrixMd = renderMatrixMd({
    entries,
    beforeSt,
    afterSt,
    records,
    meta: { backend, rrGames, rrTotalGames: afterMatchResults.length, rrCap },
  });
  writeFileSync(join(outDir, 'matrix.md'), matrixMd, 'utf8');
  writeFileSync(join(outDir, 'summary.json'), JSON.stringify({ beforeSt, afterSt, records, tunedDecks }, null, 2), 'utf8');

  console.log(`\n[TuneTop15 完成] rejects=${afterSt.totalRejects} errs=${afterSt.totalErrors} | 终榜: ${join(outDir, 'matrix.md')}`);
  afterSt.ranked.forEach((r, i) => {
    console.log(`  #${String(i + 1).padStart(2)} [${r.cls.padEnd(3)}] ${r.name.padEnd(16)} ${(r.winrate * 100).toFixed(1)}% (${r.wins}W/${r.losses}L/${r.draws}D)`);
  });
  return { outDir, beforeSt, afterSt, records };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runTuneTop15({
    workers: arg('--workers', Math.min(18, Math.max(1, cpus().length - 2))),
    backend: arg('--backend', 'rust'),
    rankingJson: arg('--ranking-json', undefined),
    outDir: arg('--out-dir', undefined),
    gens: arg('--gens', 2),
    pop: arg('--pop', 12),
    r1: arg('--r1', 64),
    r2: arg('--r2', 140),
    r3: arg('--r3', 240),
    teNodeCap: arg('--te-node-cap', 6000),
    rrCap: arg('--rr-cap', 8000),
    rrGames: arg('--rr-games', 10),
    minT: arg('--min-t', 0.6),
    seed: arg('--seed', 20261400),
    resume: process.argv.includes('--resume'),
  });
}
