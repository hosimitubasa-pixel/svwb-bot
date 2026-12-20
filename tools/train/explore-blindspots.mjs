// 15 强构筑破壁（全卡池盲区穷举）& 起手留牌盲区自动寻优引擎
//
// 流程：
//   1. 读取最新权威 15 强榜单，先跑 微调前 15×15 全循环 (1050 局, te=8000) 基线；
//   2. 逐套做 280 局双边 te(6000) 单卡 X 光透视，提取每张卡的 drawnDelta 与 openingDelta；
//   3. 自动生成 3 档留牌方案并在 200 局同种子 te(6000) 下配对实测 vs 不换牌，揪出假核心与真核；
//   4. 放宽核心锁至 18 张（保护拉拉证据土 3 奇美拉等），对最弱内鬼卡执行全卡池单卡换入初筛 (r12mix 48局)，
//      配额选取 Top 4 同组件 + Top 4 跨轴/中立奇兵与内部重组进 R2(140局) -> R3(240局) -> 15强实盘140局 te(8000) 防退化门禁；
//   5. 运行破壁后 15×15 终榜全循环 + 联合防回撤复核，输出 build-blindspots.md 与 matrix.md。

import { cpus } from 'node:os';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadCards } from '../../src/knowledge/cards.js';
import { buildMatchupSchedule, loadDeckFile, normalizeClassName, normalizeDeck } from './meta-pool.mjs';
import { compareEvaluations, createEvalPool, gameScore } from './parallel-eval.mjs';
import { describeModelForDeck } from './decider-factory.mjs';
import {
  buildCandidatePool,
  countsFromDeck,
  deckHash,
  detectDeckSynergies,
  findRotatedCards,
  inferCoreLock,
  isValidBuild,
  materializeDeck,
  sanitizeRotationDeck,
  summarizeDiff,
} from './auto-build.mjs';

