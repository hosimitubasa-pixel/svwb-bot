// 验证：进化授予的【突进】是不是被写成了**永久** grants，
// 导致进化过的随从在后续回合仍然 canHitLeader=false（真实规则下下回合就能打脸）。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { canHitLeader } from '../../src/core/legality.js';
import { KEYWORD_VALUE, scoreAction } from '../../src/decide/heuristic.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : d;
};
const BASE = Number(arg('seed', 20307615));
const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[Number(arg('deck', 130))];
const oppDeck = lib.decks[Number(arg('opp-deck', 11))];

const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const env = new VectorEnv({
  ruleset, cards, deckPool: [deck, oppDeck], cardIdx,
  numEnvs: 1, seed: BASE >>> 0, maxTurns: 40, deckMode: 'vsPool', opponentDecider: heurDecide,
});
await env.observe();

const nameOf = (u) => `${u?.cardId ?? '?'}(${u?.attack}/${u?.health})`;
const SIDE = String(arg('side', 'me'));
let reported = 0;
for (let step = 0; step < 3000 && reported < 12; step += 1) {
  const st = env.stateAt[0];
  const acts = env.actions[0] ?? [];
  if (!st || !acts.length || !st.activePlayer || st.activePlayer !== 'me') break;
  // 看指定一侧进化过的随从（不过滤 rush：要找的正是「进化后 grants 里没有 rush」的样本）
  for (const u of st[SIDE]?.board ?? []) {
    if (!u?.evolved) continue;
    const g = Array.isArray(u.grants) ? u.grants : [];
    const tg = Array.isArray(u.tempGrants) ? u.tempGrants : [];
    const kws = Array.isArray(u.keywords) ? u.keywords : [];
    console.log(
      `t${st.turn} ${nameOf(u)} evolved=${u.evolved} canAttack=${u.canAttack}`
      + ` grants=[${g.join(',')}] tempGrants=[${tg.join(',')}]`
      + ` keywords=[${kws.join(',')}]`
      + ` canHitFace=${canHitLeader({ ...u, canAttack: true })}`,
    );
    reported += 1;
    break;
  }
  const want = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  const wa = want.actions[argmaxIndex(want.scores)];
  let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(wa));
  if (a < 0) { const e = acts.findIndex((x) => x?.type === 'END_TURN'); a = e >= 0 ? e : acts.length - 1; }
  const res = await env.step([a]);
  if (res?.termReason?.[0] != null) { console.log(`对局结束：${res.termReason[0]}`); break; }
  await env.observe();
}
if (!reported) console.log('这局没抓到进化过的随从');
