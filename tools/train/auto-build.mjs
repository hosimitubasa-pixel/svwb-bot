// 自动 Build 优化器 v2（分层多保真赛马 + 全职业/宇宙卡组核心锁 + 单卡归因引导变异）
//
// 用法（CLI）：
//   node tools/train/auto-build.mjs --preset lala4 --gens 6 --pop 12 --r1 60 --r2 160 --r3 320 --me te --opp te --profile strong
//   node tools/train/auto-build.mjs --deck data/decks/tournament/573928-ハイランダーネメシス.json --gens 3 --pop 8 --r1 40 --r2 80 --r3 160

import { cpus } from 'node:os';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDeckFile, buildMatchupSchedule, normalizeClassName } from './meta-pool.mjs';
import { createEvalPool, compareEvaluations } from './parallel-eval.mjs';

const CARD_BLACKLIST = new Set(['10514110']); // 极罕见特异卡不进自动构筑池

export const PRESETS = {
  lala4: {
    deckPath: 'data/decks/zzzz-meta-巫师-拉拉土4.json',
    cls: '巫师',
    coreLock: {
      '10031210': 3, // 魔女的炼金炉
      '11032310': 3, // 解谜旋律
      '11033310': 3, // 诺茵华薇儿的审讯
      '11034110': 3, // 迷歌侦探·诺茵华薇儿
      '10734110': 3, // 万食的安纳提玛·拉拉安瑟姆
      '10733110': 3, // 甜美存在
      '10732110': 3, // 迷人怪兽
      '11031120': 3, // 戏法女巫
      '11034120': 1, // 劫焰奇美拉（保底 1，可加至 3）
    },
  },
};

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickWeighted(items, weights, rng) {
  let total = 0;
  for (let i = 0; i < items.length; i += 1) total += Math.max(0, weights[i]);
  if (total <= 0) return items[Math.floor(rng() * items.length)];
  let r = rng() * total;
  for (let i = 0; i < items.length; i += 1) {
    r -= Math.max(0, weights[i]);
    if (r <= 0) return items[i];
  }
  return items[items.length - 1];
}

/** 从全卡库筛选当前轮换与模拟引擎双合法的候选卡池（支持全部 7 职业）。 */
export function buildCandidatePool(cardsLib, targetCls) {
  const out = [];
  const seenNames = new Set();

  for (const c of cardsLib.cards) {
    if (!c || c.isToken) continue;
    if (c.cls !== targetCls && c.cls !== '中立') continue;
    if (c.rotation !== true) continue;
    const cid = String(c.id);
    if (CARD_BLACKLIST.has(cid)) continue;
    if (seenNames.has(c.name)) continue;

    const text = String(c.text ?? '');
    if (text.includes('信仰')) continue;

    const eff = c.effects && typeof c.effects === 'object' ? c.effects : null;
    const effKeys = eff ? Object.keys(eff).filter((k) => k !== 'quest') : [];
    const kws = Array.isArray(c.keywords) ? c.keywords : [];
    if (c.type !== 'minion' && effKeys.length === 0) continue;
    if (c.type === 'minion' && effKeys.length === 0 && kws.length === 0) continue;

    let priority = 0.6;
    const hasSynergy =
      text.includes('土之印') ||
      text.includes('土之秘术') ||
      text.includes('证据') ||
      text.includes('物证') ||
      text.includes('魔力增幅') ||
      text.includes('连击') ||
      text.includes('唤灵') ||
      text.includes('创造物') ||
      text.includes('觉醒');
    const hasUtility =
      Boolean(eff?.onPlay?.draw || eff?.onPlay?.damage || eff?.onPlay?.destroy || eff?.onPlay?.heal || eff?.onPlay?.summon) ||
      Boolean(eff?.onEvolve || eff?.onSuperEvolve || eff?.onTurnEnd || eff?.accelerate) ||
      kws.some((k) => ['守护', '疾驰', '突进', '吸血', '必杀', '毁灭'].includes(k));

    if (c.cls === targetCls && hasSynergy) priority = 6.5;
    else if (c.cls === targetCls && hasUtility) priority = 3.2;
    else if (c.cls === '中立' && hasUtility) priority = 1.8;

    seenNames.add(c.name);
    out.push({
      id: cid,
      name: c.name,
      cls: c.cls,
      cost: Number(c.cost ?? 0),
      type: c.type,
      deckLimit: Math.max(1, Math.min(3, Number(c.deckLimit ?? 3))),
      priority,
    });
  }
  return out;
}