const ROTATION_CLEAN_REPLACEMENTS = {
  'gw-503027': { name: '中速梦魇2', path: 'data/decks/svwb-梦魇-14.json' },
  'gw-503018': { name: '快攻梦魇1', path: 'data/decks/svwb-梦魇-16.json' },
  'gw-559138': { name: '融合仇2', path: 'data/decks/z-meta-复仇者-融合仇2.json' },
  'gw-573927': { name: '海盗皇1', path: 'data/decks/svwb-皇家-13.json' },
  'gw-565666': { name: '进化兔教1', path: 'data/decks/svwb-主教-17.json' },
  'gw-503019': { name: '造物仇1', path: 'data/decks/svwb-复仇者-14.json' },
};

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
    matrix[m.aIdx][m.bIdx].games += 1;
    matrix[m.aIdx][m.bIdx].scoreSum += sA;
    matrix[m.bIdx][m.aIdx].games += 1;
    matrix[m.bIdx][m.aIdx].scoreSum += sB;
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
      matrix[m.aIdx][m.bIdx].wins += 1;
      matrix[m.bIdx][m.aIdx].losses += 1;
      overall[m.aIdx].wins += 1;
      overall[m.bIdx].losses += 1;
    } else if (m.winner === 'opponent') {
      matrix[m.aIdx][m.bIdx].losses += 1;
      matrix[m.bIdx][m.aIdx].wins += 1;
      overall[m.aIdx].losses += 1;
      overall[m.bIdx].wins += 1;
    } else {
      matrix[m.aIdx][m.bIdx].draws += 1;
      matrix[m.bIdx][m.aIdx].draws += 1;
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

function loadTop15Entries(rankingJsonPath, cardsLib) {
  const raw = JSON.parse(readFileSync(rankingJsonPath, 'utf8'));
  const tryout = raw.tryoutAll ?? [];
  const ranked = raw.ranked ?? [];
  return ranked.map((r, pos) => {
    const src = (tryout[r.idx] && tryout[r.idx].deck?.id === r.id && tryout[r.idx].name === r.name)
      ? tryout[r.idx]
      : tryout.find((t) => (t.deck?.id === r.id && t.name === r.name) || (t.source === r.source && t.name === r.name));
    if (!src?.deck) throw new Error(`找不到排第 ${pos + 1} 位卡组「${r.name}」的完整牌表`);
    let deck = normalizeDeck(src.deck, src.deck.name);
    const rep = ROTATION_CLEAN_REPLACEMENTS[String(deck.id)];
    if (rep) {
      deck = normalizeDeck(loadDeckFile(rep.path), rep.name);
      console.log(`[轮换替代] #${pos + 1} ${r.name} (${r.id}) → ${deck.name} (${rep.path})`);
    }
    const badBefore = findRotatedCards(deck, cardsLib);
    if (badBefore.length > 0) {
      const cleaned = sanitizeRotationDeck(deck, cardsLib);
      deck = normalizeDeck(cleaned.deck, deck.name);
      console.log(`[轮换清洗] #${pos + 1} ${deck.name} 移除退环境卡: ${cleaned.removed.map((x) => `${x.name}x${x.count}`).join(', ')}`);
    }
    const badAfter = findRotatedCards(deck, cardsLib);
    if (badAfter.length > 0) {
      throw new Error(`卡组「${deck.name}」仍含非轮换卡牌: ${badAfter.map((x) => `${x.name}(${x.id})`).join(', ')}`);
    }
    return {
      rankInit: pos + 1,
      cls: normalizeClassName(deck),
      name: deck.name,
      id: deck.id,
      deck,
    };
  });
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
  return { winrate: results.length > 0 ? scoreSum / results.length : 0, results };
}

function buildMulliganArms(cardAttrMap) {
  const list = Object.values(cardAttrMap ?? {});
  const dataKeepIds = list
    .filter((a) => (a.openingGames ?? 0) >= 8 && (a.openingDelta > 0.02 || (a.cost <= 2 && a.openingDelta > -0.02)))
    .map((a) => a.id);
  const lowCurveCoreIds = list
    .filter((a) => (a.openingGames ?? 0) >= 8 && a.openingDelta > 0.04)
    .map((a) => a.id);
  const sharpCoreIds = list
    .filter((a) => (a.openingGames ?? 0) >= 8 && a.openingDelta > 0.03)
    .map((a) => a.id);
  return [
    { key: 'dataKeep', label: '数据高胜率留牌(Δ>2%或低费不拖)', spec: { keepCardIds: dataKeepIds, keepNames: [] } },
    { key: 'lowCurveCore', label: '保≤2费垫子+大核(Δ>4%)', spec: { keepCardIds: lowCurveCoreIds, keepNames: [], maxCost: 2 } },
    { key: 'sharpCore', label: '保1费垫子+强核(Δ>3%)', spec: { keepCardIds: sharpCoreIds, keepNames: [], maxCost: 1 } },
  ];
}

function buildExhaustiveCandidates({
  baseDeck,
  baseCounts,
  coreLock,
  maxCopy,
  candPool,
  attrList,
  cardsLib,
}) {
  const poolById = new Map(candPool.map((c) => [c.id, c]));
  const trimmable = [];
  for (const a of attrList) {
    const cur = baseCounts.get(a.id) ?? 0;
    const minNeed = Number(coreLock[a.id] ?? 0);
    if (cur > minNeed) {
      trimmable.push({ id: a.id, name: a.name, avail: cur - minNeed, delta: Number(a.drawnDelta ?? 0) });
    }
  }
  trimmable.sort((a, b) => a.delta - b.delta);
  const weakTargets = trimmable.slice(0, 2);
  if (weakTargets.length === 0) return [];

  const seen = new Set([deckHash(baseCounts)]);
  const candidates = [];
  const tryPush = (countsMap, category, addCardName, removeCardName) => {
    if (!isValidBuild(countsMap, coreLock, poolById, maxCopy, cardsLib)) return;
    const h = deckHash(countsMap);
    if (seen.has(h)) return;
    seen.add(h);
    const deck = materializeDeck(baseDeck, countsMap, cardsLib, `bs-${candidates.length + 1}`);
    candidates.push({ counts: countsMap, hash: h, deck, category, addCardName, removeCardName });
  };

  // 1. 全卡池单卡换入（用最弱内鬼 -1 置换本职业+中立全部轮换合法候选卡 +1）
  const primaryWeak = weakTargets[0];
  for (const c of candPool) {
    if (c.id === primaryWeak.id) continue;
    const curAdd = baseCounts.get(c.id) ?? 0;
    const cap = Math.max(Number(coreLock[c.id] ?? 0), Math.min(maxCopy, c.deckLimit));
    if (curAdd + 1 > cap) continue;
    const m = new Map(baseCounts);
    const curW = m.get(primaryWeak.id) ?? 0;
    if (curW <= 1) m.delete(primaryWeak.id);
    else m.set(primaryWeak.id, curW - 1);
    m.set(c.id, curAdd + 1);
    const isNewToDeck = curAdd === 0;
    const cat = c.synergyMatch ? 'synergy' : (isNewToDeck ? 'cross' : 'internal');
    tryPush(m, cat, `${c.name}+1`, `${primaryWeak.name}-1`);
  }

  // 2. 次弱内鬼 -1，尝试同组件高优先级或原表未带的跨轴奇兵 +1（限定高权重以控总规模）
  if (weakTargets.length >= 2) {
    const secWeak = weakTargets[1];
    const sortedPool = [...candPool].sort((a, b) => b.priority - a.priority);
    for (const c of sortedPool.slice(0, 35)) {
      if (c.id === secWeak.id) continue;
      const curAdd = baseCounts.get(c.id) ?? 0;
      const cap = Math.max(Number(coreLock[c.id] ?? 0), Math.min(maxCopy, c.deckLimit));
      if (curAdd + 1 > cap) continue;
      const m = new Map(baseCounts);
      const curW = m.get(secWeak.id) ?? 0;
      if (curW <= 1) m.delete(secWeak.id);
      else m.set(secWeak.id, curW - 1);
      m.set(c.id, curAdd + 1);
      const cat = c.synergyMatch ? 'synergy' : (curAdd === 0 ? 'cross' : 'internal');
      tryPush(m, cat, `${c.name}+1`, `${secWeak.name}-1`);
    }
  }

  // 3. 打破 3 张惯性内部重组：负贡献卡 -1，队内高正贡献且 < maxCopy 卡 +1
  const topInternal = [...attrList]
    .filter((a) => (baseCounts.get(a.id) ?? 0) < Math.min(maxCopy, poolById.get(a.id)?.deckLimit ?? 3))
    .sort((a, b) => (b.drawnDelta ?? 0) - (a.drawnDelta ?? 0))
    .slice(0, 4);
  for (const w of weakTargets) {
    for (const st of topInternal) {
      if (w.id === st.id) continue;
      const m = new Map(baseCounts);
      const curW = m.get(w.id) ?? 0;
      if (curW <= 1) m.delete(w.id);
      else m.set(w.id, curW - 1);
      m.set(st.id, (m.get(st.id) ?? 0) + 1);
      tryPush(m, 'internal', `${st.name}+1`, `${w.name}-1`);
    }
  }

  return candidates;
}

function renderBlindspotsMd(records, beforeSt, afterSt) {
  const pct = (x) => `${(x * 100).toFixed(1)}%`;
  const pp = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}pp`;
  const afterByIdx = new Map((afterSt?.ranked ?? []).map((r, i) => [r.idx, { rank: i + 1, winrate: r.winrate }]));

  const lines = [
    '# 新 15 强构筑盲区破壁与起手留牌寻优总览',
    '',
    '## 一、起手留牌盲区寻优结果（200 局同种子双边 `te=6000` vs 不换牌）',
    '| 初始 | 卡组 | 不换牌胜率 | 最优留牌方案 | 最优胜率 (增益 / t值) | 起手真核 (`openingΔ > +5%`) | 人类直觉假核心 (`cost≤3 & openingΔ < -4%`) |',
    '|---:|---|---:|---|---:|---|---|',
  ];
  for (const r of records) {
    const m = r.mulligan ?? {};
    const bestStr = m.bestDiff != null
      ? `**${pct(m.bestWr)}** (${pp(m.bestDiff)}, t=${Number(m.bestT ?? 0).toFixed(2)})`
      : '—';
    lines.push(
      `| #${r.rankInit} | ${r.name} | ${pct(m.offWr ?? 0)} | ${m.bestLabel || '不换牌'} | ${bestStr} | ${m.trueCores || '无'} | ${m.trapCards || '无'} |`,
    );
  }

  lines.push(
    '',
    '## 二、单卡 X 光诊断 & 全卡池破壁构筑结果（单套 15 强 140 局 `te=8000` + 终榜复核）',
    '| 初始 | 卡组 | 负贡献内鬼 Top2 (`drawnΔ`) | 穷举规模 (R1→R2→R3) | 门禁结论 | 破壁改卡 | 微调前→终榜 (新名次) |',
    '|---:|---|---|---:|---|---|---:|',
  );
  for (const r of records) {
    const bef = beforeSt.overall[r.idx];
    const aft = afterByIdx.get(r.idx);
    const aftStr = aft ? `${pct(bef.winrate)} → **${pct(aft.winrate)}** (${pp(aft.winrate - bef.winrate)}, #${aft.rank})` : pct(bef.winrate);
    lines.push(
      `| #${r.rankInit} | ${r.name} | ${r.weakCards || '无'} | ${r.r1Count ?? 0}→${r.r2Count ?? 0}→${r.r3Count ?? 0} | **${r.status}** (${r.note}) | ${r.diffText || '无'} | ${aftStr} |`,
    );
  }
  return lines.join('\n');
}

