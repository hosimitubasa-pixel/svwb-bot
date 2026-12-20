// Phase 2 总门禁对拍脚本：
//   500 个真实多职业对局局面 + 专项边缘局面 × 全部合法动作（~3,000+ 次转移）：
//   1. enumerateActions actionKey 集合 100% 一致；
//   2. applyActionLocally 后继状态全字段 100% 一致（0 差异）；
//   3. 后继状态的 2-ply enumerateActions actionKey 集合 100% 一致。

import { performance } from 'node:perf_hooks';
import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';
import { enumerateActions, applyActionLocally } from '../src/core/legality.js';
import { actionKey } from '../src/core/types.js';
import { loadLeagueRoster } from './train/meta-pool.mjs';
import { createDecider } from './train/decider-factory.mjs';
import {
  initEngine,
  enumerateActionsBatch,
  applyActionBatch,
} from '../native/cardbot-core/index.mjs';

function buildEdgeStates() {
  const mkHand = (id, overrides = {}) => ({
    cardId: String(id),
    name: overrides.name ?? String(id),
    cost: overrides.cost ?? 2,
    originalCost: overrides.originalCost ?? overrides.cost ?? 2,
    type: overrides.type ?? 'follower',
    attack: overrides.attack ?? 2,
    health: overrides.health ?? 2,
    cls: overrides.cls ?? '精灵',
    tribe: overrides.tribe,
    keywords: overrides.keywords ?? [],
    counters: overrides.counters ?? {},
    ...overrides,
  });

  return [
    {
      name: 'edge-fusion-and-modes-and-return-hand',
      state: {
        turn: 7,
        activePlayer: 'me',
        mySeat: 'second',
        me: {
          health: 16,
          maxHealth: 20,
          resource: 8,
          maxResource: 8,
          epRemaining: 1,
          sepRemaining: 1,
          evolvedThisTurn: false,
          superEvolveUnlocked: true,
          extraPp: { available: true, pending: false, usedThisTurn: false, uses: 1 },
          counters: { combo: 2, evolved: 3, collab: 10 },
          enterLog: { 齿轮: ['创造物'], 钻头: ['创造物'], 核心: ['创造物'] },
          deckCount: 22,
          hand: [
            mkHand('11074110', { name: '人灭三恶·兰佩吉', cost: 7, cls: '复仇者', tribe: [] }),
            mkHand('11073310', { name: '最凶恶的收容', type: 'amulet', cost: 2, cls: '复仇者', tribe: ['创造物'] }),
            mkHand('10711120', { name: '精灵陷阱师', cost: 1, cls: '精灵', tribe: [] }),
            mkHand('10954120', { name: '伽罗塔德', cost: 5, cls: '梦魇', tribe: [] }),
            mkHand('10771310', { name: '跑酷', type: 'spell', cost: 2, cls: '复仇者', tribe: [] }),
          ],
          board: [
            { uid: 'b0', cardId: '10513310', name: '虫风花', cost: 3, originalCost: 3, attack: 3, health: 3, maxHealth: 3, canAttack: true, summonedThisTurn: false, grants: [], evolved: false },
            { uid: 'b1', cardId: '10131110', name: '随从B', cost: 2, originalCost: 2, attack: 2, health: 2, maxHealth: 2, canAttack: true, summonedThisTurn: true, grants: ['rush', 'ignoreGuard'], evolved: false },
          ],
          amulets: [
            { uid: 'a0', cardId: '90001210', name: '神域的物证', cost: 1, originalCost: 1, health: 1, maxHealth: 1, tribe: ['证据'], hasActivatedThisTurn: false },
            { uid: 'a1', cardId: '11003210', name: '理想国·涅格尔赫亚', cost: 3, originalCost: 3, health: 1, maxHealth: 1, tribe: ['证据'], hasActivatedThisTurn: false },
          ],
          emblems: [
            { name: '压制强化', countdown: 1, effects: { lastWords: { damage: [{ to: 'enemyLeader', amount: 2 }] } } },
          ],
        },
        opponent: {
          health: 15,
          maxHealth: 20,
          deckCount: 20,
          board: [
            { uid: 'ob0', cardId: 'e1', name: '守护潜行', attack: 2, health: 2, maxHealth: 2, grants: ['guard', 'stealth'] },
            { uid: 'ob1', cardId: 'e2', name: '威慑', attack: 3, health: 4, maxHealth: 4, grants: ['ward', 'barrier'] },
            { uid: 'ob2', cardId: 'e3', name: '灵气', attack: 4, health: 4, maxHealth: 4, grants: ['aura'] },
          ],
          amulets: [],
          emblems: [],
        },
      },
    },
    {
      name: 'edge-board-full-and-attack-policies',
      state: {
        turn: 6,
        activePlayer: 'me',
        mySeat: 'first',
        me: {
          health: 12,
          maxHealth: 20,
          resource: 10,
          maxResource: 10,
          epRemaining: 2,
          sepRemaining: 0,
          evolvedThisTurn: true,
          deckCount: 15,
          hand: [
            mkHand('10131320', { name: '暴风破', type: 'spell', cost: 2, cls: '巫师', tribe: [] }),
            mkHand('10623310', { name: '惨烈的天剑', type: 'spell', cost: 2, cls: '皇家', tribe: [] }),
            mkHand('10131110', { name: '随从占位', type: 'follower', cost: 2, cls: '巫师', tribe: [] }),
            mkHand('90001210', { name: '神域的物证', type: 'amulet', cost: 1, cls: '中立', tribe: ['证据'] }),
          ],
          board: [
            { uid: 'b0', cardId: '1', name: '禁攻全', attack: 3, health: 3, maxHealth: 3, canAttack: true, summonedThisTurn: false, grants: ['cannotAttack'] },
            { uid: 'b1', cardId: '2', name: '只打脸', attack: 3, health: 3, maxHealth: 3, canAttack: true, summonedThisTurn: false, grants: ['cannotHitFollower'] },
            { uid: 'b2', cardId: '3', name: '只打怪', attack: 3, health: 3, maxHealth: 3, canAttack: true, summonedThisTurn: false, grants: ['cannotHitLeader'] },
            { uid: 'b3', cardId: '4', name: '突进刚召', attack: 2, health: 2, maxHealth: 2, canAttack: true, summonedThisTurn: true, grants: ['rush'], tempBuffs: [{ attack: 1, health: 1 }] },
          ],
          amulets: [
            { uid: 'a0', cardId: '90031210', name: '大地之魔片', cost: 1, originalCost: 1, stack: 2, hasActivatedThisTurn: true, keywords: ['土之印'] },
            { uid: 'a1', cardId: '10503210', name: '大游戏世界', cost: 1, originalCost: 1, health: 1, maxHealth: 1, countdown: 1 },
          ],
        },
        opponent: {
          health: 18,
          maxHealth: 20,
          deckCount: 15,
          board: [
            { uid: 'ob0', cardId: 'e1', name: '守护者', attack: 2, health: 4, maxHealth: 4, grants: ['guard'] },
            { uid: 'ob1', cardId: 'e2', name: '普通怪', attack: 2, health: 2, maxHealth: 2, grants: [] },
          ],
        },
      },
    },
    {
      name: 'edge-accelerate-crystallize-enhance',
      state: {
        turn: 8,
        activePlayer: 'me',
        mySeat: 'second',
        me: {
          health: 18,
          maxHealth: 20,
          resource: 6,
          maxResource: 8,
          epRemaining: 1,
          sepRemaining: 1,
          evolvedThisTurn: false,
          deckCount: 18,
          hand: [
            mkHand('10832110', { name: '萨米', cost: 5, originalCost: 5, counters: { spellboost: 2 }, tribe: [] }),
            mkHand('10534120', { name: '阿罗', cost: 10, originalCost: 10, counters: { spellboost: 5 }, tribe: [] }),
            mkHand('10923310', { name: '黄金时代', type: 'spell', cost: 3, originalCost: 3, tribe: [] }),
            mkHand('10633310', { name: '魔恋的天晶', type: 'spell', cost: 2, originalCost: 2, tribe: [] }),
          ],
          board: [
            { uid: 'b0', cardId: '10131110', name: '进化位', cost: 5, originalCost: 5, attack: 3, health: 3, maxHealth: 3, canAttack: false, summonedThisTurn: true, grants: [] },
          ],
          amulets: [],
        },
        opponent: {
          health: 20,
          maxHealth: 20,
          deckCount: 18,
          board: [
            { uid: 'ob0', cardId: 'e1', name: '敌怪', attack: 4, health: 4, maxHealth: 4, grants: ['bane'] },
          ],
        },
      },
    },
  ];
}