export function deckHash(countsMap) {
  return [...countsMap.entries()]
    .filter(([, n]) => n > 0)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([id, n]) => `${id}:${n}`)
    .join(';');
}

export function countsFromDeck(deck, cardsLib = null) {
  const map = new Map();
  for (const e of deck.cards ?? deck.decklist ?? []) {
    const cnt = Math.trunc(Number(e.count ?? 0));
    if (cnt <= 0) continue;
    let cid = e.id != null ? String(e.id) : (e.cardId != null ? String(e.cardId) : '');
    if ((!cid || (cardsLib && !cardsLib.byId(cid))) && cardsLib && e.name) {
      const hits = cardsLib.byName(e.name) ?? [];
      const hit = (e.cost == null ? null : hits.find((c) => c.cost === e.cost)) ?? hits[0] ?? null;
      if (hit) cid = String(hit.id);
    }
    if (!cid) continue;
    map.set(cid, (map.get(cid) ?? 0) + cnt);
  }
  return map;
}

/** 自动为任意职业卡组推断核心锁与单卡上限（识别宇宙 1 张限编构筑）。 */
export function inferCoreLock(deck, cardsLib, { targetLocked = 24 } = {}) {
  const counts = countsFromDeck(deck, cardsLib);
  const isLala = counts.has('10734110') && counts.has('10031210') && counts.has('11034110');
  if (isLala) {
    return { coreLock: { ...PRESETS.lala4.coreLock }, maxCopy: 3, isHighlander: false };
  }

  const maxCount = Math.max(0, ...counts.values());
  const isHighlander = counts.size >= 34 || (counts.size >= 30 && maxCount === 1);
  const maxCopy = isHighlander ? 1 : 3;

  const sigSet = new Set([
    ...(Array.isArray(deck?.signature) ? deck.signature.map(String) : []),
    ...(Array.isArray(deck?.phiKeyCards) ? deck.phiKeyCards.map(String) : []),
  ]);

  const scored = [];
  for (const [cid, count] of counts) {
    const c = cardsLib.byId(cid);
    const name = c?.name ?? '';
    const cost = Number(c?.cost ?? 0);
    const isSig = sigSet.has(cid) || sigSet.has(name);
    const eff = c?.effects && typeof c.effects === 'object' ? c.effects : {};
    const hasCoreEffect = Boolean(eff.onSuperEvolve || eff.onEvolve || eff.crest || eff.emblemGain || eff.countdown);
    const score =
      (isHighlander && count > 1 ? 200 : 0) +
      (isSig ? 100 : 0) +
      (count >= 3 ? 25 : count === 2 ? 10 : 0) +
      (hasCoreEffect ? 12 : 0) +
      Math.min(8, cost);
    scored.push({ cid, count, score });
  }
  scored.sort((a, b) => b.score - a.score || a.cid.localeCompare(b.cid));

  const coreLock = {};
  let locked = 0;
  const capTotal = Math.min(32, targetLocked);
  for (const item of scored) {
    if (locked >= capTotal) break;
    const take = Math.min(item.count, capTotal - locked);
    if (take > 0) {
      coreLock[item.cid] = take;
      locked += take;
    }
  }
  return { coreLock, maxCopy, isHighlander };
}

