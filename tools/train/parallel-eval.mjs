// 多核并行加权评测器 + PhiVec 并行采样器 + 联赛循环赛跑批

import { Worker } from 'node:worker_threads';
import { cpus } from 'node:os';
import { performance } from 'node:perf_hooks';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PHI_VECTOR_DIM, PHI_VECTOR_NAMES } from '../../src/decide/phi-vector.js';
import { loadMetaPool, buildMatchupSchedule, loadDeckFile, normalizeDeck } from './meta-pool.mjs';
import { describeModelForDeck } from './decider-factory.mjs';

const WORKER_URL = new URL('./eval-worker.mjs', import.meta.url);

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}

export function gameScore(winner) {
  if (winner === 'me') return 1;
  if (winner === 'opponent') return 0;
  return 0.5;
}

/** 构造可跨多次 evaluate / harvest 复用的常驻多核评测池。 */
export function createEvalPool({
  workers = Math.min(16, Math.max(1, cpus().length - 2)),
  profile = 'weighted',
  includeLalaMirror = true,
  customPool = null,
  oppArm = 'heurTuned',
  oppTeNodeCap = 12000,
  maxTurns = 45,
} = {}) {
  const pool = Array.isArray(customPool) && customPool.length > 0
    ? customPool.map((e, i) => ({
        key: e.key ?? `opp-${i}`,
        oppId: e.oppId ?? e.deck?.id ?? `opp-${i}`,
        name: e.name ?? e.deck?.name ?? `opp-${i}`,
        weight: Number(e.weight ?? 1),
        deck: normalizeDeck(e.deck, e.key ?? `opp-${i}`),
      }))
    : loadMetaPool({ profile, includeLalaMirror });

  const totalW = pool.reduce((acc, e) => acc + Math.max(0, e.weight), 0) || 1;
  for (const e of pool) e.weight = Math.max(0, e.weight) / totalW;

  const nWorkers = Math.max(1, Math.min(32, Math.trunc(Number(workers) || 1)));
  let nextBatchId = 1;
  const inflight = new Map();
  let closed = false;

  const oppWorkerPayload = pool.map((e) => ({
    key: e.key,
    oppId: e.oppId,
    name: e.name,
    deck: e.deck,
  }));

  const workerObjs = [];
  for (let i = 0; i < nWorkers; i += 1) {
    const w = new Worker(WORKER_URL, {
      workerData: {
        oppEntries: oppWorkerPayload,
        oppArm,
        oppTeNodeCap,
        maxTurns,
      },
    });
    w.on('message', (msg) => {
      const cb = inflight.get(msg?.batchId);
      if (!cb) return;
      inflight.delete(msg.batchId);
      if (msg.ok) cb.resolve(msg.results);
      else cb.reject(new Error(msg.error || 'eval-worker failed'));
    });
    w.on('error', (err) => {
      for (const [, cb] of inflight) cb.reject(err);
      inflight.clear();
    });
    workerObjs.push(w);
  }

  function dispatch(worker, payload) {
    return new Promise((resolve, reject) => {
      const batchId = nextBatchId++;
      inflight.set(batchId, { resolve, reject });
      worker.postMessage({ ...payload, batchId });
    });
  }

  async function evaluate(deck, {
    meArm = 'te',
    modelPath = 'auto',
    lambdaOverride = null,
    disableArchetypePhi = false,
    teNodeCap = 12000,
    mulliganMode = 'off',
    games = 160,
    baseSeed = 20260401,
    schedule = null,
    deckKey = '',
  } = {}) {
    if (closed) throw new Error('evalPool 已关闭');
    const normDeck = normalizeDeck(deck, deckKey || deck?.id || 'deck');
    const schedObj = schedule ? { schedule } : buildMatchupSchedule(pool, games, baseSeed);
    const tasks = schedObj.schedule;
    const t0 = performance.now();

    const activeW = Math.min(nWorkers, Math.max(1, tasks.length));
    const shards = Array.from({ length: activeW }, () => []);
    for (let i = 0; i < tasks.length; i += 1) {
      shards[i % activeW].push(tasks[i]);
    }

    const parts = await Promise.all(
      shards.map((shard, wi) =>
        dispatch(workerObjs[wi], {
          cmd: 'run',
          deck: normDeck,
          meArm,
          modelPath,
          lambdaOverride,
          disableArchetypePhi,
          teNodeCap,
          mulliganMode,
          deckKey: deckKey || normDeck.id || 'deck',
          tasks: shard,
        }),
      ),
    );

    const gamesRes = parts.flat().sort((a, b) => a.gameIdx - b.gameIdx);
    const elapsedMs = performance.now() - t0;
    return aggregateResults(normDeck, pool, gamesRes, elapsedMs, { modelPath, lambdaOverride });
  }

  /** 并行采集反事实决策点分叉 PhiVec 样本并写出 tmp_fit_pw_mlp.py 兼容三文件。 */
  async function harvestPhiVec(deck, {
    meArm = 'te',
    modelPath = 'auto',
    lambdaOverride = null,
    disableArchetypePhi = false,
    teNodeCap = 6000,
    mulliganMode = 'off',
    forks = 4,
    topK = 4,
    minCand = 3,
    forkNodeCap = 1500,
    forkPerFirstCap = 200,
    forkA7Turns = 2,
    harvestOppArm = 'r12mix',
    games = 260,
    baseSeed = 20260501,
    schedule = null,
    deckKey = '',
    outPrefix,
  } = {}) {
    if (closed) throw new Error('evalPool 已关闭');
    const normDeck = normalizeDeck(deck, deckKey || deck?.id || 'harvest');
    const schedObj = schedule ? { schedule } : buildMatchupSchedule(pool, games, baseSeed);
    const tasks = schedObj.schedule;
    const t0 = performance.now();

    const activeW = Math.min(nWorkers, Math.max(1, tasks.length));
    const shards = Array.from({ length: activeW }, () => []);
    for (let i = 0; i < tasks.length; i += 1) {
      shards[i % activeW].push(tasks[i]);
    }

    const parts = await Promise.all(
      shards.map((shard, wi) =>
        dispatch(workerObjs[wi], {
          cmd: 'harvest',
          deck: normDeck,
          meArm,
          modelPath,
          lambdaOverride,
          disableArchetypePhi,
          teNodeCap,
          mulliganMode,
          forks,
          topK,
          minCand,
          forkNodeCap,
          forkPerFirstCap,
          forkA7Turns,
          harvestOppArm,
          deckKey: deckKey || normDeck.id || 'harvest',
          tasks: shard,
        }),
      ),
    );

    const allSamples = [];
    let rejects = 0;
    let deciderErrors = 0;
    let wins = 0;
    let losses = 0;
    let draws = 0;
    let validGroups = 0;
    let noInfoGroups = 0;
    let replayFails = 0;
    for (const p of parts) {
      rejects += p.rejects;
      deciderErrors += p.deciderErrors;
      wins += p.wins;
      losses += p.losses;
      draws += p.draws;
      validGroups += Number(p.validGroups ?? 0);
      noInfoGroups += Number(p.noInfoGroups ?? 0);
      replayFails += Number(p.replayFails ?? 0);
      for (const s of p.samples) allSamples.push(s);
    }

    const n = allSamples.length;
    const xBuf = new Float32Array(n * PHI_VECTOR_DIM);
    const yBuf = new Float32Array(n * 5);
    for (let i = 0; i < n; i += 1) {
      const s = allSamples[i];
      const offX = i * PHI_VECTOR_DIM;
      for (let d = 0; d < PHI_VECTOR_DIM; d += 1) xBuf[offX + d] = Number(s.vec[d]) || 0;
      const offY = i * 5;
      yBuf[offY] = s.y;
      yBuf[offY + 1] = s.dpid;
      yBuf[offY + 2] = s.gid;
      yBuf[offY + 3] = s.leafPhi;
      yBuf[offY + 4] = s.hpDiff;
    }

    if (outPrefix) {
      mkdirSync(dirname(outPrefix), { recursive: true });
      writeFileSync(`${outPrefix}.x.f32`, Buffer.from(xBuf.buffer, xBuf.byteOffset, xBuf.byteLength));
      writeFileSync(`${outPrefix}.y.f32`, Buffer.from(yBuf.buffer, yBuf.byteOffset, yBuf.byteLength));
      writeFileSync(
        `${outPrefix}.json`,
        JSON.stringify({
          names: PHI_VECTOR_NAMES,
          dim: PHI_VECTOR_DIM,
          samples: n,
          games: tasks.length,
          wins,
          losses,
          draws,
          validGroups,
          noInfoGroups,
          replayFails,
          rejects,
          deciderErrors,
        }, null, 2),
        'utf8',
      );
    }

    return {
      samples: n,
      games: tasks.length,
      wins,
      losses,
      draws,
      validGroups,
      noInfoGroups,
      replayFails,
      rejects,
      deciderErrors,
      elapsedMs: performance.now() - t0,
    };
  }

  async function runPairMatches({
    rosterKey,
    rosterDecks,
    tasks,
    meArm = 'te',
    oppArm: pairOppArm = 'te',
    teNodeCap = 8000,
    oppTeNodeCap: pairOppCap = 8000,
  }) {
    if (closed) throw new Error('evalPool 已关闭');
    const activeW = Math.min(nWorkers, Math.max(1, tasks.length));
    const shards = Array.from({ length: activeW }, () => []);
    for (let i = 0; i < tasks.length; i += 1) {
      shards[i % activeW].push(tasks[i]);
    }
    const parts = await Promise.all(
      shards.map((shard, wi) =>
        dispatch(workerObjs[wi], {
          cmd: 'pairBatch',
          rosterKey,
          rosterDecks,
          meArm,
          oppArm: pairOppArm,
          teNodeCap,
          oppTeNodeCap: pairOppCap,
          tasks: shard,
        }),
      ),
    );
    return parts.flat().sort((a, b) => a.matchIdx - b.matchIdx);
  }

  async function close() {
    if (closed) return;
    closed = true;
    await Promise.all(workerObjs.map((w) => w.terminate()));
  }

  return { pool, workers: nWorkers, evaluate, harvestPhiVec, runPairMatches, close };
}

