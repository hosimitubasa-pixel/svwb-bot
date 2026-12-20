// 全 7 职业保底最强 + Top 10 循环对战 + 垫底自动调卡整体进化引擎
//
// 每轮流程：
//   1. 跑通当前 10 强（7 职业全覆盖 + Top 3）全循环双边 A7+V 对战（换代后增量重跑 9 对）；
//   2. 统计 10×10 胜率矩阵与每套卡组的总胜率；
//   3. 选中当前胜率最低（且未在冷却期）的卡组，以当前其余 9 强按胜率加权作对手池；
//   4. 用 R1 快筛 → R2/R3 双边满血 A7+V 配对赛马锁定核心微调该垫底卡组；
//   5. 过门禁则替换进阵容、增量更新矩阵，推动整个环境水位螺旋上升。
//
// 用法：
//   node tools/train/league-evolve.mjs --cycles 5 --rr-games 8 --pop 8 --r1 40 --r2 80 --r3 160 --me te --opp te

import { cpus, setPriority, constants as osConstants } from 'node:os';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadCards } from '../../src/knowledge/cards.js';
import {
  ALL_SEVEN_CLASSES,
  loadLeagueRoster,
  normalizeClassName,
  normalizeDeck,
} from './meta-pool.mjs';
import { createEvalPool, gameScore } from './parallel-eval.mjs';
import { describeModelForDeck } from './decider-factory.mjs';
import {
  buildCandidatePool,
  countsFromDeck,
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
        const pairSeed = baseSeed + ((i * 31 + j) * 1009 + p) * 131;
        tasks.push({ matchIdx: matchIdx++, aIdx: i, bIdx: j, seat: 'first', seed: pairSeed });
        tasks.push({ matchIdx: matchIdx++, aIdx: i, bIdx: j, seat: 'second', seed: pairSeed + 1 });
      }
    }
  }
  return tasks;
}

/** 根据全循环单局结果聚合出 10×10 胜率矩阵与每套卡组排名。 */
function summarizeLeagueStandings(roster, matchResults) {
  const n = roster.length;
  const matrix = Array.from({ length: n }, () =>
    Array.from({ length: n }, () => ({ games: 0, scoreSum: 0, wins: 0, losses: 0, draws: 0 })),
  );
  const overall = roster.map((slotObj, i) => ({
    slot: i,
    cls: normalizeClassName(slotObj.deck),
    name: slotObj.deck.name,
    id: slotObj.deck.id,
    model: describeModelForDeck(slotObj.deck, 'auto'),
    games: 0,
    wins: 0,
    losses: 0,
    draws: 0,
    scoreSum: 0,
    winrate: 0,
  }));

  let totalRejects = 0;
  let totalErrors = 0;

  for (const m of matchResults) {
    totalRejects += Number(m.rejects || 0);
    totalErrors += Number(m.deciderErrors || 0);
    const sA = gameScore(m.winner);
    const sB = 1 - sA;

    const cellAB = matrix[m.aIdx][m.bIdx];
    const cellBA = matrix[m.bIdx][m.aIdx];
    cellAB.games += 1;
    cellAB.scoreSum += sA;
    cellBA.games += 1;
    cellBA.scoreSum += sB;

    overall[m.aIdx].games += 1;
    overall[m.aIdx].scoreSum += sA;
    overall[m.bIdx].games += 1;
    overall[m.bIdx].scoreSum += sB;

    if (m.winner === 'me') {
      cellAB.wins += 1;
      cellBA.losses += 1;
      overall[m.aIdx].wins += 1;
      overall[m.bIdx].losses += 1;
    } else if (m.winner === 'opponent') {
      cellAB.losses += 1;
      cellBA.wins += 1;
      overall[m.aIdx].losses += 1;
      overall[m.bIdx].wins += 1;
    } else {
      cellAB.draws += 1;
      cellBA.draws += 1;
      overall[m.aIdx].draws += 1;
      overall[m.bIdx].draws += 1;
    }
  }

  for (const row of overall) {
    row.winrate = row.games > 0 ? row.scoreSum / row.games : 0;
  }

  const ranked = [...overall].sort((a, b) => b.winrate - a.winrate || a.slot - b.slot);
  return { overall, ranked, matrix, totalRejects, totalErrors };
}

