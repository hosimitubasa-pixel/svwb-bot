// Phase 2A 黄金对拍验证脚本：
//   500 个真实多职业对局局面 + 专项边缘局面：
//   对比 JS enumerateActions(state, ruleset) 与 Rust enumerateActionsBatch
//   门禁：actionKey 集合 100% 一致 (0 漏、0 多、0 非法动作)

import { performance } from 'node:perf_hooks';
import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';
import { enumerateActions } from '../src/core/legality.js';
import { actionKey } from '../src/core/types.js';
import { loadLeagueRoster } from './train/meta-pool.mjs';
import { createDecider } from './train/decider-factory.mjs';
import { initEngine, enumerateActionsBatch } from '../native/cardbot-core/index.mjs';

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
          hand: [
            mkHand('11074110', { name: '人灭三恶·兰佩吉', cost: 7, cls: '复仇者', tribe: [] }),
            mkHand('11073310', { name: '最凶恶的收容', type: 'amulet', cost: 2, cls: '复仇者', tribe: ['创造物'] }),
            mkHand('10711120', { name: '精灵陷阱师', cost: 1, cls: '精灵', tribe: [] }),
            mkHand('10954120', { name: '伽罗塔德', cost: 5, cls: '梦魇', tribe: [] }),
            mkHand('10771310', { name: '跑酷', type: 'spell', cost: 2, cls: '复仇者', tribe: [] }),
          ],
          board: [
            { uid: 'b0', cardId: '10513310', name: '虫风花', cost: 3, originalCost: 3, attack: 3, health: 3, canAttack: true, summonedThisTurn: false, grants: [], evolved: false },
            { uid: 'b1', cardId: '10131110', name: '随从B', cost: 2, originalCost: 2, attack: 2, health: 2, canAttack: true, summonedThisTurn: true, grants: ['rush', 'ignoreGuard'], evolved: false },
          ],
          amulets: [
            { uid: 'a0', cardId: '90001210', name: '神域的物证', cost: 1, originalCost: 1, health: 1, tribe: ['证据'], hasActivatedThisTurn: false },
            { uid: 'a1', cardId: '11003210', name: '理想国·涅格尔赫亚', cost: 3, originalCost: 3, health: 1, tribe: ['证据'], hasActivatedThisTurn: false },
          ],
          emblems: [],
        },
        opponent: {
          health: 15,
          maxHealth: 20,
          board: [
            { uid: 'ob0', cardId: 'e1', name: '守护潜行', attack: 2, health: 2, grants: ['guard', 'stealth'] },
            { uid: 'ob1', cardId: 'e2', name: '威慑', attack: 3, health: 4, grants: ['ward'] },
            { uid: 'ob2', cardId: 'e3', name: '灵气', attack: 4, health: 4, grants: ['aura'] },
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
        mySeat: 'first',
        me: {
          health: 12,
          maxHealth: 20,
          resource: 10,
          maxResource: 10,
          epRemaining: 2,
          sepRemaining: 0,
          evolvedThisTurn: true,
          extraPp: { available: true, pending: false, usedThisTurn: false, uses: 0 },
          hand: [
            mkHand('10131320', { name: '暴风破', type: 'spell', cost: 2, cls: '巫师', tribe: [] }),
            mkHand('10623310', { name: '惨烈的天剑', type: 'spell', cost: 2, cls: '皇家', tribe: [] }),
            mkHand('10131110', { name: '随从占位', type: 'follower', cost: 2, cls: '巫师', tribe: [] }),
            mkHand('90001210', { name: '神域的物证', type: 'amulet', cost: 1, cls: '中立', tribe: ['证据'] }),
          ],
          board: [
            { uid: 'b0', cardId: '1', name: '禁攻全', attack: 3, health: 3, canAttack: true, summonedThisTurn: false, grants: ['cannotAttack'] },
            { uid: 'b1', cardId: '2', name: '只打脸', attack: 3, health: 3, canAttack: true, summonedThisTurn: false, grants: ['cannotHitFollower'] },
            { uid: 'b2', cardId: '3', name: '只打怪', attack: 3, health: 3, canAttack: true, summonedThisTurn: false, grants: ['cannotHitLeader'] },
            { uid: 'b3', cardId: '4', name: '突进刚召', attack: 2, health: 2, canAttack: true, summonedThisTurn: true, grants: ['rush'] },
          ],
          amulets: [
            { uid: 'a0', cardId: '90031210', name: '大地之魔片', cost: 1, originalCost: 1, stack: 2, hasActivatedThisTurn: true },
          ],
        },
        opponent: {
          health: 18,
          maxHealth: 20,
          board: [
            { uid: 'ob0', cardId: 'e1', name: '守护者', attack: 2, health: 4, grants: ['guard'] },
            { uid: 'ob1', cardId: 'e2', name: '普通怪', attack: 2, health: 2, grants: [] },
          ],
        },
      },
    },
    {
      name: 'edge-accelerate-crystallize-enhance',
      state: {
        turn: 8,
        mySeat: 'second',
        me: {
          health: 18,
          maxHealth: 20,
          resource: 6,
          maxResource: 8,
          epRemaining: 1,
          sepRemaining: 1,
          evolvedThisTurn: false,
          hand: [
            mkHand('10832110', { name: '萨米', cost: 5, originalCost: 5, counters: { spellboost: 2 }, tribe: [] }),
            mkHand('10534120', { name: '阿罗', cost: 10, originalCost: 10, counters: { spellboost: 5 }, tribe: [] }),
            mkHand('10923310', { name: '黄金时代', type: 'spell', cost: 3, originalCost: 3, tribe: [] }),
            mkHand('10633310', { name: '魔恋的天晶', type: 'spell', cost: 2, originalCost: 2, tribe: [] }),
          ],
          board: [],
          amulets: [],
        },
        opponent: {
          health: 20,
          maxHealth: 20,
          board: [
            { uid: 'ob0', cardId: 'e1', name: '敌怪', attack: 4, health: 4, grants: [] },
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
    // 轮换混合 heurTuned 与 r12mix，确保触发融合/模式/进化/启动护符等丰富局面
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

  const tJs0 = performance.now();
  const jsResults = allSamples.map((s) => {
    const acts = enumerateActions(s.state, ruleset);
    return {
      acts,
      keys: acts.map(actionKey),
    };
  });
  const jsMs = performance.now() - tJs0;

  const payload = JSON.stringify({ states: allSamples.map((s) => s.state) });
  const tRust0 = performance.now();
  const rustResp = JSON.parse(enumerateActionsBatch(payload));
  const rustWallMs = performance.now() - tRust0;

  const actionTypeCounts = {};
  let totalActions = 0;
  let mismatchCount = 0;
  const mismatchDetails = [];

  for (let i = 0; i < allSamples.length; i += 1) {
    const jsKeys = jsResults[i].keys;
    const ruKeys = rustResp.results[i].keys;

    for (const a of rustResp.results[i].actions) {
      actionTypeCounts[a.type] = (actionTypeCounts[a.type] ?? 0) + 1;
    }
    totalActions += jsKeys.length;

    const jsSet = new Set(jsKeys);
    const ruSet = new Set(ruKeys);
    const missing = jsKeys.filter((k) => !ruSet.has(k));
    const extra = ruKeys.filter((k) => !jsSet.has(k));

    if (missing.length > 0 || extra.length > 0 || jsKeys.length !== ruKeys.length) {
      mismatchCount += 1;
      if (mismatchDetails.length < 10) {
        mismatchDetails.push({
          idx: i,
          name: allSamples[i].name,
          missing,
          extra,
          jsCount: jsKeys.length,
          ruCount: ruKeys.length,
          hand: (allSamples[i].state.me?.hand ?? []).map((c) => `${c.cardId}:${c.name}:t=${c.type}:c=${c.cost}`),
          board: (allSamples[i].state.me?.board ?? []).map((u) => `${u.cardId}:${u.name}:atk=${u.attack}:ca=${u.canAttack}:g=${(u.grants ?? []).join('|')}`),
          amulets: (allSamples[i].state.me?.amulets ?? []).map((u) => `${u.cardId}:${u.name}:act=${u.hasActivatedThisTurn}`),
        });
      }
    }
  }

  console.log(`[3] 对拍结果 (${allSamples.length} 局面, 合计 ${totalActions} 个合法动作):`);
  console.log('    动作类型分布:', JSON.stringify(actionTypeCounts));
  console.log(`    不匹配局面数 = ${mismatchCount} / ${allSamples.length} (门禁 === 0)`);
  console.log(`    耗时对比: JS=${jsMs.toFixed(2)}ms | Rust纯计算=${rustResp.elapsedMs.toFixed(2)}ms | Rust含JSON=${rustWallMs.toFixed(2)}ms`);

  if (mismatchCount > 0) {
    console.error('❌ 存在 actionKey 集合不一致:');
    for (const d of mismatchDetails) {
      console.error(JSON.stringify(d, null, 2));
    }
    process.exit(1);
  }

  console.log('✅ Phase 2A 门禁全部通过（100% 集合一致）！');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
