// 双引擎单步一致性对拍测试（applyActionLocally vs mock-game.js）。
// 运行：node test/sim-parity.js [--strict]
//
// 职责：
//   在完整多回合对局中，每走一步非 END_TURN 动作，同时对比：
//     - pred   = applyActionLocally(prev, action, ruleset)  （浅模拟）
//     - actual = mock-game.js 执行同一 action 后的真实状态 （完整引擎）
//   排除结构上无法预知牌库顺序或真随机结果的动作步后，统计确定性步一致率，
//   并按「动作类型 | 卡牌名 | 差异字段」聚类输出 Top 分叉清单。

import { loadRuleset } from '../src/knowledge/ruleset.js';
import { loadCards } from '../src/knowledge/cards.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';
import { enumerateActions, applyActionLocally } from '../src/core/legality.js';
import { effectsOf, expandEffects } from '../src/core/effects.js';
import { playAsCard } from '../src/core/dynamic.js';
import { diffTurnStates, sliceNewEvents } from '../src/core/state-diff.js';

const strict = process.argv.includes('--strict');

function makePrng(seed = 1) {
  let s = (seed >>> 0) || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function actionLabel(action, prevState) {
  if (!action) return 'UNKNOWN';
  if (action.type === 'EVOLVE') {
    return action.mode === 'super' ? 'EVOLVE(super)' : 'EVOLVE(normal)';
  }
  return action.type;
}

function cardNameForAction(action, prevState) {
  if (!action) return '-';
  if (action.type === 'PLAY_CARD' || action.type === 'FUSION') {
    const hc = prevState?.me?.hand?.[action.handIndex];
    return hc?.name ?? action.cardId ?? '-';
  }
  if (action.type === 'EVOLVE' || action.type === 'ATTACK') {
    const u = prevState?.me?.board?.[action.attackerIndex];
    return u?.name ?? '-';
  }
  if (action.type === 'ACTIVATE') {
    const a = prevState?.me?.amulets?.[action.amuletIndex];
    return a?.name ?? '-';
  }
  return '-';
}

// 这些事件/效果在本质上依赖 mock-game 的隐藏牌库顺序或真实随机数，
// 浅模拟没有牌库序列与 rng，无法预测抽到的具体卡牌或随机目标。
const STOCHASTIC_EVENT_KINDS = new Set([
  'DRAW',
  'SUMMON_DECK',
  'FROM_DESTROYED',
  'UNDEAD_RETURN',
  'AMULET_ROSTER_SUMMON',
  'FATIGUE',
  'DECK_ADD',
  'TRANSFORM_HAND',
  'RETURN_HAND',
]);

function hasStochasticOps(ops) {
  if (!Array.isArray(ops)) return false;
  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;
    if (
      op.op === 'randomPick'
      || op.op === 'randomUnfired'
      || op.op === 'transformRandom'
      || op.op === 'draw'
      || op.op === 'summonDeck'
      || op.op === 'fromDestroyed'
      || op.op === 'undeadReturn'
      || op.op === 'summonAmuletByRoster'
      || op.op === 'deckAdd'
      || op.op === 'returnHand'
    ) {
      return true;
    }
    if (op.to === 'enemyFollowerRandom' || op.to === 'enemyAnyRandom') return true;
    if (op.op === 'toHand' && (op.from === 'deck' || op.random || op.source === 'deck')) return true;
  }
  return false;
}

function classifyStochasticReason(action, prevState, newEvents) {
  for (const ev of newEvents) {
    if (STOCHASTIC_EVENT_KINDS.has(ev?.kind)) {
      return `event:${ev.kind}`;
    }
  }
  if (action.type === 'PLAY_CARD') {
    const hc = prevState?.me?.hand?.[action.handIndex];
    if (hc) {
      const asCard = playAsCard(hc, action.playMode ?? 'normal');
      const ops = expandEffects(effectsOf(asCard), {
        phase: 'onPlay',
        modeIndex: action.modeIndex,
        modeIndexes: action.modeIndexes,
      });
      if (hasStochasticOps(ops)) return 'op:playStochastic';
    }
  } else if (action.type === 'EVOLVE') {
    const u = prevState?.me?.board?.[action.attackerIndex];
    if (u) {
      const phase = action.mode === 'super' ? 'onSuperEvolve' : 'onEvolve';
      const ops = expandEffects(effectsOf(u), {
        phase,
        modeIndex: action.modeIndex,
        modeIndexes: action.modeIndexes,
      });
      if (hasStochasticOps(ops)) return `op:${phase}Stochastic`;
    }
  } else if (action.type === 'ACTIVATE') {
    const a = prevState?.me?.amulets?.[action.amuletIndex];
    if (a) {
      const ops = expandEffects(effectsOf(a), { phase: 'onActivate' });
      if (hasStochasticOps(ops)) return 'op:activateStochastic';
    }
  }
  return null;
}