async function collectRealStates(ruleset, cards, targetCount = 500) {
  const roster = loadLeagueRoster({ mode: 'top10' });
  const deciders = roster.map((r) => ({
    ...r,
    heur: createDecider('heurTuned', { deck: r.deck, ruleset, cards }),
    r12: createDecider('r12mix', { deck: r.deck, ruleset, cards }),
  }));

  const samples = [];
  const classCounts = new Map();
  let gameIdx = 0;

  while (samples.length < targetCount && gameIdx < 160) {
    const a = deciders[gameIdx % deciders.length];
    const b = deciders[(gameIdx * 3 + 1 + Math.floor(gameIdx / deciders.length)) % deciders.length];
    const seat = gameIdx % 2 === 0 ? 'first' : 'second';
    const seed = 20261208 + gameIdx * 137;
    const useR12 = gameIdx % 3 === 0;

    const ad = createMockAdapter({
      ruleset,
      cards,
      decks: [a.deck, b.deck],
      seed,
      mySeat: seat,
      maxTurns: 30,
      opponentDecider: b.heur,
    });

    let steps = 0;
    while (!ad.isOver() && steps < 300 && samples.length < targetCount) {
      const st = await ad.readState();
      if (steps % 2 === 0 || (st.turn ?? 0) >= 4) {
        const snap = JSON.parse(JSON.stringify(st));
        const cls = a.deck.class || 'unknown';
        classCounts.set(cls, (classCounts.get(cls) ?? 0) + 1);
        samples.push({
          name: `g${gameIdx}-s${steps}-${a.key}`,
          state: snap,
        });
      }

      let act;
      try {
        act = useR12 ? a.r12(st, ruleset) : a.heur(st, ruleset);
      } catch {
        act = { type: 'END_TURN' };
      }
      const r = await ad.doAction(act ?? { type: 'END_TURN' });
      if (!r.ok) {
        await ad.doAction({ type: 'END_TURN' });
      }
      steps += 1;
    }
    gameIdx += 1;
  }

  return { samples: samples.slice(0, targetCount), classCounts };
}

