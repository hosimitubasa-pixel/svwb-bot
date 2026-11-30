// 诊断：浅模拟（applyActionLocally）到底有没有结算「暴风破」的伤害？
// 直接对比调前/调后的对手随从血量与 Φ 值，判断 wastePenalty 的 Φ 差分口径能否用于法术。
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { KEYWORD_VALUE, positionValue, boardValue } from '../../src/decide/heuristic.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';

const RULESET = await loadRuleset();
const lib = await loadCards();
rememberEffects(lib);
const decks = loadDecks();
const W = resolvePhi(decks.decks[63]);
const O = { weights: W, keywords: KEYWORD_VALUE };
const STORM = '10131320';
const FILLER = '10031310';

const ad = createMockAdapter({
  ruleset: RULESET,
  cards: lib,
  decks: [decks.decks[63], decks.decks[0]],
  seed: 'simprobe',
  gameId: 'simprobe',
});
ad.clearHand('me');
ad.clearHand('opponent');
ad.clearBoard('me');
ad.clearBoard('opponent');
ad.setResourceTo('me', 10);
ad.putInHand('me', STORM);
ad.putUnit('opponent', '10731120'); // 2/2
const st = await ad.readState();
const act = enumerateActions(st, RULESET).find(
  (a) => a.type === 'PLAY_CARD' && String(a.cardId) === STORM,
);
console.log('action =', JSON.stringify(act));
const next = applyActionLocally(st, act, RULESET);
const fmt = (s) => (s.opponent.board ?? []).map((u) => `${u.name ?? u.cardId}(${u.attack}/${u.health})`).join(' ');
console.log(`前 敌场[${fmt(st)}] 敌HP${st.opponent.health} 手${st.me.hand.length}`);
console.log(`后 敌场[${fmt(next)}] 敌HP${next.opponent.health} 手${next.me.hand.length}`);
console.log(`bv 前=${boardValue((st.opponent.board ?? []).filter((u) => u.health > 0), O).toFixed(2)}`
  + ` 后=${boardValue((next.opponent.board ?? []).filter((u) => u.health > 0), O).toFixed(2)}`);
console.log(`Φ 前=${positionValue(st, O).toFixed(2)} 后=${positionValue(next, O).toFixed(2)}`);

// 对照：只损失一张手牌时的 Φ 变化（把暴风破换成无效果费牌仍会掉手牌分）
const ad2 = createMockAdapter({
  ruleset: RULESET,
  cards: lib,
  decks: [decks.decks[63], decks.decks[0]],
  seed: 'simprobe2',
  gameId: 'simprobe2',
});
ad2.clearHand('me');
ad2.clearHand('opponent');
ad2.clearBoard('me');
ad2.clearBoard('opponent');
ad2.setResourceTo('me', 10);
ad2.putInHand('me', FILLER);
ad2.putUnit('opponent', '10731120');
const st2 = await ad2.readState();
console.log(`对照：手里只有非伤害法术时 Φ=${positionValue(st2, O).toFixed(2)} 手${st2.me.hand.length}`);