function renderMatrixMd({ beforeSt, afterSt, records, meta }) {
  const pct = (x) => `${(x * 100).toFixed(1)}%`;
  const pp = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}pp`;
  const beforeRankByIdx = new Map(beforeSt.ranked.map((r, i) => [r.idx, { rank: i + 1, winrate: r.winrate }]));
  const recByIdx = new Map(records.map((r) => [r.idx, r]));
  const ranked = afterSt.ranked;

  return [
    '# 盲区构筑破壁后 15 × 15 双边满血全循环终榜',
    '',
    `- 对战配置: \`backend=${meta.backend}\`, 全循环 \`15×15 (${meta.rrGames}局/对, 共${meta.rrTotalGames}局, 双边 te=${meta.rrCap})\``,
    `- 微调前拒收/错误: ${beforeSt.totalRejects}/${beforeSt.totalErrors} | 破壁后拒收/错误: ${afterSt.totalRejects}/${afterSt.totalErrors}`,
    '',
    '## 终榜排名及前后对比',
    '| 终榜排名 | 职业 | 卡组 | 生效模型 | 战绩 (W/L/D) | 先手 | 后手 | 终榜胜率 | 破壁前 (旧名次) | 破壁改卡 |',
    '|---:|---|---|---|---:|---:|---:|---:|---:|---|',
    ...ranked.map((r, i) => {
      const mod = r.model.modelName ? `${r.model.archetype} (${r.model.modelName}, λ=${r.model.lambda})` : `${r.model.archetype} (纯Φ)`;
      const bef = beforeRankByIdx.get(r.idx);
      const rec = recByIdx.get(r.idx);
      const befStr = bef ? `${pct(bef.winrate)} (#${bef.rank}, ${pp(r.winrate - bef.winrate)})` : '—';
      const diffStr = rec?.promoted ? (rec.diffText || '破壁') : '未变';
      return `| ${i + 1} | ${r.cls} | ${r.name} | ${mod} | ${r.wins}/${r.losses}/${r.draws} | ${pct(r.firstWr)} | ${pct(r.secondWr)} | **${pct(r.winrate)}** | ${befStr} | ${diffStr} |`;
    }),
  ].join('\n');
}