function uniqSorted(arr) {
  return [...new Set((arr ?? []).map(String))].sort();
}

function normCounters(obj) {
  const out = {};
  for (const k of Object.keys(obj ?? {}).sort()) {
    out[k] = Number(obj[k] ?? 0);
  }
  return out;
}

function normUnit(u, defaultType) {
  return {
    cardId: String(u?.cardId ?? u?.id ?? ''),
    name: String(u?.name ?? ''),
    cls: String(u?.cls ?? ''),
    tribe: (u?.tribe ?? []).map(String),
    cardType: String(u?.cardType ?? defaultType),
    cost: Number(u?.cost ?? 0),
    originalCost: Number(u?.originalCost ?? u?.cost ?? 0),
    attack: Number(u?.attack ?? u?.atk ?? 0),
    health: Number(u?.health ?? u?.life ?? 0),
    maxHealth: Number(u?.maxHealth ?? u?.health ?? u?.life ?? 0),
    x: Number(u?.x ?? 0),
    canAttack: u?.canAttack === true,
    summonedThisTurn: u?.summonedThisTurn ?? null,
    hasAttackedThisTurn: u?.hasAttackedThisTurn === true,
    attacksPerTurn: Math.max(1, Number(u?.attacksPerTurn ?? 1)),
    attacksLeft: Number(u?.attacksLeft ?? Math.max(1, Number(u?.attacksPerTurn ?? 1))),
    tempAttackTimes: Number(u?.tempAttackTimes ?? 0),
    grants: uniqSorted(u?.grants),
    tempGrants: uniqSorted(u?.tempGrants),
    keywords: (u?.keywords ?? []).map(String),
    evolved: u?.evolved === true,
    superEvolved: u?.superEvolved === true,
    silenced: u?.silenced === true,
    hasActivatedThisTurn: u?.hasActivatedThisTurn === true,
    vanished: u?.vanished === true,
    vanishOnLeave: u?.vanishOnLeave === true,
    fusedCount: Number(u?.fusedCount ?? 0),
    fusedKindCount: Number(u?.fusedKindCount ?? 0),
    countdown: u?.countdown ?? null,
    stack: u?.stack ?? null,
    tempBuffs: (u?.tempBuffs ?? []).map((t) => ({
      attack: Number(t?.attack ?? t?.atk ?? 0),
      health: Number(t?.health ?? t?.hp ?? 0),
    })),
    expire: u?.expire ? { at: String(u.expire.at ?? 'ownTurnEnd'), mode: String(u.expire.mode ?? 'vanish') } : null,
    turnEndHurt: u?.turnEndHurt ? { leader: Number(u.turnEndHurt.leader ?? 0), unit: Number(u.turnEndHurt.unit ?? 0) } : null,
    counters: normCounters(u?.counters),
  };
}

