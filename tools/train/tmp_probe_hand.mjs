// 探针：dump 手牌对象的全部字段，确认「是否被 buff 过」有没有可判定的信息。
//
// 用法：
//   node tools/train/tmp_probe_hand.mjs --deck 130 --opp-deck 11 --seed 20260101
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : d;
};
const MAIN = Number(arg('deck', 130));
const OPP = Number(arg('opp-deck', 11));
const SEED = Number(arg('seed', 20260101));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];

const env = new VectorEnv({
  ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed: SEED,
  maxTurns: 40, deckMode: 'vsPool',
});
await env.observe();
const st = env.stateAt[0];
console.log('ME hand:');
for (const c of st?.me?.hand ?? []) console.log(JSON.stringify(c, null, 2));
console.log('OPP hand:');
for (const c of st?.opponent?.hand ?? []) console.log(JSON.stringify(c, null, 2));