export function materializeDeck(templateDeck, countsMap, cardsLib, label = '') {
  const entries = [];
  const costCurve = {};
  let totalCards = 0;
  let costSum = 0;

  for (const [cid, count] of countsMap) {
    if (count <= 0) continue;
    const c = cardsLib.byId(cid);
    if (!c) throw new Error(`materializeDeck: 未知 cardId ${cid}`);
    const cost = Number(c.cost ?? 0);
    totalCards += count;
    costSum += cost * count;
    costCurve[String(cost)] = (costCurve[String(cost)] ?? 0) + count;
    entries.push({
      id: cid,
      name: c.name,
      cls: c.cls,
      cost,
      type: c.type,
      count,
    });
  }

  entries.sort((a, b) => a.cost - b.cost || a.id.localeCompare(b.id));
  if (totalCards !== 40) {
    throw new Error(`非法构筑张数: ${totalCards} !== 40`);
  }

  return {
    ...templateDeck,
    id: label ? `${templateDeck.id}-${label}` : templateDeck.id,
    name: label ? `${templateDeck.name}-${label}` : templateDeck.name,
    totalCards,
    costCurve,
    avgCost: Number((costSum / 40).toFixed(2)),
    decklist: entries.map(({ id, name, count }) => ({ id, name, count })),
    cards: entries,
  };
}

export function isValidBuild(countsMap, coreLock, poolById, maxCopy = 3) {
  let sum = 0;
  for (const [cid, n] of countsMap) {
    if (!Number.isInteger(n) || n < 0) return false;
    const minNeed = Number(coreLock[cid] ?? 0);
    if (n < minNeed) return false;
    const cap = Math.max(minNeed, Math.min(maxCopy, poolById.get(cid)?.deckLimit ?? 3));
    if (n > cap) return false;
    sum += n;
  }
  for (const [cid, minNeed] of Object.entries(coreLock)) {
    if ((countsMap.get(cid) ?? 0) < minNeed) return false;
  }
  return sum === 40;
}

function mutateBuild(parentCounts, parentAttr, coreLock, maxCopy, candidatePool, poolById, cardsLib, rng) {
  const next = new Map(parentCounts);
  const attrById = new Map((parentAttr ?? []).map((a) => [String(a.id), a]));

  const trimmable = [];
  for (const [cid, n] of next) {
    const minNeed = Number(coreLock[cid] ?? 0);
    if (n > minNeed) {
      const attr = attrById.get(cid);
      const dd = attr ? Number(attr.drawnDelta ?? 0) : 0;
      const playPenalty = attr && attr.playRate < 0.35 ? 0.08 : 0;
      const w = 1 / (0.12 + Math.max(0, dd + 0.12 - playPenalty));
      trimmable.push({ cid, avail: n - minNeed, cost: poolById.get(cid)?.cost ?? cardsLib.byId(cid)?.cost ?? 2, w });
    }
  }
  if (trimmable.length === 0) return null;

  const rollStep = rng();
  const slotsToChange = rollStep < 0.45 ? 1 : rollStep < 0.85 ? 2 : 3;
  const freedCosts = [];

  for (let s = 0; s < slotsToChange && trimmable.length > 0; s += 1) {
    const live = trimmable.filter((t) => t.avail > 0);
    if (live.length === 0) break;
    const pick = pickWeighted(live, live.map((t) => t.w), rng);
    const cur = next.get(pick.cid) ?? 0;
    const take = (maxCopy > 1 && slotsToChange - s >= 2 && pick.avail >= 2 && rng() < 0.4) ? 2 : 1;
    next.set(pick.cid, cur - take);
    if (cur - take <= 0) next.delete(pick.cid);
    pick.avail -= take;
    for (let k = 0; k < take; k += 1) freedCosts.push(pick.cost);
  }

  let needAdd = 40 - [...next.values()].reduce((a, b) => a + b, 0);
  if (needAdd <= 0) return null;

  let lowCurve = 0;
  for (const [cid, n] of next) {
    const c = poolById.get(cid)?.cost ?? cardsLib.byId(cid)?.cost ?? 2;
    if (c <= 2) lowCurve += n;
  }

  let guard = 0;
  while (needAdd > 0 && guard < 60) {
    guard += 1;
    const addBatch = (maxCopy > 1 && needAdd >= 2 && rng() < 0.38) ? 2 : 1;
    const modeRoll = rng();

    if (maxCopy > 1 && modeRoll < 0.30) {
      const expandable = [];
      for (const [cid, n] of next) {
        const cap = Math.min(maxCopy, poolById.get(cid)?.deckLimit ?? 3);
        if (n + addBatch <= cap) {
          const dd = attrById.get(cid)?.drawnDelta ?? 0;
          expandable.push({ cid, w: 0.25 + Math.max(0, dd + 0.1) });
        }
      }
      if (expandable.length > 0) {
        const chosen = pickWeighted(expandable, expandable.map((e) => e.w), rng);
        next.set(chosen.cid, (next.get(chosen.cid) ?? 0) + addBatch);
        needAdd -= addBatch;
        continue;
      }
    }

    const targetCost = lowCurve < 14
      ? (rng() < 0.7 ? 2 : 1)
      : (freedCosts.length > 0 ? freedCosts[guard % freedCosts.length] : 3);
    const cands = candidatePool.filter((c) => {
      const cur = next.get(c.id) ?? 0;
      const cap = Math.max(Number(coreLock[c.id] ?? 0), Math.min(maxCopy, c.deckLimit));
      return cur + addBatch <= cap;
    });
    if (cands.length === 0) break;

    const cWeights = cands.map((c) => {
      const costDist = Math.abs(c.cost - targetCost);
      const curveBonus = costDist === 0 ? 2.2 : costDist === 1 ? 1.4 : costDist === 2 ? 0.8 : 0.35;
      const exploreFloor = modeRoll > 0.85 ? 1.0 : 0.0;
      return (c.priority + exploreFloor) * curveBonus;
    });

    const picked = pickWeighted(cands, cWeights, rng);
    next.set(picked.id, (next.get(picked.id) ?? 0) + addBatch);
    if (picked.cost <= 2) lowCurve += addBatch;
    needAdd -= addBatch;
  }

  return isValidBuild(next, coreLock, poolById, maxCopy) ? next : null;
}

