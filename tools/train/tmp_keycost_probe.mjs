// 探针：明越花（10534120，10 费 + 魔力增幅每张法术 -1）在这套牌里到底能不能打出来。
//
// 关注三件事：
//   1. `st.me.hand` 里能不能看到手牌实体（Φ 的 keyInHand/keyReady 依赖它）；
//   2. 手牌实体上有没有 `counters.spellboost` 在累加；
//   3. 明越花的当前 `cost` 有没有随法术张数下降。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { KEYWORD_VALUE } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { phiVector } from '../../src/decide/phi-vector.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 63));
const OPP = Number(arg('opp-deck', 0));
const BASE = Number(arg('seed', 20260101));
const MAXT = Number(arg('max-turns', 40));
const KEY = String(arg('key', '10534120'));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const heurOpts = { keywords: KEYWORD_VALUE };
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', heurOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

console.log('keyCards =', JSON.stringify(KC));

const env = new VectorEnv({
  ruleset,
  cards,
  deckPool: [deck, oppDeck],
  cardIdx,
  numEnvs: 1,
  seed: BASE,
  maxTurns: MAXT,
  deckMode: 'vsPool',
  opponentDecider: heurDecide,
});
await env.observe();
let over = null;
for (let steps = 0; steps < 5000; steps += 1) {
  const st = env.stateAt[0];
  const acts = env.actions[0];
  if (!st || !Array.isArray(acts) || acts.length === 0) break;
  const hand = Array.isArray(st.me?.hand) ? st.me.hand : null;
  const v = phiVector(st, { weights: W, keyCards: KC });
  const keyRow = hand ? hand.filter((c) => String(c?.cardId ?? c?.id ?? '') === KEY) : [];
  const handStr = hand
    ? hand.map((c) => {
      const cs = c?.counters?.spellboost;
      const base = `${c?.name ?? c?.cardId}:${c?.cost}${c?.originalCost != null ? `/${c.originalCost}` : ''}`;
      return cs != null ? `${base}#sb${cs}` : base;
    }).join(' ')
    : '(no hand)';
  console.log(
    `t${String(st.turn).padStart(2)} ${st.activePlayer === 'me' ? '我' : '敌'}`
    + ` PP${st.me?.resource ?? '?'}/${st.me?.maxResource}`
    + ` keyInHand=${v[29]} keyReady=${v[30]}`
    + ` | 手[${handStr}]`,
  );
  if (keyRow.length) console.log('     KEY =>', JSON.stringify(keyRow.map((c) => ({ cost: c.cost, orig: c.originalCost, counters: c.counters }))));
  const picked = heurDecide(st);
  let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
  const endIdx = acts.findIndex((x) => x?.type === 'END_TURN');
  if (a < 0) a = endIdx >= 0 ? endIdx : acts.length - 1;
  const res = await env.step([a]);
  over = res.termReason[0];
  await env.observe();
  if (over !== null) break;
}
console.log('winner =', String(over));
