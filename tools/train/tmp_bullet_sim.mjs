// 诊断：玛纳利亚魔弹（对对手随机1个随从3伤）在浅模拟里结算了吗？
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { isWastePlay } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE } from '../../src/decide/heuristic.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';

const RULESET = await loadRuleset();
const lib = await loadCards();
rememberEffects(lib);
const decks = loadDecks();
const O = { weights: resolvePhi(decks.decks[63]), keywords: KEYWORD_VALUE };
const BULLET = '90031310';

const mk = async (unitId) => {
  const ad = createMockAdapter({
    ruleset: RULESET, cards: lib, decks: [decks.decks[63], decks.decks[0]], seed: 'bullet', gameId: 'bullet',
  });
  ad.clearHand('me'); ad.clearHand('opponent');
  ad.clearBoard('me'); ad.clearBoard('opponent');
  ad.setResourceTo('me', 10);
  ad.putInHand('me', BULLET);
  if (unitId) ad.putUnit('opponent', unitId);
  return ad.readState();
};

for (const [label, unit] of [['有随从 4/5', '10731120'], ['空场', null]]) {
  const st = await mk(unit);
  const fb = (s) => (s.opponent.board ?? []).map((u) => `${u.name}(${u.attack}/${u.health})`).join(' ') || '(空)';
  const acts = enumerateActions(st, RULESET).filter((a) => a.type === 'PLAY_CARD');
  for (const a of acts) {
    const nx = applyActionLocally(st, a, RULESET);
    console.log(`${label} 前[${fb(st)}] 后[${fb(nx)}]  判空过=${isWastePlay(st, a, nx, O)}`);
  }
}