function pickRepresentativeDecks(allDecks) {
  const wantedNames = ['拉拉土4', '快攻梦魇2', '神器仇1', '跳费龙3', '曲奇白主教', '法术巫师'];
  const picked = [];
  const usedIdx = new Set();
  for (const name of wantedNames) {
    const idx = allDecks.findIndex((d) => d.name === name);
    if (idx >= 0 && !usedIdx.has(idx)) {
      picked.push(allDecks[idx]);
      usedIdx.add(idx);
    }
  }
  // 尽量补入皇家与精灵各 1 套以覆盖更多关键词机制（连击/潜行/守护/兵士等）
  for (const cls of ['皇家', '精灵']) {
    const idx = allDecks.findIndex((d, i) => !usedIdx.has(i) && d.class === cls);
    if (idx >= 0) {
      picked.push(allDecks[idx]);
      usedIdx.add(idx);
    }
  }
  for (let i = 0; i < allDecks.length && picked.length < 6; i += 1) {
    if (!usedIdx.has(i)) {
      picked.push(allDecks[i]);
      usedIdx.add(i);
    }
  }
  return picked;
}

function chooseTestAction(acts, st, ruleset, rng) {
  const nonEnd = acts.filter((a) => a.type !== 'END_TURN');
  if (nonEnd.length === 0) return acts[0];

  const extraPpType = ruleset?.extraPp?.actionType ?? 'USE_EXTRA_PP';
  // 优先覆盖动作多样性：融合/启动/进化/超进化/额外PP/出牌/攻击
  const priority = (a) => {
    if (a.type === extraPpType) return 6;
    if (a.type === 'FUSION') return 5;
    if (a.type === 'ACTIVATE') return 5;
    if (a.type === 'EVOLVE') return 4;
    if (a.type === 'PLAY_CARD') return 3;
    if (a.type === 'ATTACK') return 2;
    return 1;
  };
  let bestP = -1;
  const pool = [];
  for (const a of nonEnd) {
    const p = priority(a);
    if (p > bestP) {
      bestP = p;
      pool.length = 0;
      pool.push(a);
    } else if (p === bestP) {
      pool.push(a);
    }
  }
  return pool[Math.floor(rng() * pool.length)];
}

