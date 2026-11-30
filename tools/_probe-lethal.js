// 探针：验证动态数值（连击涨攻 / 魔力增幅降费）是否真的进了斩杀计算。
//
// 回答一个具体问题：「入场曲涨攻 + 疾驰」的卡，伤害能否算进本回合的斩杀。
// 修复前 applyActionLocally 把 grants 硬编码成 []，这类卡一律被当成召唤失调，
// 所以它永远进不了斩杀——本探针就是为了盯住这个回归。

import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';
import { applyActionLocally, enumerateActions } from '../src/core/legality.js';
import { effectiveCost, projectUnit } from '../src/core/dynamic.js';
import { TRIGGERS } from '../src/memory/lessons.js';

const ruleset = await loadRuleset();
const lib = loadCards();

const moth = lib.byName('屠戮破魔虫')[0];
const flame = lib.byName('魔焰毁灭者')[0];

console.log('=== 1. 卡库里的效果声明 ===');
for (const c of [moth, flame]) {
  console.log(`${c.name}（${c.cls} ${c.cost}费 ${c.atk}/${c.life}）keywords=${JSON.stringify(c.keywords)}`);
  console.log(`  effects = ${JSON.stringify(c.effects ?? null)}`);
}

console.log('\n=== 2. projectUnit：破魔虫攻击力随连击 ===');
for (const combo of [0, 1, 3, 5]) {
  const u = projectUnit(moth, { counters: { combo } });
  console.log(`  连击 ${combo} → ${u.attack}/${u.health}`);
}

console.log('\n=== 3. effectiveCost：魔焰毁灭者随法术增幅降费 ===');
for (const sb of [0, 3, 5, 10, 15]) {
  const c = effectiveCost(flame, { counters: { spellboost: sb } }, ruleset);
  console.log(`  增幅 ${sb} → ${c} 费（卡面 ${flame.cost}）`);
}

// ---- 4. 端到端：破魔虫打出后能否构成斩杀 ----
function toHand(card) {
  return {
    cardId: card.id,
    name: card.name,
    cost: card.cost,
    type: ruleset.typeById.get(card.typeId) ?? 'follower',
    attack: card.atk,
    health: card.life,
    keywords: card.keywords,
    effects: card.effects,
  };
}

const cheaps = lib.cards.filter(
  (c) => c.cls === '精灵' && c.cost === 1 && c.typeId === 1 && c.atk > 0,
);
const filler = cheaps.slice(0, 3).map(toHand);

function mkState({ hp, pp, hand }) {
  return {
    gameId: 'probe-lethal',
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
      handCount: 5, hand: null, board: [],
    },
    events: [], playedByOpponent: [],
  };
}

console.log('\n=== 4. 端到端：3 张 1 费打底 → 破魔虫（对手 3 血，6 PP）===');
let s = mkState({ hp: 3, pp: 6, hand: [...filler, toHand(moth)] });
console.log(`  起手：${s.me.hand.map((c) => `${c.name}(${c.cost})`).join('、')}`);

for (let i = 0; i < 3; i += 1) {
  s = applyActionLocally(s, { type: 'PLAY_CARD', handIndex: 0, cardId: s.me.hand[0].cardId }, ruleset);
}
console.log(`  打完 3 张：连击=${s.me.counters.combo}  余 PP=${s.me.resource}`);

const mi = s.me.hand.findIndex((c) => c.name === '屠戮破魔虫');
s = applyActionLocally(s, { type: 'PLAY_CARD', handIndex: mi, cardId: moth.id }, ruleset);

const u = s.me.board.find((x) => x.cardId === moth.id);
console.log(`  破魔虫落场：${u.attack}/${u.health}  canAttack=${u.canAttack}  grants=${JSON.stringify(u.grants)}`);
console.log(`  （修复前这里会是 0/2 canAttack=false grants=[]，即永远进不了斩杀）`);

const t = TRIGGERS.lethal_available.test(s, ruleset);
console.log(`\n  lethal_available.test → ${t ? JSON.stringify(t) : 'null（未识别为斩杀）'}`);

