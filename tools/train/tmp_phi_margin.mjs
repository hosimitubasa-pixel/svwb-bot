// 量出 V 表对「一只我方随从 / 一只敌方随从」的边际贡献，判断交换在 V 眼里是赚是亏。
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { learnedPhiValue, loadPhiModel } from '../../src/decide/phi-learned.js';
import { VALUE, KEYWORD_VALUE } from '../../src/decide/heuristic.js';
import { PHI_VECTOR_NAMES } from '../../src/decide/phi-vector.js';

await loadRuleset('svwb');
const PHI = loadPhiModel('data/phi-learned-d130-pw.json');
const keyCards = ['10714120', '10814110', '10914110'];
const weights = VALUE;

let uid = 0;
const unit = (cardId, name, atk, hp, grants = [], keywords = []) => ({
  uid: `u${++uid}`, cardId, name, attack: atk, health: hp, maxHealth: hp,
  canAttack: true, hasAttackedThisTurn: false, grants, keywords,
});
const fairy = () => unit('90011110', '妖精', 1, 1, ['rush'], ['突进']);

function st(myBoard, oppBoard) {
  return {
    gameId: 'p', turn: 3, activePlayer: 'me', mySeat: 'first', events: [], playedByOpponent: [],
    me: {
      name: 'me', heroClass: '精灵', health: 20, resource: 2, maxResource: 2,
      deckCount: 30, handCount: 0, hand: [], board: myBoard,
    },
    opponent: {
      name: 'opp', heroClass: '精灵', health: 20, resource: 2, maxResource: 2,
      deckCount: 30, handCount: 0, hand: null, board: oppBoard,
    },
  };
}
const V = (s) => learnedPhiValue(s, { weights, keyCards }, PHI);

const base = V(st([], []));
console.log('基准（双方空场）V =', base.toFixed(6));
console.log('\n--- 边际贡献（相对空场） ---');
const cases = [
  ['我 1 只 1/1 妖精', [fairy()], []],
  ['我 2 只 1/1 妖精', [fairy(), fairy()], []],
  ['我 3 只 1/1 妖精', [fairy(), fairy(), fairy()], []],
  ['敌 1 只 2/2', [], [unit('t22', '测试2/2', 2, 2)]],
  ['敌 1 只 3/3', [], [unit('t33', '测试3/3', 3, 3)]],
  ['我1妖 + 敌1只3/3', [fairy()], [unit('t33', '测试3/3', 3, 3)]],
  ['我2妖 + 敌1只3/3', [fairy(), fairy()], [unit('t33', '测试3/3', 3, 3)]],
];
for (const [label, mine, opp] of cases) {
  const v = V(st(mine, opp));
  console.log(`  ${label.padEnd(22)} V=${v.toFixed(4).padStart(10)}  Δ=${(v - base).toFixed(4).padStart(9)}`);
}

console.log('\n--- 单只边际（逐项拆解，验证是哪些系数在起作用） ---');
const a = PHI.a;
const idx = (n) => PHI_VECTOR_NAMES.indexOf(n);
const perMy = 2.0 * a[idx('w.myBoard')] + 1 * a[idx('x.myBoardAtk')] + 1 * a[idx('x.myBoardHp')] + 1 * a[idx('x.myBoardCount')];
const perOpp33 = 6.0 * 0.9 * a[idx('w.oppBoard')] + 3 * a[idx('x.oppBoardAtk')] + 3 * a[idx('x.oppBoardHp')] + 1 * a[idx('x.oppBoardCount')];
const perOpp22 = 4.0 * 0.9 * a[idx('w.oppBoard')] + 2 * a[idx('x.oppBoardAtk')] + 2 * a[idx('x.oppBoardHp')] + 1 * a[idx('x.oppBoardCount')];
console.log(`  我方 1/1 妖精一只        = ${perMy.toFixed(4)}`);
console.log(`  敌方 3/3 一只            = ${perOpp33.toFixed(4)}`);
console.log(`  敌方 2/2 一只            = ${perOpp22.toFixed(4)}`);
console.log('\n  拆解：');
for (const n of ['w.myBoard', 'x.myBoardAtk', 'x.myBoardHp', 'x.myBoardCount']) {
  console.log(`    ${n.padEnd(16)} a=${a[idx(n)].toFixed(6).padStart(11)}`);
}
for (const n of ['w.oppBoard', 'x.oppBoardAtk', 'x.oppBoardHp', 'x.oppBoardCount']) {
  console.log(`    ${n.padEnd(16)} a=${a[idx(n)].toFixed(6).padStart(11)}`);
}

console.log('\n--- 「1 只妖精换掉 1 只 3/3」在 V 眼里 ---');
console.log(`  ΔV = -perMy - perOpp33 = ${(-perMy - perOpp33).toFixed(4)}`);
console.log('  正数=赚，负数=亏');

console.log('\n--- 反解：要让「1妖换3/3」变中性，x.oppBoardAtk 系数要调到多少 ---');
const target = -perMy; // 换完后 V 变化应为 0 ⇒ -perMy - perOpp33_new = 0
const rest = 6.0 * 0.9 * a[idx('w.oppBoard')] + 3 * a[idx('x.oppBoardHp')] + 1 * a[idx('x.oppBoardCount')];
const needPerOpp = target;
const needCoeff = (needPerOpp - rest) / 3;
console.log(`  当前 x.oppBoardAtk = ${a[idx('x.oppBoardAtk')].toFixed(6)}`);
console.log(`  中性所需           = ${needCoeff.toFixed(6)}  (α = ${(needCoeff / a[idx('x.oppBoardAtk')]).toFixed(4)})`);

// ============================================================
// 手牌伤害能不能被 V 看见？如果「手牌越多 V 越低」，
// 那 V 从结构上就不可能学出「手里有伤害 ⇒ 该打脸抢斩杀」。
// ============================================================
console.log('\n=== 手牌对 V 的影响 ===');
const dmgCard = (id, name, cost, dmg) => ({
  cardId: id, name, cost, type: 'spell', attack: 0, health: 0,
  keywords: [], keywordValues: [], text: `对对手的主战者造成${dmg}点伤害。`,
});
function stHand(nHand) {
  const hand = Array.from({ length: nHand }, (_, i) => dmgCard(`dmg${i}`, '测试直伤', 2, 3));
  const s = st([], []);
  s.me.hand = hand;
  s.me.handCount = hand.length;
  return s;
}
for (const n of [0, 1, 2, 3]) {
  const v = V(stHand(n));
  console.log(`  手牌 ${n} 张直伤(每张3点)  V=${v.toFixed(4).padStart(10)}  Δ=${(v - base).toFixed(4).padStart(9)}`);
}
console.log('  w.hand  系数 =', a[idx('w.hand')].toFixed(6), '(0 = handValue 完全不参与)');
console.log('  x.myHandCount 系数 =', a[idx('x.myHandCount')].toFixed(6));
console.log('\n  Φ 里与「手上伤害 / 下回合斩杀」相关的维度：');
for (const n of PHI_VECTOR_NAMES) {
  if (/hand|key|burst|lethal|dmg|damage/i.test(n)) console.log(`    ${n}`);
}

