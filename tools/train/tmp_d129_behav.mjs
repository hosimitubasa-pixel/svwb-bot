// Behaviour panel for deck 129: baseline vs action tuning (rules 1+2).
// Why: the tuned log showed a board of 5 amulet / 0 minion with 9 cards stuck in
// hand, which looks like degeneration even though the bench win rate went up.
// This measures the structural side (activations, plays, attacks, board shape)
// on the same seeds so "looks worse but wins more" can be checked as a fact.
// Usage: node tools/train/tmp_d129_behav.mjs [--games 40] [--deck 129] [--steps 12]
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { argmaxIndex } from '../../src/decide/search.js';
import { KEYWORD_VALUE } from '../../src/decide/heuristic.js';
import { resolvePhi, resolveActionTuning } from '../../src/decide/deck-phi.js';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : d;
};
const GAMES = Number(arg('games', 40)) || 40;
const SEED0 = Number(arg('seed', 88001)) || 88001;
const STEPS = Number(arg('steps', 12)) || 12;
const DI = Number(arg('deck', 129)) || 129;
const MAX_TURNS = Number(arg('max-turns', 40)) || 40;
const DETECTIVE = '11024110';
const EVIDENCE_AMULET = '90001210';

const cardsDb = await loadCards();
const ruleset = await loadRuleset();
const deck = (await loadDecks()).decks[DI];
const W = resolvePhi(deck);
const TUNE = resolveActionTuning(deck);

const ARMS = [
  { tag: 'base', opts: {} },
  { tag: 'tuned', opts: TUNE },
];
const stat = {};
for (const a of ARMS) {
  stat[a.tag] = {
    games: 0, win: 0, turns: 0,
    act: 0, play: 0, atk: 0, evo: 0, superEvo: 0, idle: 0,
    detPlayed: 0, detSiphon: 0, detHaste: 0, detBase: 0,
    endMinion: 0, endAmulet: 0, endHand: 0, endFrames: 0,
    frames: 0, framesAm: 0, framesMin: 0, heavy: 0, // per-decision-frame board shape
  };
}

const boardOf = (st, side = 'me') => (Array.isArray(st?.[side]?.board) ? st[side].board : []);
// Amulets live in their own zone (projection `me.amulets`), NOT in `me.board`.
const amuletsOf = (st, side = 'me') => (Array.isArray(st?.[side]?.amulets) ? st[side].amulets : []);

for (let gi = 0; gi < GAMES; gi += 1) {
  for (const arm of ARMS) {
    const seed = SEED0 + gi * 7919;
    const first = gi % 2 === 0;
    const ad = await createMockAdapter({
      ruleset,
      cards: cardsDb,
      decks: [deck, deck],
      seed,
      gameId: `behav-${gi}`,
      maxTurns: MAX_TURNS,
      mySeat: first ? 'first' : 'second',
    });
    let st = await ad.readState();
    let guard = 0;
    while (!ad.isOver() && guard++ < 60) {
      let endedBySelf = false;
      for (let i = 0; i < 200; i += 1) {
        if (!st) break;
        const sa = stat[arm.tag];
        {
          const bdNow = boardOf(st);
          const amNow = amuletsOf(st);
          sa.frames += 1;
          sa.framesAm += amNow.length;
          sa.framesMin += bdNow.length;
          if (amNow.length >= 3 && bdNow.length <= 1) sa.heavy += 1;
        }
        const { actions, scores } = scoreCandidatesRollout(st, ruleset, {
          weights: W, keywords: KEYWORD_VALUE, steps: STEPS, ...arm.opts,
        });
        const p = actions?.length ? actions[argmaxIndex(scores)] : null;
        if (!p || p.type === 'END_TURN') {
          endedBySelf = true;
          break;
        }
        const s = stat[arm.tag];
        if (p.type === 'ACTIVATE') s.act += 1;
        else if (p.type === 'PLAY_CARD') {
          s.play += 1;
          const hc = Array.isArray(st.me?.hand) ? st.me.hand[Number(p.handIndex)] : null;
          const id = String(hc?.cardId ?? p.cardId ?? '');
          if (id === DETECTIVE) {
            s.detPlayed += 1;
            const pa = Number(hc?.attack ?? 0);
            const pl = Number(hc?.health ?? 0);
            if (pa < pl) s.detSiphon += 1;
            else if (pa > pl) s.detHaste += 1;
            else s.detBase += 1;
          }
        } else if (p.type === 'ATTACK') s.atk += 1;
        else if (p.type === 'EVOLVE') {
          if (p.mode === 'super') s.superEvo += 1;
          else s.evo += 1;
        }
        const r = await ad.doAction(p);
        if (!r?.ok) break;
        st = await ad.readState();
        if (ad.isOver()) break;
      }
      if (ad.isOver()) break;
      if (!endedBySelf) stat[arm.tag].idle += 1;
      const r = await ad.doAction({ type: 'END_TURN' });
      if (!r?.ok) break;
      st = await ad.readState();
    }

    const fin = await ad.readState().catch(() => null);
    const s = stat[arm.tag];
    s.games += 1;
    s.turns += Number(fin?.turn ?? 0);
    if ((fin?.opponent?.health ?? 1) <= 0) s.win += 1;
    const bd = boardOf(fin);
    const am = amuletsOf(fin);
    let minion = 0;
    for (const u of bd) minion += 1;
    const amulet = am.length;
    s.endMinion += minion;
    s.endAmulet += amulet;
    s.endHand += Array.isArray(fin?.me?.hand) ? fin.me.hand.length : 0;
    s.endFrames += 1;
  }
}

const g = (s, v) => (s.games ? (v / s.games).toFixed(2) : 'n/a');
const f = (s, v) => (s.frames ? (v / s.frames).toFixed(2) : 'n/a');
const pct = (s, v) => (s.frames ? ((v / s.frames) * 100).toFixed(1) : 'n/a');
console.log(`deck ${DI} (${deck.name})  games/arm ${GAMES}  tuned=${JSON.stringify(TUNE)}`);
console.log('arm     win%  turns  act/g play/g atk/g evo sup det  sip/hts | frameAm frameMin amuletHeavy%  endMin endAm endHand');
for (const a of ARMS) {
  const s = stat[a.tag];
  const wr = ((s.win / Math.max(1, s.games)) * 100).toFixed(2);
  console.log(
    `  ${a.tag.padEnd(6)} ${wr.padStart(6)} ${g(s, s.turns).padStart(6)}`
    + ` ${g(s, s.act).padStart(5)} ${g(s, s.play).padStart(6)} ${g(s, s.atk).padStart(5)}`
    + ` ${g(s, s.evo).padStart(3)} ${g(s, s.superEvo).padStart(3)} ${String(s.detPlayed).padStart(3)}`
    + `  ${s.detSiphon}/${s.detHaste}`
    + ` | ${f(s, s.framesAm).padStart(7)} ${f(s, s.framesMin).padStart(8)} ${pct(s, s.heavy).padStart(11)}`
    + ` ${g(s, s.endMinion).padStart(6)} ${g(s, s.endAmulet).padStart(5)} ${g(s, s.endHand).padStart(7)}`,
  );
}