/** 汇总对局统计、环境加权胜率、最差3对局与单卡边际归因。 */
export function aggregateResults(deck, pool, gamesRes, elapsedMs = 0, metaOpts = {}) {
  const byOpp = pool.map((e, idx) => {
    const mod = describeModelForDeck(e.deck, 'auto');
    return {
      oppIndex: idx,
      key: e.key,
      name: e.name,
      weight: e.weight,
      modelTag: mod.modelName ? `${mod.archetype}(λ=${mod.lambda})` : mod.archetype,
      games: 0,
      wins: 0,
      losses: 0,
      draws: 0,
      firstGames: 0,
      firstWins: 0,
      secondGames: 0,
      secondWins: 0,
      scoreSum: 0,
      winrate: 0,
      firstWr: 0,
      secondWr: 0,
    };
  });

  let totalWins = 0;
  let totalLosses = 0;
  let totalDraws = 0;
  let totalScore = 0;
  let firstGames = 0;
  let firstScore = 0;
  let secondGames = 0;
  let secondScore = 0;
  let sumTurns = 0;
  let sumRejects = 0;
  let sumErrors = 0;
  let brickT12 = 0;
  let brickT13 = 0;

  for (const g of gamesRes) {
    const m = byOpp[g.oppIndex];
    const s = gameScore(g.winner);
    m.games += 1;
    m.scoreSum += s;
    if (g.winner === 'me') {
      m.wins += 1;
      totalWins += 1;
    } else if (g.winner === 'opponent') {
      m.losses += 1;
      totalLosses += 1;
    } else {
      m.draws += 1;
      totalDraws += 1;
    }
    totalScore += s;
    if (g.seat === 'first') {
      m.firstGames += 1;
      m.firstWins += s;
      firstGames += 1;
      firstScore += s;
    } else {
      m.secondGames += 1;
      m.secondWins += s;
      secondGames += 1;
      secondScore += s;
    }
    sumTurns += Number(g.turns || 0);
    sumRejects += Number(g.rejects || 0);
    sumErrors += Number(g.deciderErrors || 0);
    if (g.brickT12) brickT12 += 1;
    if (g.brickT13) brickT13 += 1;
  }

  let activeWeightSum = 0;
  let weightedSum = 0;
  let weightedVarSum = 0;
  for (const m of byOpp) {
    if (m.games <= 0) continue;
    m.winrate = m.scoreSum / m.games;
    m.firstWr = m.firstGames > 0 ? m.firstWins / m.firstGames : 0;
    m.secondWr = m.secondGames > 0 ? m.secondWins / m.secondGames : 0;
    activeWeightSum += m.weight;
    weightedSum += m.weight * m.winrate;
  }
  const weightedWinrate = activeWeightSum > 0 ? weightedSum / activeWeightSum : 0;
  for (const m of byOpp) {
    if (m.games <= 0 || activeWeightSum <= 0) continue;
    const nw = m.weight / activeWeightSum;
    const p = m.winrate;
    weightedVarSum += (nw * nw) * (p * (1 - p) / m.games);
  }
  const weightedSe = Math.sqrt(weightedVarSum);

  const stableMatchups = byOpp.filter((m) => m.games >= 4);
  const poolForWorst = stableMatchups.length >= 3 ? stableMatchups : byOpp.filter((m) => m.games > 0);
  const worstSorted = [...poolForWorst].sort((a, b) => a.winrate - b.winrate);
  const worst3 = worstSorted.slice(0, Math.min(3, worstSorted.length));
  const worst3Winrate = worst3.length > 0
    ? worst3.reduce((acc, m) => acc + m.winrate, 0) / worst3.length
    : weightedWinrate;

  const nGames = gamesRes.length || 1;
  const brickT12Rate = brickT12 / nGames;
  const brickT13Rate = brickT13 / nGames;
  const compositeScore =
    weightedWinrate
    - 0.15 * Math.max(0, 0.45 - worst3Winrate)
    - 0.10 * brickT12Rate;

  const cardAttr = {};
  for (const entry of deck.cards ?? []) {
    const cid = String(entry.id ?? entry.cardId ?? '');
    if (!cid || cardAttr[cid]) continue;
    let drawnW = 0;
    let drawnScoreW = 0;
    let drawnN = 0;
    let notDrawnW = 0;
    let notDrawnScoreW = 0;
    let notDrawnN = 0;
    let playedN = 0;
    let playedW = 0;
    let playedScoreW = 0;
    let openingN = 0;

    for (const g of gamesRes) {
      const m = byOpp[g.oppIndex];
      const gw = m.weight / Math.max(1, m.games);
      const s = gameScore(g.winner);
      const wasOpening = g.openingIds.includes(cid);
      const wasDrawn = g.drawnIds.includes(cid);
      const wasPlayed = g.playedIds.includes(cid);
      if (wasOpening) openingN += 1;
      if (wasDrawn) {
        drawnN += 1;
        drawnW += gw;
        drawnScoreW += gw * s;
      } else {
        notDrawnN += 1;
        notDrawnW += gw;
        notDrawnScoreW += gw * s;
      }
      if (wasPlayed) {
        playedN += 1;
        playedW += gw;
        playedScoreW += gw * s;
      }
    }

    const drawnWr = drawnW > 0 ? drawnScoreW / drawnW : null;
    const notDrawnWr = notDrawnW > 0 ? notDrawnScoreW / notDrawnW : null;
    const playedWr = playedW > 0 ? playedScoreW / playedW : null;
    const drawnDelta = drawnWr != null && notDrawnWr != null ? drawnWr - notDrawnWr : 0;
    cardAttr[cid] = {
      id: cid,
      name: entry.name,
      count: entry.count,
      cost: entry.cost,
      openingRate: openingN / nGames,
      drawnGames: drawnN,
      drawnRate: drawnN / nGames,
      drawnWr,
      notDrawnWr,
      drawnDelta,
      playedGames: playedN,
      playRate: drawnN > 0 ? playedN / drawnN : 0,
      playedWr,
    };
  }

  return {
    deckName: deck.name,
    deckId: deck.id,
    myModel: describeModelForDeck(deck, metaOpts.modelPath ?? 'auto', metaOpts.lambdaOverride ?? null),
    games: gamesRes.length,
    elapsedMs,
    gamesPerSec: elapsedMs > 0 ? (gamesRes.length * 1000) / elapsedMs : 0,
    rawWinrate: totalScore / nGames,
    weightedWinrate,
    weightedSe,
    worst3Winrate,
    worst3Names: worst3.map((m) => `${m.name}(${(m.winrate * 100).toFixed(1)}%)`),
    compositeScore,
    wins: totalWins,
    losses: totalLosses,
    draws: totalDraws,
    firstWr: firstGames > 0 ? firstScore / firstGames : 0,
    secondWr: secondGames > 0 ? secondScore / secondGames : 0,
    avgTurns: sumTurns / nGames,
    rejects: sumRejects,
    deciderErrors: sumErrors,
    brickT12Rate,
    brickT13Rate,
    matchups: byOpp.filter((m) => m.games > 0),
    cardAttribution: Object.values(cardAttr).sort((a, b) => b.drawnDelta - a.drawnDelta),
    gamesList: gamesRes,
  };
}