function speedBucket(avgCost) {
  if (avgCost < 3.5) return 'fast';
  if (avgCost <= 4.1) return 'balanced';
  return 'heavy';
}

export function summarizeDiff(newCounts, baseCounts, cardsLib) {
  const added = [];
  const removed = [];
  const allIds = new Set([...newCounts.keys(), ...baseCounts.keys()]);
  for (const cid of allIds) {
    const a = newCounts.get(cid) ?? 0;
    const b = baseCounts.get(cid) ?? 0;
    const name = cardsLib.byId(cid)?.name ?? cid;
    if (a > b) added.push(`${name}+${a - b}`);
    else if (a < b) removed.push(`${name}-${b - a}`);
  }
  return { added, removed };
}

/**
 * 可复用的单卡组分层优化核心（供 auto-build CLI 与 league-evolve 共同调用）。
 */
export async function optimizeSingleDeck({
  baseDeck,
  coreLock,
  maxCopy = 3,
  candidatePool,
  evalPoolR1,
  evalPoolFinal,
  meArm = 'te',
  r1Arm = 'r12mix',
  teNodeCap = 8000,
  r1Games = 60,
  r2Games = 160,
  r3Games = 320,
  pop = 12,
  gens = 1,
  startGen = 1,
  seed = 20260401,
  minT = 0.5,
  cardsLib,
  mulliganMode = 'off',
  seenHashes = null,
  mapElites = null,
  initChamp = null,
  onGenDone = null,
}) {
  const poolById = new Map(candidatePool.map((c) => [c.id, c]));
  const rng = mulberry32(seed + 777);
  const seen = seenHashes ?? new Set();
  const elites = mapElites ?? { fast: null, balanced: null, heavy: null };
  const gensLog = [];

  const baseCounts = countsFromDeck(baseDeck, cardsLib);
  let champ = initChamp ?? {
    counts: baseCounts,
    deck: baseDeck,
    hash: deckHash(baseCounts),
    res: null,
  };
  seen.add(champ.hash);

  const baseSchedR3 = buildMatchupSchedule(evalPoolFinal.pool, r3Games, seed + 90001).schedule;
  const baseResR3 = champ.res ?? await evalPoolFinal.evaluate(baseDeck, {
    meArm,
    teNodeCap,
    mulliganMode,
    schedule: baseSchedR3,
    deckKey: `${baseDeck.id}-base-r3`,
  });
  if (!champ.res) champ.res = baseResR3;

  const baseBucket = speedBucket(baseDeck.avgCost ?? 3.7);
  if (!elites[baseBucket]) {
    elites[baseBucket] = { deck: baseDeck, res: { ...baseResR3, gamesList: undefined } };
  }

  let anyPromoted = false;
  for (let gen = startGen; gen <= gens; gen += 1) {
    const genSeed = seed + gen * 100003;
    const r1Sched = buildMatchupSchedule(evalPoolR1.pool, r1Games, genSeed + 100).schedule;
    const r2Sched = buildMatchupSchedule(evalPoolFinal.pool, r2Games, genSeed + 200).schedule;
    const r3Sched = buildMatchupSchedule(evalPoolFinal.pool, r3Games, genSeed + 300).schedule;

    const elitesAvail = Object.values(elites).filter(Boolean);
    const candidates = [];
    let attempts = 0;
    while (candidates.length < pop && attempts < pop * 16) {
      attempts += 1;
      const useElite = elitesAvail.length > 0 && rng() < 0.25;
      const parentObj = useElite ? elitesAvail[Math.floor(rng() * elitesAvail.length)] : champ;
      const parentCounts = parentObj.counts ?? countsFromDeck(parentObj.deck, cardsLib);
      const parentAttr = parentObj.res?.cardAttribution ?? champ.res?.cardAttribution;
      const mutated = mutateBuild(
        parentCounts,
        parentAttr,
        coreLock,
        maxCopy,
        candidatePool,
        poolById,
        cardsLib,
        rng,
      );
      if (!mutated) continue;
      const h = deckHash(mutated);
      if (seen.has(h)) continue;
      seen.add(h);
      const deck = materializeDeck(baseDeck, mutated, cardsLib, `g${gen}c${candidates.length + 1}`);
      candidates.push({ counts: mutated, hash: h, deck });
    }

    if (candidates.length === 0) break;

    // R1 海选（默认双边 r12mix 快筛）
    const champR1 = await evalPoolR1.evaluate(champ.deck, {
      meArm: r1Arm,
      teNodeCap,
      mulliganMode,
      schedule: r1Sched,
      deckKey: `${champ.hash}-r1-${gen}`,
    });
    const r1Results = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const c = candidates[i];
      const res = await evalPoolR1.evaluate(c.deck, {
        meArm: r1Arm,
        teNodeCap,
        mulliganMode,
        schedule: r1Sched,
        deckKey: `${c.hash}-r1`,
      });
      const cmp = compareEvaluations(res, champR1, evalPoolR1.pool);
      r1Results.push({ ...c, r1: res, cmpR1: cmp });
    }
    r1Results.sort((a, b) => b.r1.compositeScore - a.r1.compositeScore);

    // R2 复赛（切换至满血 evalPoolFinal + meArm）
    const r2Count = Math.min(4, r1Results.length);
    const r2Survivors = r1Results.slice(0, r2Count);
    const champR2 = await evalPoolFinal.evaluate(champ.deck, {
      meArm,
      teNodeCap,
      mulliganMode,
      schedule: r2Sched,
      deckKey: `${champ.hash}-r2-${gen}`,
    });
    for (let i = 0; i < r2Survivors.length; i += 1) {
      const c = r2Survivors[i];
      const res = await evalPoolFinal.evaluate(c.deck, {
        meArm,
        teNodeCap,
        mulliganMode,
        schedule: r2Sched,
        deckKey: `${c.hash}-r2`,
      });
      c.r2 = res;
      c.cmpR2 = compareEvaluations(res, champR2, evalPoolFinal.pool);
      const b = speedBucket(c.deck.avgCost);
      if (!elites[b] || res.compositeScore > elites[b].res.compositeScore) {
        elites[b] = { deck: c.deck, res: { ...res, gamesList: undefined } };
      }
    }
    r2Survivors.sort((a, b) => b.r2.compositeScore - a.r2.compositeScore);

    // R3 决赛（同种子双边满血对决）
    const r3Count = Math.min(2, r2Survivors.length);
    const r3Finalists = r2Survivors.slice(0, r3Count);
    const champR3 = await evalPoolFinal.evaluate(champ.deck, {
      meArm,
      teNodeCap,
      mulliganMode,
      schedule: r3Sched,
      deckKey: `${champ.hash}-r3-${gen}`,
    });
    champ.res = champR3;

    let bestCand = null;
    let bestCmp = null;
    for (let i = 0; i < r3Finalists.length; i += 1) {
      const c = r3Finalists[i];
      const res = await evalPoolFinal.evaluate(c.deck, {
        meArm,
        teNodeCap,
        mulliganMode,
        schedule: r3Sched,
        deckKey: `${c.hash}-r3`,
      });
      c.r3 = res;
      c.cmpR3 = compareEvaluations(res, champR3, evalPoolFinal.pool);
      if (!bestCand || res.compositeScore > bestCand.r3.compositeScore) {
        bestCand = c;
        bestCmp = c.cmpR3;
      }
    }

    let promoted = false;
    let note = '';
    if (bestCand && bestCand.r3.compositeScore > champR3.compositeScore && bestCmp.pairedDiff > 0.005 && bestCmp.tStat >= minT) {
      const dDiff = summarizeDiff(bestCand.counts, champ.counts, cardsLib);
      champ = {
        counts: bestCand.counts,
        deck: bestCand.deck,
        hash: bestCand.hash,
        res: bestCand.r3,
      };
      promoted = true;
      anyPromoted = true;
      note = `diff=${(bestCmp.pairedDiff * 100).toFixed(2)}pp t=${bestCmp.tStat.toFixed(2)} +${dDiff.added.join('/')} -${dDiff.removed.join('/')}`;
    } else if (bestCand) {
      note = `最佳挑战 diff=${(bestCmp.pairedDiff * 100).toFixed(2)}pp t=${bestCmp.tStat.toFixed(2)} 未过门禁`;
    }

    const gEntry = {
      gen,
      sampled: candidates.length,
      r2Count,
      champScore: champ.res.compositeScore,
      champWr: champ.res.weightedWinrate,
      promoted,
      note,
    };
    gensLog.push(gEntry);
    if (typeof onGenDone === 'function') {
      await onGenDone({ gen, gEntry, champ, baseResR3, gensLog, mapElites: elites, seenHashes: seen });
    }
  }

  return { promoted: anyPromoted, champ, baseResR3, gensLog };
}