function normHandCard(c) {
  return {
    cardId: String(c?.cardId ?? c?.id ?? ''),
    name: String(c?.name ?? ''),
    cls: String(c?.cls ?? ''),
    tribe: Array.isArray(c?.tribe) ? c.tribe.map(String) : null,
    type: c?.type ?? null,
    cost: Number(c?.cost ?? 0),
    originalCost: c?.originalCost ?? null,
    attack: Number(c?.attack ?? c?.atk ?? 0),
    health: Number(c?.health ?? c?.life ?? 0),
    keywords: (c?.keywords ?? []).map(String),
    fused: Number(c?.fused ?? 0),
    fusedThisTurn: c?.fusedThisTurn === true,
    fusedKinds: (c?.fusedKinds ?? []).map(String),
    counters: normCounters(c?.counters),
    silenced: c?.silenced === true,
  };
}

function normEmblem(e) {
  return {
    name: String(e?.name ?? ''),
    countdown: e?.countdown ?? e?.remaining ?? null,
    expired: e?.expired === true,
    stacking: String(e?.stacking ?? 'ignore'),
    unfired: (e?.unfired ?? []).map(Number),
  };
}

function normSide(p) {
  const cemetery =
    p?.cemetery === undefined
      ? 0
      : p.cemetery === null || Number.isNaN(p.cemetery)
        ? null
        : typeof p.cemetery === 'object'
          ? { count: Number(p.cemetery.count ?? 0) }
          : Number(p.cemetery);
  return {
    health: Number(p?.health ?? 0),
    maxHealth: Number(p?.maxHealth ?? 20),
    damageUp: Number(p?.damageUp ?? 0),
    resource: Number(p?.resource ?? 0),
    maxResource: Number(p?.maxResource ?? 0),
    epRemaining: Number(p?.epRemaining ?? 0),
    sepRemaining: Number(p?.sepRemaining ?? 0),
    evolvedThisTurn: p?.evolvedThisTurn === true,
    attackedThisTurn: p?.attackedThisTurn === true,
    attackedLeaderThisTurn: p?.attackedLeaderThisTurn === true,
    attackedLeaderLastTurn: p?.attackedLeaderLastTurn === true,
    earthRiteFired: Number(p?.earthRiteFired ?? 0),
    activatedTribesThisTurn: (p?.activatedTribesThisTurn ?? []).map(String),
    deckCount: p?.deckCount ?? null,
    fatigue: Number(p?.fatigue ?? 0),
    handCount: Array.isArray(p?.hand) ? p.hand.length : Number(p?.handCount ?? 0),
    extraPp: p?.extraPp
      ? {
          available: p.extraPp.available === true,
          pending: p.extraPp.pending === true,
          usedThisTurn: p.extraPp.usedThisTurn === true,
          uses: Number(p.extraPp.uses ?? 0),
        }
      : null,
    cemetery,
    counters: normCounters(p?.counters),
    hand: Array.isArray(p?.hand) ? p.hand.map(normHandCard) : null,
    board: (p?.board ?? []).map((u) => normUnit(u, 'follower')),
    amulets: (p?.amulets ?? []).map((u) => normUnit(u, 'amulet')),
    emblems: (p?.emblems ?? []).map(normEmblem),
  };
}