export async function runExploreBlindspots(opts = {}) {
  const workers = Number(opts.workers ?? Math.min(18, Math.max(1, cpus().length - 2)));
  const backend = String(opts.backend ?? 'rust');
  const rankingJson = String(opts.rankingJson ?? join('logs', 'league', 'top15-ranking-final-20261209', 'summary.json'));
  const outDir = String(opts.outDir ?? join('logs', 'league', 'blindspot-20261209'));
  const teNodeCap = Math.trunc(Number(opts.teNodeCap ?? 6000));
  const rrCap = Math.trunc(Number(opts.rrCap ?? 8000));
  const rrGames = Math.max(2, Math.floor(Number(opts.rrGames ?? 10) / 2) * 2);
  const seed = Math.trunc(Number(opts.seed ?? 20261600));
  const resume = Boolean(opts.resume);

  mkdirSync(join(outDir, 'decks'), { recursive: true });
  const statePath = join(outDir, 'state.json');
  const cardsLib = loadCards();
  const entries = loadTop15Entries(rankingJson, cardsLib);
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
    console.log(`[Blindspot] 阶段 1：运行破壁前 15×15 全循环基线 (${rrSchedule.length} 局, te=${rrCap})...`);
    const rrPool = createEvalPool({ backend, workers, profile: 'strong', oppArm: 'te', oppTeNodeCap: rrCap });
    let matchResults;
    try {
      matchResults = await rrPool.runPairMatches({
        rosterKey: 'blindspot-before',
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
    console.log(`[Blindspot] 基线完成: rejects=${beforeSt.totalRejects} errs=${beforeSt.totalErrors}`);
  }

  const saveCheckpoint = (afterSt = null) => {
    const recs = entries.map((_, i) => recordsMap.get(i)).filter(Boolean);
    writeFileSync(statePath, JSON.stringify({ beforeSt, records: recs, tunedDecks, afterSt }, null, 2), 'utf8');
    writeFileSync(join(outDir, 'build-blindspots.md'), renderBlindspotsMd(recs, beforeSt, afterSt), 'utf8');
  };
  saveCheckpoint();

  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (resume && recordsMap.has(i)) {
      console.log(`[Blindspot] 跳过已完成 #${e.rankInit} ${e.name}`);
      continue;
    }

    const cls = e.cls;
    const beforeRow = beforeSt.overall[i];
    const synergies = detectDeckSynergies(e.deck, cardsLib);
    const { coreLock, maxCopy, isHighlander } = inferCoreLock(e.deck, cardsLib, { targetLocked: 18 });
    const candPool = buildCandidatePool(cardsLib, cls, e.deck);
    const customOppPool = entries
      .filter((_, j) => j !== i)
      .map((opp) => ({
        key: `top15-${opp.id}`,
        oppId: opp.id,
        name: opp.name,
        weight: Math.max(0.25, (beforeSt.overall.find((o) => o.id === opp.id && o.name === opp.name)?.winrate ?? 0.5) + 0.25),
        deck: opp.deck,
      }));

    console.log(`\n[Blindspot ${i + 1}/${entries.length}] === #${e.rankInit} ${e.name} (${cls}) | 体系=${synergies.join('+') || '通用'} | 放宽锁=${Object.values(coreLock).reduce((a, b) => a + b, 0)}张 ===`);

    const evalPoolFinal = createEvalPool({ workers, customPool: customOppPool, oppArm: 'te', oppTeNodeCap: teNodeCap, backend });
    const evalPoolR1 = createEvalPool({ workers, customPool: customOppPool, oppArm: 'r12mix', oppTeNodeCap: 3000, backend });

    let finalDeck = e.deck;
    let status = 'KEEP';
    let promoted = false;
    let note = '';
    let weakCards = '';
    let r1Count = 0;
    let r2Count = 0;
    let r3Count = 0;
    let mullReport = {};

    try {
      // A. 单卡 X 光透视（280 局双边 te=6000）
      const xraySched = buildMatchupSchedule(customOppPool, 280, seed + i * 10007 + 1).schedule;
      const xrayRes = await evalPoolFinal.evaluate(e.deck, {
        meArm: 'te',
        teNodeCap,
        mulliganMode: 'off',
        schedule: xraySched,
        deckKey: `xray-${i}`,
      });
      const attrList = Object.values(xrayRes.cardAttribution ?? {});
      const sortedWeak = [...attrList]
        .filter((a) => (a.drawnGames ?? 0) >= 20)
        .sort((a, b) => a.drawnDelta - b.drawnDelta);
      weakCards = sortedWeak.slice(0, 2).map((a) => `${a.name}(${(a.drawnDelta * 100).toFixed(1)}%)`).join(' / ');

      const trueCores = [...attrList]
        .filter((a) => (a.openingGames ?? 0) >= 8 && a.openingDelta > 0.05)
        .sort((a, b) => b.openingDelta - a.openingDelta)
        .slice(0, 3)
        .map((a) => `${a.name}(+${(a.openingDelta * 100).toFixed(1)}%)`)
        .join(', ');
      const trapCards = [...attrList]
        .filter((a) => (a.openingGames ?? 0) >= 8 && a.cost <= 3 && a.openingDelta < -0.04)
        .sort((a, b) => a.openingDelta - b.openingDelta)
        .slice(0, 3)
        .map((a) => `${a.name}(${(a.openingDelta * 100).toFixed(1)}%)`)
        .join(', ');

      // B. 起手留牌盲区寻优（200 局同种子双边 te=6000）
      const mullSched = buildMatchupSchedule(customOppPool, 200, seed + i * 10007 + 201).schedule;
      const offRes = await evalPoolFinal.evaluate(e.deck, {
        meArm: 'te',
        teNodeCap,
        mulliganMode: 'off',
        schedule: mullSched,
        deckKey: `mull-off-${i}`,
      });
      const mullArms = buildMulliganArms(xrayRes.cardAttribution);
      let bestMull = null;
      for (const arm of mullArms) {
        if ((arm.spec.keepCardIds?.length ?? 0) === 0 && arm.spec.maxCost == null) continue;
        const mRes = await evalPoolFinal.evaluate(e.deck, {
          meArm: 'te',
          teNodeCap,
          mulliganMode: arm.spec,
          schedule: mullSched,
          deckKey: `mull-${arm.key}-${i}`,
        });
        const cmp = compareEvaluations(mRes, offRes, customOppPool);
        if (!bestMull || cmp.pairedDiff > bestMull.cmp.pairedDiff) {
          bestMull = { arm, res: mRes, cmp };
        }
      }
      mullReport = {
        offWr: offRes.weightedWinrate,
        bestLabel: bestMull && bestMull.cmp.pairedDiff > 0 ? bestMull.arm.label : '不换牌最优',
        bestWr: bestMull && bestMull.cmp.pairedDiff > 0 ? bestMull.res.weightedWinrate : offRes.weightedWinrate,
        bestDiff: bestMull ? bestMull.cmp.pairedDiff : 0,
        bestT: bestMull ? bestMull.cmp.tStat : 0,
        trueCores,
        trapCards,
      };
      console.log(`  [留牌寻优] off=${(offRes.weightedWinrate * 100).toFixed(1)}% vs 最优「${mullReport.bestLabel}」=${(mullReport.bestWr * 100).toFixed(1)}% (diff=${(mullReport.bestDiff * 100).toFixed(1)}pp, t=${mullReport.bestT.toFixed(2)}) | 假核心: ${trapCards || '无'}`);

      // C. 全卡池盲区穷举
      const baseCounts = countsFromDeck(e.deck, cardsLib);
      const exhaustCands = buildExhaustiveCandidates({
        baseDeck: e.deck,
        baseCounts,
        coreLock,
        maxCopy,
        candPool,
        attrList,
        cardsLib,
      });
      r1Count = exhaustCands.length;

      if (exhaustCands.length > 0) {
        const r1Sched = buildMatchupSchedule(customOppPool, 48, seed + i * 10007 + 401).schedule;
        const r1Base = await evalPoolR1.evaluate(e.deck, {
          meArm: 'r12mix',
          teNodeCap,
          schedule: r1Sched,
          deckKey: `bs-r1-base-${i}`,
        });
        const r1Scored = [];
        for (const c of exhaustCands) {
          const res = await evalPoolR1.evaluate(c.deck, {
            meArm: 'r12mix',
            teNodeCap,
            schedule: r1Sched,
            deckKey: `bs-r1-${c.hash}`,
          });
          r1Scored.push({ ...c, r1: res, r1Diff: res.compositeScore - r1Base.compositeScore });
        }
        r1Scored.sort((a, b) => b.r1Diff - a.r1Diff);

        // 强制配额挑 Top 8 进 R2（最多 4 同组件 + 最多 4 跨轴奇兵/内部重组）
        const synTop = r1Scored.filter((x) => x.category === 'synergy').slice(0, 4);
        const oddTop = r1Scored.filter((x) => x.category !== 'synergy').slice(0, 4);
        const pickedSet = new Set([...synTop, ...oddTop]);
        const r2Finalists = [...pickedSet];
        for (const x of r1Scored) {
          if (r2Finalists.length >= 8) break;
          if (!pickedSet.has(x)) {
            pickedSet.add(x);
            r2Finalists.push(x);
          }
        }
        r2Count = r2Finalists.length;

        const r2Sched = buildMatchupSchedule(customOppPool, 140, seed + i * 10007 + 601).schedule;
        const r2Base = await evalPoolFinal.evaluate(e.deck, {
          meArm: 'te',
          teNodeCap,
          schedule: r2Sched,
          deckKey: `bs-r2-base-${i}`,
        });
        for (const c of r2Finalists) {
          c.r2 = await evalPoolFinal.evaluate(c.deck, {
            meArm: 'te',
            teNodeCap,
            schedule: r2Sched,
            deckKey: `bs-r2-${c.hash}`,
          });
          c.cmpR2 = compareEvaluations(c.r2, r2Base, customOppPool);
        }
        r2Finalists.sort((a, b) => b.r2.compositeScore - a.r2.compositeScore);

        const r3Finalists = r2Finalists.slice(0, Math.min(2, r2Finalists.length));
        r3Count = r3Finalists.length;
        const r3Sched = buildMatchupSchedule(customOppPool, 240, seed + i * 10007 + 801).schedule;
        const r3Base = await evalPoolFinal.evaluate(e.deck, {
          meArm: 'te',
          teNodeCap,
          schedule: r3Sched,
          deckKey: `bs-r3-base-${i}`,
        });
        let bestCand = null;
        for (const c of r3Finalists) {
          c.r3 = await evalPoolFinal.evaluate(c.deck, {
            meArm: 'te',
            teNodeCap,
            schedule: r3Sched,
            deckKey: `bs-r3-${c.hash}`,
          });
          c.cmpR3 = compareEvaluations(c.r3, r3Base, customOppPool);
          if (!bestCand || c.r3.compositeScore > bestCand.r3.compositeScore) bestCand = c;
        }

        if (bestCand && bestCand.r3.compositeScore > r3Base.compositeScore && bestCand.cmpR3.pairedDiff > 0.005 && bestCand.cmpR3.tStat >= 0.6) {
          const candDeck = normalizeDeck({ ...bestCand.deck, name: e.deck.name, nameZh: e.deck.nameZh ?? e.deck.name }, e.deck.name);
          const candCounts = countsFromDeck(candDeck, cardsLib);
          if (e.name.includes('拉拉证据土') && ((candCounts.get('11034120') ?? 0) !== 3 || (candCounts.get('10732110') ?? 0) !== (baseCounts.get('10732110') ?? 0))) {
            throw new Error('护栏触发：拉拉证据土关键卡被异常改动');
          }
          // 单套 15 强实盘 140 局双边 te(8000) 防退化决战
          const tempRoster = entries.map((ent, idx) => (idx === i ? candDeck : ent.deck));
          const rrSlotPool = createEvalPool({ backend, workers, profile: 'strong', oppArm: 'te', oppTeNodeCap: rrCap });
          let candRR;
          try {
            candRR = await evalSlotInRoster({
              evalPool: rrSlotPool,
              rosterDecks: tempRoster,
              slotIdx: i,
              rrSchedule,
              rrCap,
              rosterKey: `bs-verify-slot-${i}`,
            });
          } finally {
            await rrSlotPool.close();
          }
          const rrDelta = candRR.winrate - beforeRow.winrate;
          if (rrDelta > 0.005) {
            finalDeck = candDeck;
            promoted = true;
            status = `ACCEPTED(${bestCand.category})`;
            note = `R3 +${(bestCand.cmpR3.pairedDiff * 100).toFixed(1)}pp(t=${bestCand.cmpR3.tStat.toFixed(2)}), 15强实盘 ${(beforeRow.winrate * 100).toFixed(1)}%→${(candRR.winrate * 100).toFixed(1)}% (+${(rrDelta * 100).toFixed(1)}pp)`;
          } else {
            status = 'REVERTED_BY_RR';
            note = `R3过线但15强实盘 ${(candRR.winrate * 100).toFixed(1)}% <= ${(beforeRow.winrate * 100).toFixed(1)}%`;
          }
        } else if (bestCand) {
          note = `最佳挑战(${bestCand.category}:${bestCand.addCardName}/${bestCand.removeCardName}) R3 diff=${(bestCand.cmpR3.pairedDiff * 100).toFixed(1)}pp t=${bestCand.cmpR3.tStat.toFixed(2)} 未过门禁`;
        }
      }
    } finally {
      await evalPoolFinal.close();
      await evalPoolR1.close();
    }

    const baseCounts = countsFromDeck(e.deck, cardsLib);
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
      weakCards,
      r1Count,
      r2Count,
      r3Count,
      mulligan: mullReport,
      promoted,
      status,
      note,
      diffText,
      outDeckFile,
    });
    console.log(`  => [${status}] ${diffText} | ${note}`);
    saveCheckpoint();
  }

  console.log(`\n[Blindspot] 阶段 3：运行破壁后 15×15 终榜全循环 (${rrSchedule.length} 局, te=${rrCap})...`);
  const rrPoolAfter = createEvalPool({ backend, workers, profile: 'strong', oppArm: 'te', oppTeNodeCap: rrCap });
  let afterMatchResults;
  let afterSt;
  try {
    afterMatchResults = await rrPoolAfter.runPairMatches({
      rosterKey: 'blindspot-after',
      rosterDecks: tunedDecks,
      tasks: rrSchedule,
      meArm: 'te',
      oppArm: 'te',
      teNodeCap: rrCap,
      oppTeNodeCap: rrCap,
    });
    afterSt = summarizeRoundRobin(entries.map((e, i) => ({ ...e, deck: tunedDecks[i] })), afterMatchResults);

    for (let i = 0; i < entries.length; i += 1) {
      const rec = recordsMap.get(i);
      if (!rec?.promoted) continue;
      if (afterSt.overall[i].winrate < beforeSt.overall[i].winrate) {
        const origRoster = tunedDecks.map((d, idx) => (idx === i ? entries[i].deck : d));
        const origCheck = await evalSlotInRoster({
          evalPool: rrPoolAfter,
          rosterDecks: origRoster,
          slotIdx: i,
          rrSchedule,
          rrCap,
          rosterKey: `bs-final-revert-${i}`,
        });
        if (origCheck.winrate >= afterSt.overall[i].winrate) {
          console.log(`  [终榜防回撤] #${i + 1} ${rec.name} 自动回滚保留原构筑 (${(origCheck.winrate * 100).toFixed(1)}% >= ${(afterSt.overall[i].winrate * 100).toFixed(1)}%)`);
          tunedDecks[i] = entries[i].deck;
          writeFileSync(rec.outDeckFile, JSON.stringify(entries[i].deck, null, 2), 'utf8');
          const byId = new Map(origCheck.results.map((u) => [u.matchIdx, u]));
          afterMatchResults = afterMatchResults.map((m) => byId.get(m.matchIdx) ?? m);
          afterSt = summarizeRoundRobin(entries.map((e, idx) => ({ ...e, deck: tunedDecks[idx] })), afterMatchResults);
          recordsMap.set(i, {
            ...rec,
            promoted: false,
            status: 'REVERTED_BY_FINAL_RR',
            diffText: '无',
            note: `联合终榜回撤，已回滚保留原构筑`,
          });
        }
      }
    }
  } finally {
    await rrPoolAfter.close();
  }

  const records = entries.map((_, i) => recordsMap.get(i));
  saveCheckpoint(afterSt);
  writeFileSync(join(outDir, 'matrix.md'), renderMatrixMd({ beforeSt, afterSt, records, meta: { backend, rrGames, rrTotalGames: afterMatchResults.length, rrCap } }), 'utf8');
  writeFileSync(join(outDir, 'summary.json'), JSON.stringify({ beforeSt, afterSt, records, tunedDecks }, null, 2), 'utf8');
  console.log(`\n[Blindspot 完成] rejects=${afterSt.totalRejects} errs=${afterSt.totalErrors} | 报告: ${join(outDir, 'build-blindspots.md')}`);
  return { outDir, beforeSt, afterSt, records };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runExploreBlindspots({
    workers: arg('--workers', Math.min(18, Math.max(1, cpus().length - 2))),
    backend: arg('--backend', 'rust'),
    rankingJson: arg('--ranking-json', undefined),
    outDir: arg('--out-dir', undefined),
    teNodeCap: arg('--te-node-cap', 6000),
    rrCap: arg('--rr-cap', 8000),
    rrGames: arg('--rr-games', 10),
    seed: arg('--seed', 20261600),
    resume: process.argv.includes('--resume'),
  });
}