const acts = enumerateActions(s, ruleset).filter((a) => a.type === 'ATTACK');
console.log(`  枚举出的攻击动作 ${acts.length} 个：${acts.map((a) => `[${a.attackerIndex + 1}]→${a.targetKind}`).join(' ')}`);

// ---- 5. 反例：连击不足时不该误判斩杀 ----
console.log('\n=== 5. 反例：0 连击时不应识别为斩杀 ===');
let s2 = mkState({ hp: 3, pp: 6, hand: [toHand(moth)] });
s2 = applyActionLocally(s2, { type: 'PLAY_CARD', handIndex: 0, cardId: moth.id }, ruleset);
const u2 = s2.me.board.find((x) => x.cardId === moth.id);
const t2 = TRIGGERS.lethal_available.test(s2, ruleset);
console.log(`  破魔虫 ${u2.attack}/${u2.health} canAttack=${u2.canAttack}（0 攻不该能攻击）`);
console.log(`  lethal_available.test → ${t2 ? JSON.stringify(t2) : 'null ✓ 正确地没触发'}`);

// ---- 6. 真引擎（mock-game）里的计数器与动态数值 ----
// 浅模拟对了不等于实战对了：mock-game 是独立的一套结算代码。
// 这一节直接盯它内部的 counters 与有效费用，防止「透不出 counters」这类静默失效。
console.log('\n=== 6. 真引擎：计数器真的在累加吗 ===');

const decks = loadDecks();
const witch = decks.decks.find((d) => d.class === '巫师');
const elf = decks.decks.find((d) => d.class === '精灵');

if (!witch || !elf) {
  console.log('  跳过：卡组库里找不到巫师或精灵卡组');
} else {
  const adapter = createMockAdapter({ ruleset, cards: lib, decks: [witch, elf], seed: 1 });
  let st = await adapter.readState();
  console.log(`  我方卡组「${witch.name}」  初始 counters = ${JSON.stringify(st.me.counters)}`);

  // 单个回合 1 PP 打不出什么东西，而 spellboost 要攒若干张法术才看得出降费。
  // 所以连打若干个回合，每回合把能打的都打出去。
  let played = 0;
  let spells = 0;
  for (let turn = 1; turn <= 8 && !adapter.isOver(); turn += 1) {
    for (let guard = 0; guard < 8; guard += 1) {
      st = await adapter.readState();
      const plays = enumerateActions(st, ruleset).filter((a) => a.type === 'PLAY_CARD');
      // 优先打法术，否则 PP 会被从者吃光，永远观察不到 spellboost
      const play = plays.find((a) => st.me.hand[a.handIndex].type === 'spell') ?? plays[0];
      if (!play) break;
      const card = st.me.hand[play.handIndex];
      const before = JSON.stringify(st.me.counters);
      await adapter.doAction(play);
      st = await adapter.readState();
      played += 1;
      if (card.type === 'spell') spells += 1;
      console.log(`  T${turn} 打出「${card.name}」${card.type === 'spell' ? '法术' : '从者'} 面值${card.cost}费 ${before} → ${JSON.stringify(st.me.counters)}`);
    }
    st = await adapter.readState();
    await adapter.doAction({ type: 'END_TURN' });
  }

  st = await adapter.readState();
  console.log(`  共打出 ${played} 张（法术 ${spells} 张）`);
  console.log(`  当前 counters = ${JSON.stringify(st.me.counters)}`);
  console.log(`  回合结束态 combo 应为 0、spellboost 应等于累计法术数 ${spells}`);

  // 真正要证明的是降费生效：找一张因 spellboost 而变便宜的法术/卡，比较有效费用与面值。
  const discounted = st.me.hand
    .map((c) => ({ name: c.name, face: c.cost, eff: effectiveCost(c, st.me, ruleset) }))
    .filter((x) => x.eff < x.face);
  console.log(
    discounted.length > 0
      ? `  ✓ 手牌中已降费的卡：${discounted.map((x) => `${x.name} ${x.face}→${x.eff}费`).join('、')}`
      : '  手牌中没有因增幅降费的卡（可能都被打出去了）',
  );
}
