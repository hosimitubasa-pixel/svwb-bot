// 普查：一场对局里到底有哪些随从被进化、它们进化后能不能打脸。
// 目的：判断「进化授予的 rush 从 grants 挪到 tempGrants」到底影响了哪些单位。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { KEYWORD_VALUE, scoreAction } from '../../src/decide/heuristic.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : d;
};
const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[Number(arg('deck', 130))];
const oppDeck = lib.decks[Number(arg('opp-deck', 11))];
const SEEDS = Number(arg('seeds', 8));
const GAMES = Number(arg('games', 20));

const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const made = new Set();
const attackedFace = { me: 0, opp: 0 };
const counts = { evolve: 0, superEvolve: 0, attackUnit: 0, attackFace: 0, decisions: 0 };
for (let g = 0; g < GAMES; g += 1) {
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx,
    numEnvs: 1, seed: (20260101 + g) >>> 0, maxTurns: 40,
    deckMode: 'vsPool', opponentDecider: heurDecide,
  });
  await env.observe();
  for (let step = 0; step < 4000; step += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0] ?? [];
    if (!st || !acts.length) break;
    for (const side of ['me', 'opp']) {
      for (const u of st[side]?.board ?? []) {
        if (!u?.evolved) continue;
        const g2 = Array.isArray(u.grants) ? u.grants : [];
        const kws = Array.isArray(u.keywords) ? u.keywords : [];
        const innateRush = kws.includes('突进') || kws.includes('疾驰');
        made.add(`${side} ${u.cardId} innateRush=${innateRush} kws=${kws.join('/')}`);
      }
    }
    if (st.activePlayer !== 'me') break;
    const want = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
    const wa = want.actions[argmaxIndex(want.scores)];
    let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(wa));
    if (a < 0) { const e = acts.findIndex((x) => x?.type === 'END_TURN'); a = e >= 0 ? e : acts.length - 1; }
    const chosen = acts[a];
    counts.decisions += 1;
    if (chosen?.type === 'ATTACK' && chosen.targetKind === 'LEADER') { attackedFace.me += 1; counts.attackFace += 1; }
    if (chosen?.type === 'ATTACK' && chosen.targetKind === 'UNIT') counts.attackUnit += 1;
    if (String(chosen?.type ?? '').includes('EVOLVE')) {
      if (String(chosen?.type).includes('SUPER')) counts.superEvolve += 1;
      else counts.evolve += 1;
    }
    const res = await env.step([a]);
    if (res?.termReason?.[0] != null) break;
    await env.observe();
  }
}
console.log(`=== 进化过的单位（${GAMES} 局，去重）===`);
for (const k of [...made].sort()) console.log(`  ${k}`);
console.log(`我方打脸次数合计：${attackedFace.me}`);
console.log(`动作计数：${JSON.stringify(counts)}`);