/** 可选：从全部 22 套卡组中按「全 7 职业各保底最强 1 套 + 其余胜率最高 3 套」筛选 10 强初始阵容。 */
async function selectTop10FromAll22({ evalPool, meArm, teNodeCap, gamesPerDeck = 44, seed = 20260401 }) {
  const all22 = loadLeagueRoster({ mode: 'all22' });
  console.log(`[海选] 正在从 ${all22.length} 套卡组里海选全 7 职业最强 + Top 10...`);
  const scored = [];
  for (let i = 0; i < all22.length; i += 1) {
    const item = all22[i];
    const res = await evalPool.evaluate(item.deck, {
      meArm,
      teNodeCap,
      games: gamesPerDeck,
      baseSeed: seed + 5000,
      deckKey: `select-${i}-${item.key}`,
    });
    scored.push({
      ...item,
      cls: normalizeClassName(item.deck),
      winrate: res.weightedWinrate,
      score: res.compositeScore,
    });
    console.log(
      `  [${String(i + 1).padStart(2)}/${all22.length}] ${item.deck.name.padEnd(18)} (${normalizeClassName(item.deck)}) ` +
      `胜率=${(res.weightedWinrate * 100).toFixed(2)}%`,
    );
  }

  scored.sort((a, b) => b.winrate - a.winrate);
  const picked = [];
  const usedIdx = new Set();

  // 第一阶段：每个职业严格选取胜率最高的那 1 套
  for (const cls of ALL_SEVEN_CLASSES) {
    const bestIdx = scored.findIndex((s, idx) => !usedIdx.has(idx) && s.cls === cls);
    if (bestIdx >= 0) {
      usedIdx.add(bestIdx);
      picked.push({ ...scored[bestIdx], slot: picked.length });
    }
  }
  // 第二阶段：补足剩馀名额到 10 套
  for (let idx = 0; idx < scored.length && picked.length < 10; idx += 1) {
    if (usedIdx.has(idx)) continue;
    usedIdx.add(idx);
    picked.push({ ...scored[idx], slot: picked.length });
  }
  return picked;
}

function renderMatrixMarkdown({ roster, standings, history, meta }) {
  const pct = (x) => `${(x * 100).toFixed(1)}%`;
  const lines = [
    '# 全 7 职业 Top 10 循环进化战报',
    '',
    `- 对战配置: \`backend=${meta.backend ?? 'rust'}\`, \`me=${meta.meArm}\` vs \`opp=${meta.oppArm}\` (\`r1Arm=${meta.r1Arm}\`, \`teNodeCap=${meta.teNodeCap}\`, 每对 \`${meta.rrGames}\` 局)`,
    `- 拒收: ${standings.totalRejects} | 决策错误: ${standings.totalErrors}`,
    '',
    '## 当前 10 强排名与 7 职业覆盖',
    '| 排名 | Slot | 职业 | 卡组 | 模型配置 | 战绩 (W/L/D) | 循环胜率 |',
    '|---:|---:|---|---|---|---|---:|',
    ...standings.ranked.map((r, rankIdx) => {
      const modStr = r.model.modelName ? `${r.model.archetype} (${r.model.modelName}, λ=${r.model.lambda})` : `${r.model.archetype} (纯Φ)`;
      return `| ${rankIdx + 1} | #${r.slot} | ${r.cls} | ${r.name} | ${modStr} | ${r.wins}/${r.losses}/${r.draws} | **${pct(r.winrate)}** |`;
    }),
    '',
    '## 10 × 10 对局胜率矩阵（行 = 我方，列 = 对手 Slot）',
    `| Slot \\ Opp | ${roster.map((r) => `#${r.slot}`).join(' | ')} |`,
    `|---|${roster.map(() => '---:').join('|')}|`,
  ];

  for (const r of standings.ranked) {
    const cells = roster.map((c) => {
      if (r.slot === c.slot) return '—';
      const cell = standings.matrix[r.slot][c.slot];
      return cell.games > 0 ? pct(cell.scoreSum / cell.games) : 'N/A';
    });
    lines.push(`| #${r.slot} ${r.name} | ${cells.join(' | ')} |`);
  }

  lines.push('', '## 历轮底部调卡记录');
  for (const h of history) {
    lines.push(
      `- Cycle ${h.cycle}: 选中垫底 **#${h.targetSlot} ${h.targetName}** (循环胜率 ${pct(h.beforeWr)}) → ` +
      `${h.promoted ? `**晋升为 ${h.afterName}** (${h.note})` : `保持原构筑 (${h.note})`} | ` +
      `全场垫底线=${pct(h.minWrAfter)} 平均=${pct(h.avgWrAfter)}`,
    );
  }
  return lines.join('\n');
}

