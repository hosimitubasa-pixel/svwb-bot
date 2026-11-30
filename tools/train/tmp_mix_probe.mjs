// 定位「策略整回合空过」的元凶：把 mix 分数（Φ + λV）拆开，看「我方上场」到底加分还是减分。
//
// 症状（logs/tmp_log_deck0_newphi.txt）：t10–t13 连续 4 回合 PP10/10、手牌 7–9 张、
// 场面空，策略仍然选 END_TURN。这不是枚举漏动作（候选 19–22 个），是打分偏好空场。
import { readFileSync } from 'node:fs';
import { phiVector, PHI_VECTOR_NAMES, PHI_VECTOR_IDX } from '../../src/decide/phi-vector.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { positionValue } from '../../src/decide/heuristic.js';
import { learnedPhiValue } from '../../src/decide/phi-learned.js';
import { loadCards } from '../../src/knowledge/cards.js';

loadCards();

const DECK = 'E:/dswork/cardbot/data/decks/svwb-巫师-16.json';
const deck = JSON.parse(readFileSync(DECK, 'utf8'));
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);

function mkState({ board = [], pp = 8, handSize = 4 }) {
  const hand = [
    { cardId: 10732110, cost: 3, originalCost: 3, atk: 4, health: 2, counters: {} },
    { cardId: 10731120, cost: 2, originalCost: 2, atk: 2, health: 2, counters: {} },
    { cardId: 10031210, cost: 2, originalCost: 2, counters: { spellboost: 2 } },
    { cardId: 11032110, cost: 3, originalCost: 3, atk: 2, health: 3, counters: {} },
  ].slice(0, handSize);
  return {
    turn: 8,
    me: {
      health: 11, maxHealth: 20, resource: pp, maxResource: 8, epRemaining: 2, sepRemaining: 0,
      deckCount: 20, handCount: hand.length, hand, board, amulets: [], earthRiteFired: 0,
    },
    opponent: {
      health: 18, maxHealth: 20, deckCount: 22, handCount: 4,
      board: [
        { cardId: 1, atk: 4, health: 4, maxHealth: 4 },
        { cardId: 2, atk: 5, health: 5, maxHealth: 5 },
      ],
      amulets: [],
    },
  };
}

const CASES = [
  ['空场 PP8（现状：END_TURN 后的局面）', { board: [], pp: 8 }],
  ['1 只 4/2 PP8', { board: [{ cardId: 10732110, atk: 4, health: 2, maxHealth: 2 }], pp: 8 }],
  ['1 只 4/2 PP5（打出用了 3 费）', { board: [{ cardId: 10732110, atk: 4, health: 2, maxHealth: 2 }], pp: 5 }],
  ['2 只（4/2 + 2/2）PP3', { board: [
    { cardId: 10732110, atk: 4, health: 2, maxHealth: 2 },
    { cardId: 10731120, atk: 2, health: 2, maxHealth: 2 },
  ], pp: 3 }],
];

const rows = [];
for (const [name, cfg] of CASES) {
  const st = mkState(cfg);
  const phi = positionValue(st, { weights: W });
  const v = Number(learnedPhiValue(st, { weights: W, keyCards: KC }, null));
  const vv = phiVector(st, { weights: W, keyCards: KC });
  const mine = vv[PHI_VECTOR_IDX['w.myBoard']];
  const oppA = vv[PHI_VECTOR_IDX['x.oppBoardAtk']];
  rows.push({ name, phi, v, mix: phi + v, mine, oppA });
}

console.log(`Φ = ${JSON.stringify(deck.phi)}  keyCards=${KC.join(',')}`);
console.log('名称                                 Φ        V       mix=Φ+V   w.myBoard  oppBoardAtk');
for (const r of rows) {
  console.log(
    `${r.name.padEnd(34)} ${r.phi.toFixed(2).padStart(8)} ${r.v.toFixed(2).padStart(8)} ` +
      `${r.mix.toFixed(2).padStart(9)} ${r.mine.toFixed(2).padStart(10)} ${r.oppA.toFixed(2).padStart(12)}`,
  );
}

// V 表里这两个特征的系数符号：负 ⇒ V 认为「我方场面越大越差」，与 Φ 的定价直接对冲。
const model = JSON.parse(readFileSync('E:/dswork/cardbot/data/phi-learned-d63new-pw.json', 'utf8'));
const wAt = (n) => Number(model.w?.[PHI_VECTOR_IDX[n]] ?? model.w?.[n] ?? 0);
console.log(
  `\nV 表系数：w.myBoard=${wAt('w.myBoard').toFixed(3)}  w.oppBoard=${wAt('w.oppBoard').toFixed(3)}  ` +
    `x.myBoardAtk=${wAt('x.myBoardAtk').toFixed(3)}  x.myBoardCount=${wAt('x.myBoardCount').toFixed(3)}`,
);
const empty = rows[0];
const one = rows[1];
console.log(
  `\n判决：空场(${empty.mix.toFixed(2)}) vs 1只4/2(${one.mix.toFixed(2)}) ⇒ ` +
    `${one.mix > empty.mix ? '上场更优 ✓' : `空场更优 ❌（差 ${(empty.mix - one.mix).toFixed(2)} 分，这就是空过的原因）`}`,
);