/** 按同 seed 配对比较两次评测（严格同一 schedule），计算配对差值与配对 SE。 */
export function compareEvaluations(candRes, baseRes, pool) {
  const baseByIdx = new Map(baseRes.gamesList.map((g) => [g.gameIdx, g]));
  const byOpp = new Map();
  for (const g of candRes.gamesList) {
    const bg = baseByIdx.get(g.gameIdx);
    if (!bg) continue;
    const diff = gameScore(g.winner) - gameScore(bg.winner);
    if (!byOpp.has(g.oppIndex)) byOpp.set(g.oppIndex, []);
    byOpp.get(g.oppIndex).push(diff);
  }

  let wSum = 0;
  let meanSum = 0;
  let varSum = 0;
  let totalPairs = 0;
  for (const [oppIdx, diffs] of byOpp) {
    const n = diffs.length;
    if (n === 0) continue;
    totalPairs += n;
    const w = pool[oppIdx]?.weight ?? 1;
    const mean = diffs.reduce((a, x) => a + x, 0) / n;
    wSum += w;
    meanSum += w * mean;
    if (n > 1) {
      const s2 = diffs.reduce((acc, x) => acc + (x - mean) ** 2, 0) / (n - 1);
      varSum += (w * w) * (s2 / n);
    }
  }
  const pairedDiff = wSum > 0 ? meanSum / wSum : 0;
  const pairedSe = wSum > 0 ? Math.sqrt(varSum) / wSum : 0;
  const tStat = pairedSe > 1e-9 ? pairedDiff / pairedSe : 0;
  return {
    pairs: totalPairs,
    pairedDiff,
    pairedSe,
    tStat,
    compDiff: candRes.compositeScore - baseRes.compositeScore,
  };
}

