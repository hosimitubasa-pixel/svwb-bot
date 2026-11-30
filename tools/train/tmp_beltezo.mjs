// Beltezo (10924120) play-rate probe: baseline vs playBias.
// Why: the "fool played 0.00/game" line in DIAGCNT is deck64/128-specific, and was
// misread as "Beltezo never gets played". This counts PLAY_CARD directly.
// Usage: node tools/train/tmp_beltezo.mjs [--games 18] [--deck 129] [--steps 12]
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { argmaxIndex } from '../../src/decide/search.js';
import { KEYWORD_VALUE } from '../../src/decide/heuristic.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : d;
};
const GAMES = Number(arg('games', 18)) || 18;
const SEED0 = Number(arg('seed', 88001)) || 88001;
const STEPS = Number(arg('steps', 12)) || 12;
const DI = Number(arg('deck', 129)) || 129;
const MAX_TURNS = Number(arg('max-turns', 40)) || 40;
const BELTEZO = '10924120';

const cardsDb = await loadCards();
const ruleset = await loadRuleset();
const deck = (await loadDecks()).decks[DI];
const W = resolvePhi(deck);
const nm = (id) => cardsDb.byId(String(id))?.name ?? `#${id}`;

const ARMS = [
  { tag: 'base', opts: {} },
  { tag: 'playBias40', opts: { playBias: 40, playBiasCards: [BELTEZO] } },
  { tag: 'playBias120', opts: { playBias: 120, playBiasCards: [BELTEZO] } },
];
const stat = {};
for (const a of ARMS) stat[a.tag] = { played: 0, inHand: 0, frames: 0, win: 0, games: 0 };

for (let gi = 0; gi < GAMES; gi += 1) {
  for (const arm of ARMS) {
    const seed = SEED0 + gi * 7919;
    const first = gi % 2 === 0;
    const ad = await createMockAdapter({
      ruleset,
      cards: cardsDb,
      decks: [deck, deck],
      seed,
      gameId: `belt-${gi}`,
      maxTurns: MAX_TURNS,
      mySeat: first ? 'first' : 'second',
    });
    let st = await ad.readState();
    let guard = 0;
    while (!ad.isOver() && guard++ < 60) {
      for (let i = 0; i < 200; i += 1) {
        if (!st) break;
        if ((st.turn ?? 0) >= 10) {
          stat[arm.tag].frames += 1;
          const hd = Array.isArray(st.me?.hand) ? st.me.hand : [];
          if (hd.some((c) => String(c?.cardId ?? '') === BELTEZO)) stat[arm.tag].inHand += 1;
        }
        const { actions, scores } = scoreCandidatesRollout(st, ruleset, {
          weights: W, keywords: KEYWORD_VALUE, steps: STEPS, ...arm.opts,
        });
        const p = actions?.length ? actions[argmaxIndex(scores)] : null;
        if (!p || p.type === 'END_TURN') break;
        if (p.type === 'PLAY_CARD') {
          const hc = Array.isArray(st.me?.hand) ? st.me.hand[Number(p.handIndex)] : null;
          if (String(hc?.cardId ?? p.cardId ?? '') === BELTEZO) stat[arm.tag].played += 1;
        }
        const r = await ad.doAction(p);
        if (!r?.ok) break;
        st = await ad.readState();
        if (ad.isOver()) break;
      }
      if (ad.isOver()) break;
      const r = await ad.doAction({ type: 'END_TURN' });
      if (!r?.ok) break;
      st = await ad.readState();
    }
    stat[arm.tag].games += 1;
    const fin = await ad.readState().catch(() => null);
    if ((fin?.opponent?.health ?? 1) <= 0) stat[arm.tag].win += 1;
  }
}

console.log(`deck ${DI} (${deck.name})  Beltezo = ${nm(BELTEZO)}  games/arm ${GAMES}`);
for (const a of ARMS) {
  const s = stat[a.tag];
  const rate = (s.inHand / Math.max(1, s.frames)).toFixed(2);
  console.log(
    `  ${a.tag.padEnd(12)} played=${String(s.played).padStart(3)}`
    + `  inHandAtT10+=${String(s.inHand).padStart(3)}(${rate})`
    + `  win=${s.win}/${s.games}`,
  );
}
