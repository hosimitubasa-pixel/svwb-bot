// 引擎级开局探针：核对「不换牌 vs 换牌」两组**真实开局手牌**是否等价。
//
// 动机：`tmp_rngbias.mjs` 是纯洗牌统计，已证明两组开局统计等价；但 bench 上
// 「全换」比「不换牌」A7 掉 7pp、heur 掉 21pp，且在 3 个不同派生常数下都稳健。
// 若真实引擎的开局手牌也等价 ⇒ 掉分不可能来自手牌，只能来自牌库排列或引擎状态；
// 若不等价 ⇒ 说明换牌块（`mock-game.js` L3573-3590）与引擎其余部分没对齐。
//
// 用法：node tools/train/tmp_mullopen.mjs [--seeds 20260201,...] [--games 6]
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { makeMulligan } from '../../src/decide/mulligan.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MY = Number(arg('deck-index', 142));
const OPP = Number(arg('opp-deck', 39));
const GAMES = Number(arg('games', 6));
const SEEDS = String(arg('seeds', '20260201,20260202')).split(',').map(Number).filter(Number.isFinite);

const cardLib = await loadCards();
const { decks } = await loadDecks();
const ruleset = await loadRuleset();
const d1 = decks[MY];
const d2 = decks[OPP];

function run(seed, seat, mulligan) {
  const ad = createMockAdapter({ ruleset, cards: cardLib, decks: [d1, d2], seed, mySeat: seat, maxTurns: 40, mulligan });
  return { snap: ad.snapshot(), deck: ad.deckEntries('me') };
}

// 先摸一次字段名
const probe = run((((20260201 * 100003) + 0) >>> 0), 'first', null);
console.log('snapshot keys:', Object.keys(probe.snap));
console.log('me keys:', Object.keys(probe.snap.me ?? {}));
console.log('me.hand[0]:', JSON.stringify(probe.snap.me?.hand?.[0] ?? null).slice(0, 200));

const costOf = (c) => Number(c?.cost ?? 0) || 0;
const nameOf = (c) => c?.name ?? `#${c?.cardId}`;

const variants = [
  ['不换牌', null],
  ['全换', { keep: () => false }],
  ['user', { keep: makeMulligan('user').keep }],
];

const agg = new Map();
for (const [label, mull] of variants) {
  const rows = [];
  for (const S of SEEDS) {
    for (let k = 0; k < GAMES; k += 1) {
      const seed = ((S * 100003 + 0 * 7919 + k * 104729) >>> 0) >>> 0;
      // 座位按派生 seed 的 bit17（vec_env resolveSeat 同口径）
      const seat = ((seed >>> 17) & 1) === 0 ? 'first' : 'second';
      const snap = run(seed, seat, mull);
      const hand = snap.snap.me?.hand ?? [];
      const deckEntries = snap.deck;
      rows.push({
        hand: hand.map(nameOf),
        handCost: hand.map(costOf),
        c1: hand.filter((c) => costOf(c) <= 1).length,
        avg: hand.length ? hand.reduce((s, c) => s + costOf(c), 0) / hand.length : 0,
        deckCount: deckEntries.length,
        seat,
      });
    }
  }
  agg.set(label, rows);
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
console.log(`\n=== 真实引擎开局（${SEEDS.length} seed × ${GAMES} 局）===`);
console.log('口径      手牌数  1费均值  平均费用  牌库数');
for (const [label, rows] of agg) {
  console.log(`${label.padEnd(10)}${String(mean(rows.map((r) => r.hand.length))).padEnd(8)}${mean(rows.map((r) => r.c1)).toFixed(3).padEnd(9)}${mean(rows.map((r) => r.avg)).toFixed(3).padEnd(10)}${mean(rows.map((r) => r.deckCount)).toFixed(1)}`);
}
// 逐局对照前 3 局，直接看手牌是否相同
const base = agg.get('不换牌');
console.log('\n逐局手牌（前 3 局）：');
for (let i = 0; i < Math.min(3, base.length); i += 1) {
  console.log(` 局${i} seat=${base[i].seat}`);
  for (const [label, rows] of agg) console.log(`   ${label.padEnd(8)} ${rows[i].hand.join('、')}`);
}
