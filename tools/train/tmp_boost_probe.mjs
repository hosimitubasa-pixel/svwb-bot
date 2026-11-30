// 验证 deck 63 的 phi.boostWeight=0.5 真的让 Φ 的 w.boost 维活了。
// 过去的症状：boostWeight 默认 0 ⇒ w.boost 恒 0（死维），打法术攒【魔力增幅】
// 在任何 Φ 评估里都是净亏（手牌少一张、PP 少一点、场面不变）。
import { readFileSync } from 'node:fs';
import { phiVector, PHI_VECTOR_NAMES, phiVectorScore, PHI_VECTOR_IDX } from '../../src/decide/phi-vector.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { positionValue } from '../../src/decide/heuristic.js';
import { loadCards } from '../../src/knowledge/cards.js';

// 必须先 loadCards()：`effectiveCost` 走 effectsOf(card) → CARD_EFFECTS 表，
// 不注册就查不到 明越花 的 `cost:[{counter:'spellboost',times:-1}]`，
// 减费会被静默当成 0 项 ⇒ 探针自己失真（第一版就是这么错的）。
loadCards();

const DECK = 'E:/dswork/cardbot/data/decks/svwb-巫师-16.json';
const deck = JSON.parse(readFileSync(DECK, 'utf8'));
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);

console.log(`phi 覆盖 = ${JSON.stringify(deck.phi)}`);
console.log(`resolvePhi.boostWeight = ${W.boostWeight}  sigilWeight = ${W.sigilWeight}`);
console.log(`keyCards = ${KC.join(',')}`);

function mkState(sb) {
  const hand = [
    { cardId: 10534120, cost: 10, originalCost: 10, counters: { spellboost: sb } },
    { cardId: 10833110, cost: 3, originalCost: 3, counters: {} },
  ];
  return {
    turn: 6,
    me: {
      health: 18, maxHealth: 20, resource: 5, maxResource: 6, epRemaining: 2, sepRemaining: 0,
      deckCount: 24, handCount: hand.length, hand,
      board: [{ cardId: 10732110, atk: 4, health: 2, maxHealth: 2 }],
      amulets: [{ cardId: 10031210, counters: { stack: 1 } }],
      earthRiteFired: 0,
    },
    opponent: {
      health: 20, maxHealth: 20, deckCount: 25, handCount: 4,
      board: [{ cardId: 10732310, atk: 2, health: 2, maxHealth: 2 }],
      amulets: [],
    },
  };
}

const iBoost = PHI_VECTOR_IDX['w.boost'];
console.log(`w.boost 维索引 = ${iBoost} (${PHI_VECTOR_NAMES[iBoost]})`);
for (const sb of [0, 1, 3, 10]) {
  const s = mkState(sb);
  const v = phiVector(s, { weights: W, keyCards: KC });
  const pv = positionValue(s, { weights: W });
  const sc = phiVectorScore(v);
  console.log(
    `sb=${String(sb).padStart(2)}  w.boost=${v[iBoost].toFixed(3)}  ` +
      `keyInHand=${v[PHI_VECTOR_IDX['x.keyInHand']]} keyReady=${v[PHI_VECTOR_IDX['x.keyReady']]}  ` +
      `A段和=${sc.toFixed(3)} positionValue=${pv.toFixed(3)} ${Math.abs(sc - pv) < 1e-4 ? 'OK' : '❌不一致'}`,
  );
}