function renderReport({ champ, baseDeck, baseRes, gensLog, mapElites, cardsLib, meta }) {
  const pct = (x) => `${(x * 100).toFixed(2)}%`;
  const diff = summarizeDiff(champ.counts, countsFromDeck(baseDeck, cardsLib), cardsLib);
  const lines = [
    `# 自动 Build 优化战报 (${meta.preset})`,
    '',
    `- 对战配置: \`R1=${meta.r1Arm}\` → \`R2/R3=${meta.meArm}\` vs \`opp=${meta.oppArm}\` (\`profile=${meta.profile}\`, \`mulligan=${meta.mulliganMode}\`)`,
    `- 搜索规模: ${meta.gens} 代 × 每代 ${meta.pop} 候选 | Successive Halving (${meta.r1} → ${meta.r2} → ${meta.r3} 局)`,
    `- 初始基准 (${baseDeck.name}): 综合分 ${(baseRes.compositeScore * 100).toFixed(2)} | 加权胜率 ${pct(baseRes.weightedWinrate)} | 最差3均 ${pct(baseRes.worst3Winrate)} | T1-2卡手 ${pct(baseRes.brickT12Rate)}`,
    `- 最终冠军 (${champ.deck.name}): 综合分 ${(champ.res.compositeScore * 100).toFixed(2)} | 加权胜率 ${pct(champ.res.weightedWinrate)} (±${(champ.res.weightedSe * 100).toFixed(2)}pp) | 最差3均 ${pct(champ.res.worst3Winrate)} | T1-2卡手 ${pct(champ.res.brickT12Rate)}`,
    `- 相对初始构筑配对改动: **+${diff.added.join(', ') || '无'}** / **${diff.removed.join(', ') || '无'}**`,
    '',
    '## 历代进化轨迹',
    ...gensLog.map(
      (g) => `- Gen ${g.gen}: 采样 ${g.sampled} 构筑 | R2 晋级 ${g.r2Count} | 冠军综合分 ${(g.champScore * 100).toFixed(2)} (加权 ${pct(g.champWr)}) | 换代=${g.promoted ? '是' : '否'}${g.note ? ` (${g.note})` : ''}`,
    ),
    '',
    '## MAP-Elites 节奏生态位档案',
    ...Object.entries(mapElites).map(([bucket, item]) =>
      item
        ? `- \`${bucket}\` (avgCost=${item.deck.avgCost}): 综合分 ${(item.res.compositeScore * 100).toFixed(2)}, 加权 ${pct(item.res.weightedWinrate)}`
        : `- \`${bucket}\`: 暂无样本`,
    ),
    '',
    '## 冠军构筑卡表 (40张)',
    ...champ.deck.cards.map((c) => `- ${c.cost}费 [${c.id}] ${c.name} × ${c.count}`),
  ];
  return lines.join('\n');
}

