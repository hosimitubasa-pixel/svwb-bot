// 单局真适配器 trace：愚者入场次数 vs 对手生命上限削减是否对得上。
// 目的：判「愚者每次入场 -2 上限」这条机制在 mock 引擎里是否真的每次都触发。
// 用法：node tools/train/tmp_fool_trace.mjs [--games 3] [--deck 64] [--opp-deck 10] [--decider heur|mix1]
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : d;
};
const GAMES = Number(arg('games', 3));
const DI = Number(arg('deck', 64));
const OI = Number(arg('opp-deck', 10));
const KIND = String(arg('decider', 'heur'));
const MAX_TURNS = Number(arg('max-turns', 40));

const ruleset = await loadRuleset();
const cards = loadCards();
const decks = loadDecks().decks;
const deck = decks[DI];
const oppDeck = decks[OI];
const WEIGHTS = resolvePhi(deck);

const heurDecider = (st, rs) => {
  const { actions, scores } = scoreCandidates(st, rs, 'heuristic');
  if (!actions || !actions.length) return null;
  return actions[argmaxIndex(scores)];
};

const FOOL = 10534110;
const mkAdapter = (gid) => createMockAdapter({
  ruleset,
  cards,
  decks: [deck, oppDeck],
  seed: 20260101 + gid * 7919,
  gameId: `ft-${gid}`,
  maxTurns: MAX_TURNS,
  mySeat: gid % 2 === 0 ? 'first' : 'second',
  opponentDecider: heurDecider,
});

const oppMax = (st) => Number(st?.opponent?.maxHealth ?? NaN);
const oppHp = (st) => Number(st?.opponent?.health ?? NaN);
const emblems = (st) => (Array.isArray(st?.me?.emblems) ? st.me.emblems.length : 0);

for (let gid = 0; gid < GAMES; gid += 1) {
  const ad = mkAdapter(gid);
  let foolPlays = 0;
  let foolEnters = 0;
  let sepFool = 0;
  let lastMax = oppMax(await ad.readState());
  const startMax = lastMax;
  const marks = [];
  for (let step = 0; step < 400; step += 1) {
    if (ad.isOver()) break;
    const st = await ad.readState();
    const dec = KIND === 'heur' ? heurDecider : heurDecider;
    const picked = dec(st, ruleset);
    if (!picked) break;
    const isFoolPlay = picked.type === 'PLAY_CARD' && Number(picked.cardId) === FOOL;
    const isSepFool = picked.type === 'EVOLVE' && picked.mode === 'super'
      && Number((st?.me?.board ?? [])[Number(picked.attackerIndex)]?.cardId) === FOOL;
    if (isFoolPlay) foolPlays += 1;
    if (isSepFool) { sepFool += 1; foolEnters += 1; }
    const r = await ad.doAction(picked);
    if (!r?.ok) break;
    const st2 = await ad.readState();
    if (isFoolPlay || isSepFool) {
      marks.push(`步${step} 回合${st?.turn} ${isSepFool ? '超进化愚者' : '愚者打出'} 牌库 ${st?.me?.deckCount}->${st2?.me?.deckCount} 上限 ${oppMax(st)}->${oppMax(st2)}`);
    }
    const nowMax = oppMax(st2);
    if (Number.isFinite(nowMax) && Number.isFinite(lastMax) && nowMax !== lastMax) {
      marks.push(`步${step} 上限 ${lastMax}->${nowMax} (${isFoolPlay ? '愚者出场' : isSepFool ? '超进化愚者' : picked.type})`);
      lastMax = nowMax;
    }
  }
  const stEnd = await ad.readState().catch(() => null);
  const res = ad.result();
  console.log(`局${gid} ${gid % 2 === 0 ? '先手' : '后手'} 结果=${res?.winner ?? '?'} 上限 ${startMax}->${lastMax} (降 ${startMax - lastMax}) 愚者打出=${foolPlays} 超进化愚者=${sepFool} 纹章数=${stEnd ? emblems(stEnd) : '?'} 对手剩血=${stEnd ? oppHp(stEnd) : '?'}`);
  for (const m of marks) console.log(`   ${m}`);
}
