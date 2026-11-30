// 一次性探针：验证 `enumerateTurnEnds` 是否把「到叶端的动作序列」当第二参传给 valueFn。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { buildDeployOpts, pickDeployAction, loadDeployModel } from '../../src/decide/deploy.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { makeTeLeaf, makeTeOpts } from './te-defaults.mjs';
import { makeComboNeedOf } from '../../src/decide/combo-gate.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[142];
const oppDeck = lib.decks[39];
const needOf = makeComboNeedOf(cards);
const model = (() => { try { return loadDeployModel(142).model; } catch { return null; } })();
const opts = buildDeployOpts(deck, model);

let sawPath = 0;
let sawUndefined = 0;
let maxPlays = 0;
let firedAt = 0;
const orig = makeTeLeaf(opts.valueFn, { comboGateW: 0, comboNeedOf: needOf });
const probe = (s, path) => {
  if (Array.isArray(path)) {
    sawPath += 1;
    const plays = path.filter((a) => a?.type === 'PLAY_CARD').length;
    if (plays > maxPlays) maxPlays = plays;
    let n = 0;
    for (const a of path) {
      if (a?.type !== 'PLAY_CARD') continue;
      n += 1;
      const need = needOf(a.cardId);
      if (need && n >= need) firedAt += 1;
    }
  } else sawUndefined += 1;
  return orig.valueFn(s, path);
};

const oppOpts = { weights: resolvePhi(oppDeck), phi: resolvePhi(oppDeck) };
const oppDecide = (st) => { const r = pickDeployAction(st, ruleset, oppOpts); return r?.action ?? r; };

const env = new VectorEnv({
  ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed: 20260201,
  maxTurns: 40, deckMode: 'vsPool', seatMode: 'alternate', opponentDecider: oppDecide,
});

await env.observe();
for (let step = 0; step < 4000; step += 1) {
  const st = env.stateAt[0];
  const acts = env.actions[0];
  if (!st || !Array.isArray(acts) || acts.length === 0) { await env.observe(); continue; }
  orig.refresh(st);
  const teOpts = makeTeOpts(probe, { nodeCap: 20000, drawCap: 2, oppBoardAtkPenalty: 0 });
  const r = enumerateTurnEnds(st, ruleset, teOpts);
  let a;
  if (r.exact && r.index != null && acts[r.index]) a = r.index;
  else {
    a = acts.findIndex((x) => x?.type === 'END_TURN');
    if (a < 0) a = acts.length - 1;
  }
  const res = await env.step([a]);
  if (res.termReason[0] !== null) break;
  await env.observe();
}

console.log(`valueFn 收到 path 次数 = ${sawPath}｜收到 undefined 次数 = ${sawUndefined}`);
console.log(`单个叶端最多 PLAY_CARD 张数 = ${maxPlays}`);
console.log(`全树「门槛触发」累计计数 = ${firedAt}`);
console.log(sawPath > 0 ? '✅ turn-ends 已把 path 传下来' : '❌ path 没传下来');