/** 一次性便捷评测入口（自动创建并回收 worker 池）。 */
export async function evaluateDeck(opts) {
  const poolObj = createEvalPool(opts);
  try {
    return await poolObj.evaluate(opts.deck, opts);
  } finally {
    await poolObj.close();
  }
}

export function formatEvalSummary(res, headerExtra = '') {
  const pct = (x) => `${(x * 100).toFixed(2)}%`;
  const mod = res.myModel ? `${res.myModel.archetype}/${res.myModel.modelName ?? '纯Φ'}(λ=${res.myModel.lambda})` : '';
  const lines = [
    `=== 并行加权评测战报: ${res.deckName} [${mod}] ${headerExtra} ===`,
    `对局: ${res.games} 局 | 耗时: ${(res.elapsedMs / 1000).toFixed(2)}s (${res.gamesPerSec.toFixed(2)} 局/s) | 拒收: ${res.rejects} | 决策错误: ${res.deciderErrors}`,
    `加权胜率: ${pct(res.weightedWinrate)} (±${(res.weightedSe * 100).toFixed(2)}pp) | 原始胜率: ${pct(res.rawWinrate)} | 综合分: ${(res.compositeScore * 100).toFixed(2)}`,
    `先后手: 先手 ${pct(res.firstWr)} / 后手 ${pct(res.secondWr)} | 平均回合: ${res.avgTurns.toFixed(2)} | T1-2卡手: ${pct(res.brickT12Rate)} | 最差3均: ${pct(res.worst3Winrate)} [${res.worst3Names.join(', ')}]`,
    '--- 分对局表现 (按权重降序) ---',
  ];
  const sortedM = [...res.matchups].sort((a, b) => b.weight - a.weight);
  for (const m of sortedM) {
    lines.push(
      `  ${m.name.padEnd(18)} [${m.modelTag.padEnd(14)}] w=${(m.weight * 100).toFixed(1).padStart(4)}% n=${String(m.games).padStart(3)} ` +
      `胜率=${pct(m.winrate).padStart(6)} (${m.wins}W/${m.losses}L/${m.draws}D, 先${pct(m.firstWr)}/后${pct(m.secondWr)})`,
    );
  }
  lines.push('--- 单卡边际胜率贡献 (Drawn vs NotDrawn) ---');
  for (const c of res.cardAttribution) {
    const dw = c.drawnWr == null ? '  N/A ' : pct(c.drawnWr).padStart(6);
    const ndw = c.notDrawnWr == null ? '  N/A ' : pct(c.notDrawnWr).padStart(6);
    const dd = `${c.drawnDelta >= 0 ? '+' : ''}${(c.drawnDelta * 100).toFixed(1)}pp`.padStart(7);
    const pr = pct(c.playRate).padStart(6);
    lines.push(
      `  [${c.id}] ${String(c.name).padEnd(16)} x${c.count} (${c.cost}费) | 抽到率=${pct(c.drawnRate).padStart(6)} 抽胜=${dw} 未抽=${ndw} 边际=${dd} | 打出率=${pr}`,
    );
  }
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const deckPath = arg('--deck', 'data/decks/zzzz-meta-巫师-拉拉土4.json');
  const meArm = arg('--me', 'te');
  const oppArm = arg('--opp', 'heurTuned');
  const games = Number(arg('--games', 160));
  const workers = Number(arg('--workers', Math.min(16, Math.max(1, cpus().length - 2))));
  const profile = arg('--profile', 'weighted');
  const teNodeCap = Number(arg('--te-node-cap', 12000));
  const oppTeNodeCap = Number(arg('--opp-te-node-cap', 12000));
  const mulliganMode = arg('--mulligan', 'off');
  const baseSeed = Number(arg('--seed', 20260401));
  const modelPath = arg('--model', 'auto');
  const lamArg = arg('--lambda', null);
  const lambdaOverride = lamArg != null ? Number(lamArg) : null;
  const disableArchetypePhi = process.argv.includes('--no-arch-phi');
  const outPath = arg('--out', '');

  const deck = loadDeckFile(deckPath);
  const res = await evaluateDeck({
    deck,
    deckKey: deck.id,
    meArm,
    oppArm,
    modelPath,
    lambdaOverride,
    disableArchetypePhi,
    teNodeCap,
    oppTeNodeCap,
    mulliganMode,
    games,
    workers,
    profile,
    baseSeed,
  });

  console.log(formatEvalSummary(res, `| me=${meArm} vs opp=${oppArm} (${profile})`));
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    const slim = { ...res, gamesList: undefined };
    writeFileSync(outPath, JSON.stringify(slim, null, 2), 'utf8');
    console.log(`\n战报已写入: ${outPath}`);
  }
}
