// 一次性探针：确认 A7 叶子里 `me.extraPp` 到底能不能看见后手额外 PP。
// 用 seatMode='split' + numEnvs=2 ⇒ env0 先手 / env1 后手，直接打 `stateAt[i].me.extraPp`。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { loadDeployModel, buildDeployOpts, pickDeployAction } from '../../src/decide/deploy.js';

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[142];
const oppDeck = lib.decks[39];
let model = null;
try {
  model = loadDeployModel(142).model;
} catch {
  model = null;
}
const deployOpts = buildDeployOpts(deck, model);

const env = new VectorEnv({
  ruleset,
  cards,
  deckPool: [deck, oppDeck],
  cardIdx,
  numEnvs: 2,
  seed: 20260201,
  maxTurns: 40,
  deckMode: 'vsPool',
  seatMode: 'split',
  opponentDecider: (st) => pickDeployAction(st, deployOpts),
});
await env.observe();

console.log('seats =', JSON.stringify(env.stateAt.map((s) => s?.mySeat)));

let guard = 0;
let seen = 0;
while (guard < 4000) {
  guard += 1;
  const acts0 = env.actions[0];
  const acts1 = env.actions[1];
  if (!Array.isArray(acts0) || !Array.isArray(acts1) || acts0.length === 0) break;
  for (const i of [0, 1]) {
    const s = env.stateAt[i];
    if (!s) continue;
    const ep = s.me?.extraPp;
    if (ep && seen < 12) {
      seen += 1;
      console.log(`env${i} seat=${s.mySeat} T${s.turn} pp=${s.me?.resource} extraPp=${JSON.stringify(ep)}`);
    }
  }
  const idx = [];
  for (const i of [0, 1]) {
    const a = env.actions[i];
    const e = a.findIndex((x) => x?.type === 'END_TURN');
    idx.push(e >= 0 ? e : a.length - 1);
  }
  await env.step(idx);
}
console.log('steps =', guard);