function normState(s) {
  return {
    turn: Number(s?.turn ?? s?.turnNumber ?? 0),
    activePlayer: String(s?.activePlayer ?? 'me'),
    mySeat: String(s?.mySeat ?? 'first'),
    me: normSide(s?.me ?? {}),
    opponent: normSide(s?.opponent ?? {}),
  };
}

function findFirstDiff(a, b, path = '') {
  if (a === b) return null;
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') {
    return { path, jsVal: a, rustVal: b };
  }
  if (Array.isArray(a) !== Array.isArray(b)) {
    return { path, jsVal: a, rustVal: b };
  }
  if (Array.isArray(a)) {
    if (a.length !== b.length) {
      return { path: `${path}.length`, jsVal: a.length, rustVal: b.length };
    }
    for (let i = 0; i < a.length; i += 1) {
      const d = findFirstDiff(a[i], b[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  for (const k of keys) {
    const d = findFirstDiff(a[k], b[k], path ? `${path}.${k}` : k);
    if (d) return d;
  }
  return null;
}

async function main() {
  const ruleset = await loadRuleset();
  const cards = loadCards();

  const initRes = JSON.parse(
    initEngine(
      JSON.stringify({
        cardsPath: 'data/cards/sv-cards.json',
        emblemsPath: 'data/emblems.json',
        rulesetPath: 'data/rulesets/svwb.json',
      }),
    ),
  );
  console.log('[1] Rust initEngine:', JSON.stringify({ ok: initRes.ok, cardsCount: initRes.cardsCount, emblemsCount: initRes.emblemsCount }));

  const { samples: realSamples, classCounts } = await collectRealStates(ruleset, cards, 500);
  const edgeSamples = buildEdgeStates();
  const allSamples = [...realSamples, ...edgeSamples];
  console.log(`[2] 采样完成: 真实=${realSamples.length}, 边界=${edgeSamples.length}, 合计=${allSamples.length}`);
  console.log('    职业覆盖:', Object.fromEntries(classCounts.entries()));

  // 检查 1: enumerateActions 集合对拍
  const jsEnum = allSamples.map((s) => {
    const acts = enumerateActions(s.state, ruleset);
    return { acts, keys: acts.map(actionKey) };
  });
  const ruEnum = JSON.parse(enumerateActionsBatch(JSON.stringify({ states: allSamples.map((s) => s.state) })));

  // Keep the zero-difference exit criterion. In diagnostic mode, continue
  // through all shared actions even after an intentional Rust rule change.
  const allDiffs = process.argv.includes('--all-diffs');
  let enumMismatch = 0;
  for (let i = 0; i < allSamples.length; i += 1) {
    const jk = jsEnum[i].keys;
    const rk = ruEnum.results[i].keys;
    if (jk.length !== rk.length || jk.some((k, idx) => k !== rk[idx])) {
      enumMismatch += 1;
      console.error(`❌ 动作枚举差异 state[${i}] ${allSamples[i].name}:`, { jk, rk });
      if (!allDiffs && enumMismatch >= 5) process.exit(1);
    }
  }
  if (!allDiffs && enumMismatch > 0) process.exit(1);

  // 检查 2 & 3: 全部合法动作单步浅模拟全字段对拍 + 2-ply 枚举集合对拍
  const items = [];
  const meta = [];
  const actionTypeCounts = {};
  for (let i = 0; i < allSamples.length; i += 1) {
    const st = allSamples[i].state;
    const rustKeys = new Set(ruEnum.results[i].keys);
    for (const a of jsEnum[i].acts) {
      if (allDiffs && !rustKeys.has(actionKey(a))) continue;
      actionTypeCounts[a.type] = (actionTypeCounts[a.type] ?? 0) + 1;
      items.push({ state: st, action: a });
      meta.push({ stateIdx: i, stateName: allSamples[i].name, action: a, key: actionKey(a) });
    }
  }

  // 先序列化 Rust 请求载荷，避免任何共享引用受后续调用影响
  const ruReqJson = JSON.stringify({ items });

  const tJs0 = performance.now();
  const jsNextNorms = items.map(({ state, action }) => {
    const next = applyActionLocally(structuredClone(state), action, ruleset);
    const nextKeys = enumerateActions(next, ruleset).map(actionKey);
    return { norm: normState(next), nextKeys };
  });
  const jsMs = performance.now() - tJs0;

  const tRu0 = performance.now();
  const ruResp = JSON.parse(applyActionBatch(ruReqJson));
  const ruWallMs = performance.now() - tRu0;

  let stateMismatch = 0;
  let ply2Mismatch = 0;
  const mismatchDetails = [];

  for (let idx = 0; idx < items.length; idx += 1) {
    const j = jsNextNorms[idx];
    const r = ruResp.results[idx];
    const rNorm = normState(r.state);

    const diff = findFirstDiff(j.norm, rNorm);
    if (diff) {
      stateMismatch += 1;
      if (allDiffs || mismatchDetails.length < 10) {
        mismatchDetails.push({
          idx,
          stateIdx: meta[idx].stateIdx,
          stateName: meta[idx].stateName,
          actionKey: meta[idx].key,
          action: meta[idx].action,
          diff,
        });
      }
    }

    const jSet = new Set(j.nextKeys);
    const rSet = new Set(r.nextActionKeys);
    if (j.nextKeys.length !== r.nextActionKeys.length || j.nextKeys.some((k) => !rSet.has(k)) || r.nextActionKeys.some((k) => !jSet.has(k))) {
      ply2Mismatch += 1;
      if (allDiffs || mismatchDetails.length < 10) {
        mismatchDetails.push({
          idx,
          kind: '2ply-enum',
          stateIdx: meta[idx].stateIdx,
          stateName: meta[idx].stateName,
          actionKey: meta[idx].key,
          jsNextKeys: j.nextKeys,
          ruNextKeys: r.nextActionKeys,
        });
      }
    }
  }

  console.log(`[3] Phase 2 总对拍结果 (${allSamples.length} 局面, 合计 ${items.length} 次转移):`);
  console.log('    动作类型分布:', JSON.stringify(actionTypeCounts));
  console.log(`    1-ply 动作集不匹配 = ${enumMismatch} / ${allSamples.length} (门禁 === 0)`);
  console.log(`    1-ply 后继状态不匹配 = ${stateMismatch} / ${items.length} (门禁 === 0)`);
  console.log(`    2-ply 合法动作不匹配 = ${ply2Mismatch} / ${items.length} (门禁 === 0)`);
  console.log(`    耗时对比: JS=${jsMs.toFixed(2)}ms | Rust纯计算=${ruResp.elapsedMs.toFixed(2)}ms | Rust含JSON=${ruWallMs.toFixed(2)}ms`);

  if (enumMismatch > 0 || stateMismatch > 0 || ply2Mismatch > 0) {
    console.error('❌ 发现不一致:');
    for (const d of mismatchDetails) {
      console.error(JSON.stringify(d, null, 2));
    }
    process.exit(1);
  }

  console.log('✅ Phase 2 总门禁全部通过（100% 动作集 & 浅模拟状态 & 2-ply 零差异）！');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
