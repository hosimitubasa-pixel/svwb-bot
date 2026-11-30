// 单局探针：deck 63 vs 指定对手卡组，逐步打印双方资源/血量/场面。
// 目的：定位「异卡组对位胜率异常低」是策略问题还是模拟器机制问题。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { TUNED_VALUE } from '../../src/decide/heuristic.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 63));
const OPP = Number(arg('opp-deck', 3));
const SEED = Number(arg('seed', 20260101));
const MAXT = Number(arg('max-turns', 40));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const WEIGHTS = { ...TUNED_VALUE, sigilWeight: 1.5 };
const opts = { weights: WEIGHTS, phi: resolvePhi(deck) };

const mk = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', opts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const env = new VectorEnv({
  ruleset,
  cards,
  deckPool: [deck, oppDeck],
  cardIdx,
  numEnvs: 1,
  seed: SEED,
  maxTurns: MAXT,
  deckMode: 'vsPool',
  seatMode: 'alternate',
  opponentDecider: mk,
});

await env.observe();
const st0 = env.stateAt[0];
console.log(`start: 我 HP ${st0.me.health} 敌 HP ${st0.opponent.health}`);
let step = 0;
for (; step < 4000; step += 1) {
  const st = env.stateAt[0];
  const acts = env.actions[0];
  if (!st || !Array.isArray(acts) || acts.length === 0) break;
  const picked = mk(st);
  let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
  const endIdx = acts.findIndex((x) => x?.type === 'END_TURN');
  if (a < 0) a = endIdx >= 0 ? endIdx : acts.length - 1;
  const nm = (x) => `${x?.type ?? '?'}${x?.cardId != null ? ':' + x.cardId : ''}${x?.name ? '(' + x.name + ')' : ''}${x?.uid != null ? '@' + x.uid : ''}`;
  console.log(
    `step${String(step).padStart(2)} t${st.turn} 我HP${st.me.health} 敌HP${st.opponent.health} 费${st.me.maxResource} -> ${nm(acts[a])} (候选${acts.length})`,
  );
  const res = await env.step([a]);
  const t = res.termReason[0];
  await env.observe();
  const stN = env.stateAt[0];
  if (stN) console.log(`      -> 我HP${stN.me.health} 敌HP${stN.opponent.health} 敌场${stN.opponent.board?.length ?? 0} 敌费${stN.opponent.maxResource}`);
  if (t !== null) {
    console.log(`\n结果：${t}  步数 ${step + 1}`);
    const r = env.envs[0]?.result?.();
    console.log('reason:', JSON.stringify({ winner: r?.winner, reason: r?.reason, turns: r?.turns, rejects: r?.rejects }));
    console.log('对手出牌:', JSON.stringify(env.envs[0]?.playedByOpponent ?? 'n/a'));
    break;
  }
}
