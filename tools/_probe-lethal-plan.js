// 探针：计划级斩杀判断（lessons.js 的 faceDamageInPlan / planIsLethal）会不会漏算卡牌直伤。
//
// 为什么单独验：这两个函数是「漏杀」触发器的豁免闸门。它们低估时，LLM 明明用直伤卡
// 打死了对手，却会被判成「漏掉更优动作」——于是挖出一条错误的经验。
// 修之前它们只看 ATTACK 的攻击力，卡牌直伤完全不进账。

import { loadCards } from '../src/knowledge/cards.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';
import { buildCandidates } from '../src/decide/heuristic.js';
import { faceDamageInPlan, planIsLethal } from '../src/memory/lessons.js';

let pass = 0;
let fail = 0;
const check = (label, got, want) => {
  const ok = got === want;
  if (ok) pass += 1;
  else fail += 1;
  console.log(`  ${ok ? '✓' : '✗'} ${label}：${JSON.stringify(got)}${ok ? '' : ` （期望 ${JSON.stringify(want)}）`}`);
};

const lib = loadCards();
const faceCard = lib.cards.find(
  (c) => (c.effects?.onPlay?.damage ?? []).some((d) => d.to === 'enemyLeader'),
);
const boardCard = lib.cards.find(
  (c) => (c.effects?.onPlay?.damage ?? []).some((d) => d.to === 'enemyFollowerAll'),
);
if (!faceCard || !boardCard) {
  console.error('卡库里找不到需要的样例卡，探针失效');
  process.exit(1);
}

const toHand = (c) => ({ cardId: c.id, name: c.name, type: 'spell', cost: c.cost, effects: c.effects });
const faceAmount = faceCard.effects.onPlay.damage.find((d) => d.to === 'enemyLeader').amount;

console.log('\n[1] 纯攻击计划');
{
  const state = {
    me: { health: 20, board: [{ attack: 3, health: 3 }, { attack: 3, health: 3 }], hand: [] },
    opponent: { health: 10, board: [] },
  };
  const cands = [
    { id: 'A1', action: { type: 'ATTACK', attackerIndex: 0, targetKind: 'LEADER' } },
    { id: 'A2', action: { type: 'ATTACK', attackerIndex: 1, targetKind: 'LEADER' } },
  ];
  check('两次 3 攻打脸', faceDamageInPlan(state, ['A1', 'A2'], cands), 6);
  check('6 < 10，未斩杀', planIsLethal(state, ['A1', 'A2'], cands), false);
}

console.log(`\n[2] 攻击 + 卡牌直伤（${faceCard.name}，打主战者 ${faceAmount}）`);
{
  const state = {
    me: {
      health: 20,
      board: [{ attack: 3, health: 3 }, { attack: 3, health: 3 }],
      hand: [toHand(faceCard)],
    },
    opponent: { health: 10, board: [] },
  };
  const cands = [
    { id: 'A1', action: { type: 'ATTACK', attackerIndex: 0, targetKind: 'LEADER' } },
    { id: 'A2', action: { type: 'ATTACK', attackerIndex: 1, targetKind: 'LEADER' } },
    { id: 'A3', action: { type: 'PLAY_CARD', handIndex: 0, cardId: faceCard.id } },
  ];
  check('6 攻 + 直伤应合计', faceDamageInPlan(state, ['A1', 'A2', 'A3'], cands), 6 + faceAmount);
  check(
    `合计 ${6 + faceAmount} >= 10，构成斩杀（修复前这里会误判 false）`,
    planIsLethal(state, ['A1', 'A2', 'A3'], cands),
    6 + faceAmount >= 10,
  );
}

console.log(`\n[3] 打随从的伤害不该进斩杀线（${boardCard.name}）`);
{
  const state = {
    me: { health: 20, board: [], hand: [toHand(boardCard)] },
    opponent: { health: 10, board: [{ attack: 1, health: 1 }] },
  };
  const cands = [{ id: 'A1', action: { type: 'PLAY_CARD', handIndex: 0, cardId: boardCard.id } }];
  check('打随从的卡不进主战者伤害', faceDamageInPlan(state, ['A1'], cands), 0);
  check('因此不构成斩杀', planIsLethal(state, ['A1'], cands), false);
}

console.log('\n[4] 老日志没有 effects 字段时安全退化');
{
  const state = {
    me: { health: 20, board: [{ attack: 4, health: 4 }], hand: [{ cardId: 'x', type: 'spell', cost: 1 }] },
    opponent: { health: 10, board: [] },
  };
  const cands = [
    { id: 'A1', action: { type: 'ATTACK', attackerIndex: 0, targetKind: 'LEADER' } },
    { id: 'A2', action: { type: 'PLAY_CARD', handIndex: 0, cardId: 'x' } },
  ];
  check('无 effects ⇒ 只算攻击，不抛错', faceDamageInPlan(state, ['A1', 'A2'], cands), 4);
}

console.log('\n[5] 真引擎手牌必须把 effects 透给决策层（否则上面修的全是空转）');
{
  const ruleset = await loadRuleset();
  const decks = loadDecks();
  const byId = new Map(lib.cards.map((c) => [String(c.id), c]));
  const byClass = new Map();
  for (const d of decks.decks) if (!byClass.has(d.class)) byClass.set(d.class, d);
  const pool = [...byClass.values()];

  let declared = 0;
  let withKey = 0;
  for (let i = 0; i < 3; i += 1) {
    const ad = createMockAdapter({
      ruleset,
      cards: lib,
      decks: [pool[i * 2], pool[i * 2 + 1]],
      seed: i,
      gameId: `probe-lethal-${i}`,
      maxTurns: 12,
    });
    let guard = 0;
    while (!ad.isOver() && guard < 200) {
      guard += 1;
      const st = await ad.readState();
      for (const c of st.me?.hand ?? []) {
        if (!byId.get(String(c.cardId))?.effects) continue;
        declared += 1;
        if (Object.hasOwn(c, 'effects')) withKey += 1;
      }
      const cands = buildCandidates(st, ruleset);
      if (!cands.length) break;
      await ad.doAction((cands.find((x) => x.action.type !== 'END_TURN') ?? cands[0]).action);
    }
  }
  console.log(`  引擎里出现的有声明手牌 ${declared} 张，带 effects ${withKey} 张`);
  check('有声明的手牌必须带 effects（toHandCard 的回归哨兵）', declared > 0 && withKey === declared, true);
}

console.log(`\n${'='.repeat(48)}`);
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
if (fail > 0) process.exit(1);