export async function runLeagueEvolve(opts = {}) {
  const cycles = Math.max(1, Math.trunc(Number(opts.cycles ?? 5)));
  const rrGames = Math.max(2, Math.floor(Number(opts.rrGames ?? 8) / 2) * 2);
  const meArm = String(opts.meArm ?? 'te');
  const oppArm = String(opts.oppArm ?? 'te');
  const r1Arm = String(opts.r1Arm ?? ((meArm === 'te' || oppArm === 'te') ? 'r12mix' : meArm));
  const teNodeCap = Number(opts.teNodeCap ?? 8000);
  const oppTeNodeCap = Number(opts.oppTeNodeCap ?? teNodeCap);
  const pop = Math.max(2, Math.trunc(Number(opts.pop ?? 8)));
  const r1Games = Math.max(8, Math.trunc(Number(opts.r1 ?? 40)));
  const r2Games = Math.max(16, Math.trunc(Number(opts.r2 ?? 80)));
  const r3Games = Math.max(24, Math.trunc(Number(opts.r3 ?? 160)));
  const minT = Number(opts.minT ?? 0.4);
  const workers = Number(opts.workers ?? Math.min(16, Math.max(1, cpus().length - 2)));
  const backend = String(opts.backend ?? 'rust');
  const seed = Math.trunc(Number(opts.seed ?? 20260401));
  const selectFromAll = Boolean(opts.selectFromAll);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = String(opts.outDir ?? join('logs', 'league', `top10-${stamp}`));
  const resumeDir = String(opts.resume ?? '');

  if (opts.lowPriority) {
    try {
      setPriority(0, osConstants.priority.PRIORITY_BELOW_NORMAL);
    } catch {
      // ignore unsupported OS priority error
    }
  }

  mkdirSync(join(outDir, 'decks'), { recursive: true });
  const cardsLib = loadCards();

  let roster;
  let startCycle = 1;
  let history = [];
  let matchResults = null;
  const failStreaks = new Map();
  const cooldowns = new Map();
  const globalSeenBySlot = new Map();

  if (resumeDir && existsSync(join(resumeDir, 'state.json'))) {
    const st = JSON.parse(readFileSync(join(resumeDir, 'state.json'), 'utf8'));
    roster = st.roster.map((r) => ({ ...r, deck: normalizeDeck(r.deck, r.key) }));
    startCycle = Number(st.nextCycle ?? 1);
    history = st.history ?? [];
    matchResults = st.matchResults ?? null;
    for (const [k, v] of Object.entries(st.failStreaks ?? {})) failStreaks.set(Number(k), v);
    for (const [k, v] of Object.entries(st.cooldowns ?? {})) cooldowns.set(Number(k), v);
  } else if (selectFromAll) {
    const selPool = createEvalPool({ workers, profile: 'strong', oppArm: 'r12mix', oppTeNodeCap: 3000, backend });
    try {
      roster = await selectTop10FromAll22({ evalPool: selPool, meArm: 'r12mix', teNodeCap: 3000, gamesPerDeck: 44, seed });
    } finally {
      await selPool.close();
    }
  } else {
    roster = loadLeagueRoster({ mode: 'top10' });
  }

  // 验证 7 职业全部覆盖
  const coveredClasses = new Set(roster.map((r) => normalizeClassName(r.deck)));
  for (const cls of ALL_SEVEN_CLASSES) {
    if (!coveredClasses.has(cls)) {
      throw new Error(`联赛阵容缺失职业「${cls}」，当前覆盖: ${[...coveredClasses].join(',')}`);
    }
  }

  console.log(`[League] 10 强初始阵容已就绪（backend=${backend}, 7 职业全覆盖: ${[...coveredClasses].join('/')}）`);
  for (const r of roster) {
    const mod = describeModelForDeck(r.deck, 'auto');
    const modLabel = mod.modelName ? `${mod.archetype}/${mod.modelName}(λ=${mod.lambda})` : `${mod.archetype}(纯Φ)`;
    console.log(`  #Slot${r.slot} [${normalizeClassName(r.deck)}] ${r.deck.name} -> ${modLabel}`);
  }
  const rrPool = createEvalPool({ workers, profile: 'strong', oppArm, oppTeNodeCap, backend });
  const allSchedule = buildRoundRobinSchedule(roster.length, rrGames, seed + 10000);
  let lastUpdatedSlot = -1;

  try {
    for (let cycle = startCycle; cycle <= cycles; cycle += 1) {
      const rosterDecks = roster.map((r) => r.deck);
      const rosterKey = `cycle-${cycle}-${roster.map((r) => r.deck.name).join('|')}`;

      if (!matchResults) {
        console.log(`[Cycle ${cycle}/${cycles}] 正在运行 10 强全循环 (${allSchedule.length} 局, me=${meArm} vs opp=${oppArm})...`);
        matchResults = await rrPool.runPairMatches({
          rosterKey,
          rosterDecks,
          tasks: allSchedule,
          meArm,
          oppArm,
          teNodeCap,
          oppTeNodeCap,
        });
      } else if (lastUpdatedSlot >= 0) {
        const subTasks = allSchedule.filter((t) => t.aIdx === lastUpdatedSlot || t.bIdx === lastUpdatedSlot);
        console.log(`[Cycle ${cycle}/${cycles}] 增量重跑变更卡组 #${lastUpdatedSlot} 相关 ${subTasks.length} 局...`);
        const updated = await rrPool.runPairMatches({
          rosterKey,
          rosterDecks,
          tasks: subTasks,
          meArm,
          oppArm,
          teNodeCap,
          oppTeNodeCap,
        });
        const byId = new Map(updated.map((u) => [u.matchIdx, u]));
        matchResults = matchResults.map((m) => byId.get(m.matchIdx) ?? m);
      }

      let standings = summarizeLeagueStandings(roster, matchResults);
      console.log(
        `[Cycle ${cycle}] 榜单 Top3: ${standings.ranked.slice(0, 3).map((r) => `#${r.slot}${r.name}(${(r.winrate * 100).toFixed(1)}%)`).join(' / ')} | ` +
        `垫底: #${standings.ranked.at(-1).slot}${standings.ranked.at(-1).name}(${(standings.ranked.at(-1).winrate * 100).toFixed(1)}%) | ` +
        `rejects=${standings.totalRejects} errs=${standings.totalErrors}`,
      );

      // 挑选未在冷却期的最低胜率卡组
      const candidatesForTune = [...standings.ranked].reverse();
      const pickedRow = candidatesForTune.find((r) => (cooldowns.get(r.slot) ?? 0) <= 0) ?? candidatesForTune[0];
      const targetSlot = pickedRow.slot;
      const targetObj = roster[targetSlot];
      const targetCls = normalizeClassName(targetObj.deck);
      const { coreLock, maxCopy, isHighlander } = inferCoreLock(targetObj.deck, cardsLib);
      const candPool = buildCandidatePool(cardsLib, targetCls);

      // 用其余 9 套按当前循环胜率加权作为对手池
      const customOppPool = roster
        .filter((r) => r.slot !== targetSlot)
        .map((r) => {
          const row = standings.overall[r.slot];
          return {
            key: `slot-${r.slot}-${r.deck.name}`,
            oppId: r.deck.id,
            name: r.deck.name,
            weight: Math.max(0.25, (row?.winrate ?? 0.5) + 0.25),
            deck: r.deck,
          };
        });

      console.log(
        `[Cycle ${cycle}] 锁定调整目标 #${targetSlot}「${targetObj.deck.name}」(${targetCls}${isHighlander ? '/宇宙限1' : ''}, ` +
        `核心锁=${Object.values(coreLock).reduce((a, b) => a + b, 0)}张, 候选池=${candPool.length}张)`,
      );

      const evalPoolFinal = createEvalPool({
        workers,
        customPool: customOppPool,
        oppArm,
        oppTeNodeCap,
        backend,
      });
      const evalPoolR1 = r1Arm === oppArm
        ? evalPoolFinal
        : createEvalPool({
            workers,
            customPool: customOppPool,
            oppArm: r1Arm,
            oppTeNodeCap: 3000,
            backend,
          });

      let optRes;
      try {
        if (!globalSeenBySlot.has(targetSlot)) globalSeenBySlot.set(targetSlot, new Set());
        optRes = await optimizeSingleDeck({
          baseDeck: targetObj.deck,
          coreLock,
          maxCopy,
          candidatePool: candPool,
          evalPoolR1,
          evalPoolFinal,
          meArm,
          r1Arm,
          teNodeCap,
          r1Games,
          r2Games,
          r3Games,
          pop,
          gens: 1,
          startGen: 1,
          seed: seed + cycle * 7919,
          minT,
          cardsLib,
          seenHashes: globalSeenBySlot.get(targetSlot),
        });
      } finally {
        await evalPoolFinal.close();
        if (evalPoolR1 !== evalPoolFinal) await evalPoolR1.close();
      }

      let note = optRes.gensLog[0]?.note ?? '无可用新变体';
      const oldName = targetObj.deck.name;
      if (optRes.promoted) {
        const dDiff = summarizeDiff(optRes.champ.counts, countsFromDeck(targetObj.deck, cardsLib), cardsLib);
        const newDeck = {
          ...optRes.champ.deck,
          name: `${targetObj.key}-c${cycle}`,
          nameZh: `${targetObj.key}-c${cycle}`,
        };
        roster[targetSlot] = {
          ...targetObj,
          deck: normalizeDeck(newDeck, targetObj.key),
        };
        failStreaks.set(targetSlot, 0);
        // 刚调优并晋升后设基础冷却，确保下一轮强制轮换到其他底部卡组
        cooldowns.set(targetSlot, 2);
        lastUpdatedSlot = targetSlot;
        note = `+${dDiff.added.join('/')} -${dDiff.removed.join('/')} (${note})`;

        // 立刻增量更新矩阵供本轮准确归档
        const subTasks = allSchedule.filter((t) => t.aIdx === targetSlot || t.bIdx === targetSlot);
        const newDecks = roster.map((r) => r.deck);
        const updated = await rrPool.runPairMatches({
          rosterKey: `post-${cycle}-${targetSlot}`,
          rosterDecks: newDecks,
          tasks: subTasks,
          meArm,
          oppArm,
          teNodeCap,
          oppTeNodeCap,
        });
        const byId = new Map(updated.map((u) => [u.matchIdx, u]));
        matchResults = matchResults.map((m) => byId.get(m.matchIdx) ?? m);
        standings = summarizeLeagueStandings(roster, matchResults);
        // 本轮末尾已即时刷新目标卡组的 9 对对局，下一轮开头不重复跑
        lastUpdatedSlot = -1;
      } else {
        lastUpdatedSlot = -1;
        const streak = (failStreaks.get(targetSlot) ?? 0) + 1;
        failStreaks.set(targetSlot, streak);
        if (streak >= 2) {
          cooldowns.set(targetSlot, 3);
          failStreaks.set(targetSlot, 0);
        } else {
          cooldowns.set(targetSlot, 2);
        }
      }

      // 统一下调全部槽位冷却（新设 2 → 1 至少跳过 1 轮，连败 3 → 2 跳过 2 轮）
      for (const [s, cd] of cooldowns) {
        if (cd > 0) cooldowns.set(s, cd - 1);
      }

      const minWrAfter = Math.min(...standings.overall.map((o) => o.winrate));
      const avgWrAfter = standings.overall.reduce((a, o) => a + o.winrate, 0) / standings.overall.length;
      history.push({
        cycle,
        targetSlot,
        targetName: oldName,
        beforeWr: pickedRow.winrate,
        promoted: optRes.promoted,
        afterName: roster[targetSlot].deck.name,
        note,
        minWrAfter,
        avgWrAfter,
      });

      console.log(
        `[Cycle ${cycle} 结束] 换代=${optRes.promoted ? 'YES' : 'NO'} (${note}) | ` +
        `当前垫底胜率=${(minWrAfter * 100).toFixed(1)}%`,
      );

      for (const r of roster) {
        writeFileSync(
          join(outDir, 'decks', `slot${String(r.slot).padStart(2, '0')}-${r.key}.json`),
          JSON.stringify(r.deck, null, 2),
          'utf8',
        );
      }
      writeFileSync(
        join(outDir, 'matrix.md'),
        renderMatrixMarkdown({
          roster,
          standings,
          history,
          meta: { backend, meArm, oppArm, r1Arm, teNodeCap, rrGames },
        }),
        'utf8',
      );
      writeFileSync(
        join(outDir, 'state.json'),
        JSON.stringify({
          nextCycle: cycle + 1,
          roster,
          history,
          matchResults,
          failStreaks: Object.fromEntries(failStreaks),
          cooldowns: Object.fromEntries(cooldowns),
        }, null, 2),
        'utf8',
      );
    }

    return { outDir, roster, history };
  } finally {
    await rrPool.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const res = await runLeagueEvolve({
    cycles: arg('--cycles', 5),
    rrGames: arg('--rr-games', 8),
    meArm: arg('--me', 'te'),
    oppArm: arg('--opp', 'te'),
    r1Arm: arg('--r1-arm', undefined),
    teNodeCap: arg('--te-node-cap', 8000),
    oppTeNodeCap: arg('--opp-te-node-cap', undefined),
    pop: arg('--pop', 8),
    r1: arg('--r1', 40),
    r2: arg('--r2', 80),
    r3: arg('--r3', 160),
    minT: arg('--min-t', 0.4),
    workers: arg('--workers', Math.min(16, Math.max(1, cpus().length - 2))),
    backend: arg('--backend', 'rust'),
    seed: arg('--seed', 20260401),
    selectFromAll: process.argv.includes('--select-from-all'),
    lowPriority: process.argv.includes('--low-priority'),
    outDir: arg('--out-dir', undefined),
    resume: arg('--resume', undefined),
  });
  console.log(`\n全职业循环进化完成，战报目录: ${res.outDir}`);
}
