// 探针：验证伤害真的结算了，并且两条路径用的是同一套实现。
//
// 盯三件事：
//   1. core/damage.js 的各类 target 行为是否正确（屏障、清尸、排除自己）
//   2. legality 的浅模拟打出伤害卡后，对手真的少血/少随从
//   3. 伤害不改变「连击不含自己」这条顺序约定
//
// 第 2 点是重点：浅模拟与真引擎各写一套不会报错，只会让候选评分悄悄偏离
// 真实对局——所以两边都必须走 core/damage.js。

import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { applyActionLocally } from '../src/core/legality.js';
import { expandEffects } from '../src/core/effects.js';
import { applyDamageOps } from '../src/core/damage.js';

const ruleset = await loadRuleset();
const lib = loadCards();

const TARGETS = [
  'enemyLeader', 'selfLeader', 'bothLeader', 'enemyFollowerAll',
  'enemyFollowerRandom', 'enemyFollowerChosen', 'allFollower',
  'otherFollowerAll', 'enemyAll',
];

const byTarget = (to) =>
  lib.cards.filter((c) => (c.effects?.onPlay?.damage ?? []).some((d) => d.to === to));

console.log('=== 1. 各 target 的卡牌覆盖 ===');
for (const to of TARGETS) {
  const cs = byTarget(to);
  const sample = cs.slice(0, 2).map((c) => c.name).join('、');
  console.log(`  ${to.padEnd(20)} ${String(cs.length).padStart(3)} 张  ${sample}`);
}

// ---- 2. applyDamageOps 单元行为 ----
console.log('\n=== 2. applyDamageOps 单元行为 ===');

function mkSide(hp, units, prefix = 'u') {
  return {
    health: hp,
    board: units.map((u, i) => ({
      uid: `${prefix}${i}`,
      name: `u${i}`,
      attack: u.attack ?? 1,
      health: u.health,
      maxHealth: u.health,
      grants: u.grants ?? [],
    })),
  };
}

{
  const self = mkSide(20, []);
  const foe = mkSide(20, [{ health: 3 }, { health: 5 }]);
  const ops = expandEffects({ onPlay: { damage: [{ to: 'enemyFollowerAll', amount: 3 }] } });
  const d = applyDamageOps(self, foe, ops, null);
  console.log(`  enemyFollowerAll 3 → 清掉 ${d.foeDeaths.length} 个，残留 ${foe.board.map((u) => u.health).join(',')}`);
  console.log(`    预期：清 1 个（3血死），残留 2（5血剩2） ${d.foeDeaths.length === 1 && foe.board.length === 1 && foe.board[0].health === 2 ? '✓' : '✗'}`);
}

{
  const self = mkSide(20, []);
  const foe = mkSide(20, [{ health: 2, grants: ['barrier'] }, { health: 2 }]);
  const ops = expandEffects({ onPlay: { damage: [{ to: 'enemyFollowerAll', amount: 9 }] } });
  const d = applyDamageOps(self, foe, ops, null);
  const survivor = foe.board[0];
  console.log(`  屏障：清 ${d.foeDeaths.length} 个，存活 ${foe.board.length} 个`);
  console.log(`    预期：屏障者免伤一次(2血未损、barrier消失)，普通者死 ${d.foeDeaths.length === 1 && survivor?.health === 2 && !survivor.grants.includes('barrier') ? '✓' : '✗'}`);
}

{
  const self = mkSide(20, [{ health: 5 }], 's');
  const foe = mkSide(20, [{ health: 5 }], 'f');
  const ops = [{ op: 'damage', to: 'otherFollowerAll', amount: 2, count: 1 }];
  applyDamageOps(self, foe, ops, self.board[0]);
  console.log(`  otherFollowerAll 排除自己：自己 ${self.board[0].health}（预期 5），对手 ${foe.board[0].health}（预期 3） ${self.board[0].health === 5 && foe.board[0].health === 3 ? '✓' : '✗'}`);
}

{
  const self = mkSide(20, []);
  const foe = mkSide(20, [{ health: 1 }, { health: 8 }, { health: 3 }]);
  const ops = [{ op: 'damage', to: 'enemyFollowerChosen', amount: 99, count: 2 }];
  const d = applyDamageOps(self, foe, ops, null);
  console.log(`  enemyFollowerChosen count=2 → 清 ${d.foeDeaths.length} 个，残留 ${foe.board.map((u) => u.health).join(',')}`);
  console.log(`    预期：先打残血(1、3)，清 2 个，残留 8 ${d.foeDeaths.length === 2 && foe.board.length === 1 && foe.board[0].health === 8 ? '✓' : '✗'}`);
}