async function main() {
  const ruleset = await loadRuleset();
  const cards = loadCards();
  const { decks: allDecks } = loadDecks();
  const repDecks = pickRepresentativeDecks(allDecks);

  const matchups = [];
  const seeds = [101, 202, 303];
  for (let i = 0; i < repDecks.length; i += 1) {
    const deckA = repDecks[i];
    const deckB = repDecks[(i + 1) % repDecks.length];
    for (const seed of seeds) {
      matchups.push({ deckA, deckB, seed, mySeat: seed % 2 === 0 ? 'second' : 'first' });
    }
  }

  let totalActions = 0;
  let stochasticSteps = 0;
  let deterministicSteps = 0;
  let exactMatchSteps = 0;
  let mismatchSteps = 0;

  const byActionType = new Map();
  const stochasticReasons = new Map();
  const clusters = new Map();

  for (let mIdx = 0; mIdx < matchups.length; mIdx += 1) {
    const { deckA, deckB, seed, mySeat } = matchups[mIdx];
    const rng = makePrng(seed + mIdx * 97);
    const ad = createMockAdapter({
      ruleset,
      cards,
      decks: [deckA, deckB],
      seed,
      mySeat,
      gameId: `parity-${mIdx}-${seed}`,
    });

    for (let step = 0; step < 400 && !ad.isOver(); step += 1) {
      const prev = await ad.readState();
      const acts = enumerateActions(prev, ruleset);
      if (!acts.length) break;

      const action = chooseTestAction(acts, prev, ruleset, rng);
      if (!action) break;

      if (action.type === 'END_TURN') {
        await ad.doAction(action);
        continue;
      }

      totalActions += 1;
      const lbl = actionLabel(action, prev);
      const cName = cardNameForAction(action, prev);
      if (!byActionType.has(lbl)) {
        byActionType.set(lbl, { total: 0, stochastic: 0, deterministic: 0, match: 0, mismatch: 0 });
      }
      const typeStat = byActionType.get(lbl);
      typeStat.total += 1;

      const pred = applyActionLocally(prev, action, ruleset);
      await ad.doAction(action);
      const actual = await ad.readState();

      const newEvents = sliceNewEvents(prev.events, actual.events);
      const stoReason = classifyStochasticReason(action, prev, newEvents);
      if (stoReason) {
        stochasticSteps += 1;
        typeStat.stochastic += 1;
        stochasticReasons.set(stoReason, (stochasticReasons.get(stoReason) ?? 0) + 1);
        continue;
      }

      deterministicSteps += 1;
      typeStat.deterministic += 1;

      const { diffs, details } = diffTurnStates(pred, actual, {
        mode: 'parity',
        checkHandCount: true,
      });

      if (diffs.length === 0) {
        exactMatchSteps += 1;
        typeStat.match += 1;
      } else {
        mismatchSteps += 1;
        typeStat.mismatch += 1;
        const fields = [...new Set(details.map((d) => d.field.replace(/\[\d+\]/g, '[]')))].sort();
        const key = `${lbl} | ${cName} | ${fields.join(',')}`;
        if (!clusters.has(key)) {
          clusters.set(key, { key, count: 0, samples: [] });
        }
        const entry = clusters.get(key);
        entry.count += 1;
        if (entry.samples.length < 2) {
          entry.samples.push({
            match: `${deckA.name} vs ${deckB.name} (seed=${seed}, turn=${prev.turn})`,
            action,
            diffs,
          });
        }
      }
    }
  }

  const pct = deterministicSteps > 0 ? ((exactMatchSteps / deterministicSteps) * 100).toFixed(2) : '0.00';
  console.log('============================================================');
  console.log(`双引擎单步对拍报告 (applyActionLocally vs mock-game.js)`);
  console.log(`对局数: ${matchups.length} 局 | 代表卡组: ${repDecks.map((d) => d.name).join(', ')}`);
  console.log(`非 END_TURN 总动作步数: ${totalActions}`);
  console.log(`  · 随机/牌库不可知跳过步数: ${stochasticSteps}`);
  console.log(`  · 确定性可对拍步数: ${deterministicSteps}`);
  console.log(`  · 确定性完全一致: ${exactMatchSteps} / ${deterministicSteps} (${pct}%)`);
  console.log(`  · 发现语义分叉步数: ${mismatchSteps}`);
  console.log('------------------------------------------------------------');
  console.log('按动作类型分项统计:');
  for (const [k, s] of [...byActionType.entries()].sort((a, b) => b[1].total - a[1].total)) {
    const p = s.deterministic > 0 ? `${((s.match / s.deterministic) * 100).toFixed(1)}%` : 'N/A';
    console.log(`  ${k.padEnd(16)} total=${String(s.total).padStart(4)} det=${String(s.deterministic).padStart(4)} match=${String(s.match).padStart(4)} diff=${String(s.mismatch).padStart(4)} (${p})`);
  }

  if (stochasticReasons.size > 0) {
    console.log('------------------------------------------------------------');
    console.log('随机/隐藏信息跳过原因分布:');
    for (const [r, c] of [...stochasticReasons.entries()].sort((a, b) => b[1] - a[1])) {
      console.log(`  ${r.padEnd(28)} ${c}`);
    }
  }

  const topClusters = [...clusters.values()].sort((a, b) => b.count - a.count).slice(0, 20);
  console.log('------------------------------------------------------------');
  if (topClusters.length === 0) {
    console.log('未发现任何确定性语义分叉！');
  } else {
    console.log(`Top-${topClusters.length} 确定性语义分叉聚类（共 ${clusters.size} 类）:`);
    topClusters.forEach((c, idx) => {
      console.log(`\n  #${idx + 1} [x${c.count}] ${c.key}`);
      for (const sm of c.samples) {
        console.log(`     样本: ${sm.match}`);
        console.log(`     diffs: ${sm.diffs.slice(0, 5).join(' ; ')}`);
      }
    });
  }
  console.log('============================================================');

  if (strict && mismatchSteps > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
