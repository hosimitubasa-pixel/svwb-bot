// 功能验证：莫埃尔（10811130）打出后，手牌/牌库的变化是否符合修正后的卡面。
//
// 修正前 effects = {onPlay:{draw:1}}            ⇒ 打出后 手牌净 0、牌库 −1
// 修正后 effects = {onPlay:{returnHandToDeck:1, draw:1}} ⇒ 打出后 手牌净 −1、牌库 0
//
// 判据（相对「打出前」）：
//   修前：Δhand = 0,  Δdeck = −1
//   修后：Δhand = −1, Δdeck = 0
// 只要看到 Δhand = −1 / Δdeck = 0，就证明 returnHandToDeck 真的被引擎结算了。
//
// 用法：node tools/train/tmp_verify_morel.mjs
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { KEYWORD_VALUE } from '../../src/decide/heuristic.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[130];
const oppDeck = lib.decks[0];
const W = resolvePhi(deck);

const MOEL = '10811130';
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

let found = 0;
for (let g = 0; g < 40 && found < 3; g += 1) {
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx,
    numEnvs: 1, seed: (20260201 + g) >>> 0, maxTurns: 40,
    deckMode: 'vsPool', opponentDecider: heurDecide,
  });
  await env.observe();
  for (let guard = 0; guard < 6000; guard += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0] ?? [];
    if (!st || !acts.length) break;
    let idx = -1;
    if (st.activePlayer === 'me') {
      // 只在「手里有莫埃尔 + 至少 3 张其它牌」时测试，保证 returnHand 有牌可返回
      const mi = acts.findIndex((x) => x?.type === 'PLAY_CARD'
        && String(x.cardId ?? x.card?.id ?? '') === MOEL);
      const handLen = st.me.hand.length;
      if (mi >= 0 && handLen >= 4) {
        const bH = st.me.handCount ?? st.me.hand.length;
        const bD = st.me.deckCount;
        const r = await env.step([mi]);
        await env.observe();
        const st2 = env.stateAt[0];
        if (st2) {
          const aH = st2.me.handCount ?? st2.me.hand.length;
          const aD = st2.me.deckCount;
          const dh = aH - bH; const dd = aD - bD;
          const verdict = (dh === -1 && dd === 0) ? '✅ 修后行为（returnHandToDeck 生效）'
            : (dh === 0 && dd === -1) ? '❌ 仍是修前行为（只抽不返回）'
              : `? 非预期 Δhand=${dh} Δdeck=${dd}`;
          console.log(`seed ${20260201 + g} t${st.turn}  PP ${st.me.resource}/${st.me.maxResource}`);
          console.log(`  手牌 ${bH} → ${aH}  (Δ${dh})   牌库 ${bD} → ${aD}  (Δ${dd})`);
          console.log(`  ${verdict}\n`);
          found += 1;
        }
        if (r?.termReason?.[0] != null) break;
        continue;
      }
    }
    idx = ((res, s) => {
      if (s.activePlayer !== 'me') return res;
      const w = heurDecide(s);
      const k = res.findIndex((x) => JSON.stringify(x) === JSON.stringify(w));
      return k >= 0 ? k : (res.findIndex((x) => x?.type === 'END_TURN') ?? 0);
    })(acts, st);
    const res = await env.step([Math.max(0, idx)]);
    if (res?.termReason?.[0] != null) break;
    await env.observe();
  }
}
console.log(`共测到 ${found} 次莫埃尔打出。`);