{
  const self = mkSide(16, []);
  const foe = mkSide(18, [{ health: 4 }]);
  const ops = expandEffects({ onPlay: { damage: [{ to: 'enemyAll', amount: 2 }] } });
  applyDamageOps(self, foe, ops, null);
  console.log(`  enemyAll 2 → 对手主战者 ${foe.health}（预期 16），随从 ${foe.board[0].health}（预期 2） ${foe.health === 16 && foe.board[0].health === 2 ? '✓' : '✗'}`);
}

{
  const self = mkSide(20, []);
  const foe = mkSide(20, []);
  const ops = expandEffects({ onPlay: { damage: [{ to: 'bothLeader', amount: 3 }] } });
  applyDamageOps(self, foe, ops, null);
  console.log(`  bothLeader 3 → 自己 ${self.health}/对手 ${foe.health}（预期 17/17） ${self.health === 17 && foe.health === 17 ? '✓' : '✗'}`);
}

// ---- 3. legality 端到端 ----
console.log('\n=== 3. legality 浅模拟：打出伤害卡后对手真的变了 ===');

function toHand(card) {
  return {
    cardId: card.id,
    name: card.name,
    cost: card.cost,
    type: ruleset.typeById.get(card.typeId) ?? 'spell',
    attack: card.atk,
    health: card.life,
    keywords: card.keywords ?? [],
    effects: card.effects,
  };
}

function mkState({ hp, pp, hand, foeBoard }) {
  return {
    gameId: 'probe-damage',
    turn: 6,
    activePlayer: 'me',
    mySeat: 'first',
    me: {
      name: 'me', heroClass: '精灵', health: 20,
      resource: pp, maxResource: pp, deckCount: 20,
      handCount: hand.length, hand, board: [],
      epRemaining: 0, sepRemaining: 0,
      counters: { combo: 0, spellboost: 0 },
    },
    opponent: {
      name: 'opp', heroClass: '皇家', health: hp,
      resource: 0, maxResource: 0, deckCount: 20,
      handCount: 5, hand: null,
      board: foeBoard.map((u, i) => ({
        uid: `f${i}`, cardId: 0, name: `f${i}`,
        attack: 1, health: u.health, maxHealth: u.health,
        canAttack: false, hasAttackedThisTurn: false,
        grants: u.grants ?? [], keywords: [], evolved: false,
      })),
    },
    events: [], playedByOpponent: [],
  };
}

{
  const face = byTarget('enemyLeader').find((c) => c.cost <= 10) ?? byTarget('enemyLeader')[0];
  const amt = face.effects.onPlay.damage
    .filter((d) => d.to === 'enemyLeader')
    .reduce((a, d) => a + d.amount, 0);
  let s = mkState({ hp: 20, pp: 10, hand: [toHand(face)], foeBoard: [] });
  s = applyActionLocally(s, { type: 'PLAY_CARD', handIndex: 0, cardId: face.id }, ruleset);
  const ok = s.opponent.health === 20 - amt;
  console.log(`  ${face.name}（${amt} 点直伤，${face.cost}费）→ 对手 20 → ${s.opponent.health} ${ok ? '✓' : `✗ 预期 ${20 - amt}`}`);
}

{
  const cand = byTarget('enemyFollowerChosen').filter((c) => c.cost <= 10);
  const rem = cand[0];
  const amt = Math.max(...rem.effects.onPlay.damage.map((d) => d.amount));
  let s = mkState({ hp: 20, pp: 10, hand: [toHand(rem)], foeBoard: [{ health: amt }, { health: amt + 5 }] });
  s = applyActionLocally(s, { type: 'PLAY_CARD', handIndex: 0, cardId: rem.id }, ruleset);
  const killed = 2 - s.opponent.board.length;
  console.log(`  ${rem.name}（${amt} 点单体）→ 对手随从 2→${s.opponent.board.length}，清 ${killed} 个 ${killed >= 1 ? '✓' : '✗'}`);
}

// ---- 4. 伤害不破坏「连击不含自己」 ----
console.log('\n=== 4. 顺序约定：计数器仍在效果之后累加 ===');
{
  const comboCard = lib.cards.find(
    (c) => c.cls === '精灵' && c.cost <= 4 && (c.effects?.onPlay?.damage ?? []).length > 0,
  );
  if (!comboCard) {
    console.log('  （没有同时带伤害与连击的卡，跳过）');
  } else {
    let s = mkState({ hp: 20, pp: 10, hand: [toHand(comboCard)], foeBoard: [] });
    s = applyActionLocally(s, { type: 'PLAY_CARD', handIndex: 0, cardId: comboCard.id }, ruleset);
    console.log(`  ${comboCard.name} 打出后 combo=${s.me.counters.combo}（应为 1：自己算入历史，但结算时读到 0）`);
  }
}

console.log('\n完成。');
