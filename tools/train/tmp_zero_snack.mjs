// 诊断：暴食的零嘴（土之印+4 / 土之秘术全体2伤）在浅模拟里为什么看不出「局面变化」。
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { isWastePlay } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';

const RULESET = await loadRuleset();
const lib = await loadCards();
rememberEffects(lib);
const decks = loadDecks();
const W = resolvePhi(decks.decks[63]);
const O = { weights: W, keywords: KEYWORD_VALUE };
const SNACK = '10732310';

const ad = createMockAdapter({
  ruleset: RULESET,
  cards: lib,
  decks: [decks.decks[63], decks.decks[0]],
  seed: 'snack',
  gameId: 'snack',
});
ad.clearHand('me');
ad.clearHand('opponent');
ad.clearBoard('me');
ad.clearBoard('opponent');
ad.setResourceTo('me', 10);
ad.putInHand('me', SNACK);
const st = await ad.readState();
const acts = enumerateActions(st, RULESET).filter((a) => a.type === 'PLAY_CARD');
console.log('候选数 =', acts.length, JSON.stringify(acts));
for (const a of acts) {
  const nx = applyActionLocally(st, a, RULESET);
  const am = (s) => (s.me.amulets ?? []).map((x) => `${x.name ?? x.cardId}#uid=${x.uid} stack=${x.stack ?? '-'} hp=${x.health ?? '-'}`).join(' ; ') || '(空)';
  console.log(`mode=${a.playMode} 前护符[${am(st)}] 后护符[${am(nx)}] 前PP${st.me.resource} 后PP${nx.me.resource}`);
  console.log(`   Φ 前=${positionValue(st, O).toFixed(2)} 后=${positionValue(nx, O).toFixed(2)}`
    + `  判空过=${isWastePlay(st, a, nx, O)}`);
}