export async function runAutoBuild(opts = {}) {
  const presetName = String(opts.preset ?? 'lala4');
  const preset = PRESETS[presetName] ?? PRESETS.lala4;
  const deckPath = String(opts.deckPath ?? preset.deckPath);
  const gens = Math.max(1, Math.trunc(Number(opts.gens ?? 8)));
  const pop = Math.max(2, Math.trunc(Number(opts.pop ?? 16)));
  const r1Games = Math.max(8, Math.trunc(Number(opts.r1 ?? 80)));
  const r2Games = Math.max(16, Math.trunc(Number(opts.r2 ?? 240)));
  const r3Games = Math.max(24, Math.trunc(Number(opts.r3 ?? 480)));
  const meArm = String(opts.meArm ?? 'te');
  const oppArm = String(opts.oppArm ?? 'te');
  const r1Arm = String(opts.r1Arm ?? ((meArm === 'te' || oppArm === 'te') ? 'r12mix' : meArm));
  const profile = String(opts.profile ?? 'strong');
  const teNodeCap = Number(opts.teNodeCap ?? 8000);
  const oppTeNodeCap = Number(opts.oppTeNodeCap ?? teNodeCap);
  const mulliganMode = String(opts.mulliganMode ?? 'off');
  const workers = Number(opts.workers ?? Math.min(16, Math.max(1, cpus().length - 2)));
  const seed = Math.trunc(Number(opts.seed ?? 20260401));
  const minT = Number(opts.minT ?? 0.5);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = String(opts.outDir ?? join('logs', 'autobuild', `${presetName}-${stamp}`));
  const resumeDir = String(opts.resume ?? '');

  mkdirSync(outDir, { recursive: true });
  const cardsLib = loadCards();
  const baseDeck = loadDeckFile(deckPath);
  const cls = normalizeClassName(baseDeck) || preset.cls || '巫师';
  const candidatePool = buildCandidatePool(cardsLib, cls);
  const { coreLock, maxCopy } = opts.deckPath ? inferCoreLock(baseDeck, cardsLib) : { coreLock: preset.coreLock, maxCopy: 3 };

  const evalPoolFinal = createEvalPool({
    workers,
    profile,
    includeLalaMirror: true,
    oppArm,
    oppTeNodeCap,
  });
  const evalPoolR1 = r1Arm === oppArm
    ? evalPoolFinal
    : createEvalPool({
        workers,
        profile,
        includeLalaMirror: true,
        oppArm: r1Arm,
        oppTeNodeCap: 3000,
      });

  try {
    let startGen = 1;
    const seenHashes = new Set();
    const mapElites = { fast: null, balanced: null, heavy: null };
    let initChamp = null;
    const prevLog = [];

    if (resumeDir && existsSync(join(resumeDir, 'checkpoint.json'))) {
      const ck = JSON.parse(readFileSync(join(resumeDir, 'checkpoint.json'), 'utf8'));
      startGen = Number(ck.nextGen ?? 1);
      for (const h of ck.seenHashes ?? []) seenHashes.add(h);
      for (const g of ck.gensLog ?? []) prevLog.push(g);
      if (ck.champion) {
        initChamp = {
          counts: new Map(Object.entries(ck.champion.counts)),
          deck: ck.champion.deck,
          hash: ck.champion.hash,
          res: ck.champion.res,
        };
      }
      if (ck.mapElites) {
        for (const k of ['fast', 'balanced', 'heavy']) mapElites[k] = ck.mapElites[k] ?? null;
      }
    }

    const res = await optimizeSingleDeck({
      baseDeck,
      coreLock,
      maxCopy,
      candidatePool,
      evalPoolR1,
      evalPoolFinal,
      meArm,
      r1Arm,
      teNodeCap,
      r1Games,
      r2Games,
      r3Games,
      pop,
      gens,
      startGen,
      seed,
      minT,
      cardsLib,
      mulliganMode,
      seenHashes,
      mapElites,
      initChamp,
      onGenDone: ({ gen, gEntry, champ, baseResR3, gensLog }) => {
        console.log(
          `[Gen ${gen}/${gens}] 候选=${gEntry.sampled} | 冠军综合分=${(gEntry.champScore * 100).toFixed(2)} ` +
          `加权胜率=${(gEntry.champWr * 100).toFixed(2)}% | 换代=${gEntry.promoted ? 'YES' : 'NO'} (${gEntry.note})`,
        );
        const allLog = [...prevLog, ...gensLog];
        const championOut = {
          ...champ.deck,
          autobuildMeta: {
            preset: presetName,
            gen,
            compositeScore: champ.res.compositeScore,
            weightedWinrate: champ.res.weightedWinrate,
            worst3Winrate: champ.res.worst3Winrate,
            brickT12Rate: champ.res.brickT12Rate,
          },
        };
        writeFileSync(join(outDir, 'champion.json'), JSON.stringify(championOut, null, 2), 'utf8');
        writeFileSync(
          join(outDir, 'checkpoint.json'),
          JSON.stringify({
            nextGen: gen + 1,
            seenHashes: [...seenHashes],
            gensLog: allLog,
            champion: {
              counts: Object.fromEntries(champ.counts),
              deck: champ.deck,
              hash: champ.hash,
              res: { ...champ.res, gamesList: undefined },
            },
            mapElites,
          }, null, 2),
          'utf8',
        );
        const reportMd = renderReport({
          champ,
          baseDeck,
          baseRes: baseResR3,
          gensLog: allLog,
          mapElites,
          cardsLib,
          meta: { preset: presetName, gens, pop, r1: r1Games, r2: r2Games, r3: r3Games, meArm, r1Arm, oppArm, profile, mulliganMode },
        });
        writeFileSync(join(outDir, 'report.md'), reportMd, 'utf8');
      },
    });
    return { outDir, ...res };
  } finally {
    await evalPoolFinal.close();
    if (evalPoolR1 !== evalPoolFinal) await evalPoolR1.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const res = await runAutoBuild({
    preset: arg('--preset', 'lala4'),
    deckPath: arg('--deck', undefined),
    gens: arg('--gens', 8),
    pop: arg('--pop', 16),
    r1: arg('--r1', 80),
    r2: arg('--r2', 240),
    r3: arg('--r3', 480),
    meArm: arg('--me', 'te'),
    oppArm: arg('--opp', 'te'),
    r1Arm: arg('--r1-arm', undefined),
    profile: arg('--profile', 'strong'),
    teNodeCap: arg('--te-node-cap', 8000),
    oppTeNodeCap: arg('--opp-te-node-cap', undefined),
    mulliganMode: arg('--mulligan', 'off'),
    workers: arg('--workers', Math.min(16, Math.max(1, cpus().length - 2))),
    seed: arg('--seed', 20260401),
    minT: arg('--min-t', 0.5),
    outDir: arg('--out-dir', undefined),
    resume: arg('--resume', undefined),
  });
  console.log(`\n自动 Build 完成，产物目录: ${res.outDir}`);
}
