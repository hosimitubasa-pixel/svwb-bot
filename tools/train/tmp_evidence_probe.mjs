// 【证物/证据 语义核查】用户提问：「启动证物过牌有做吗？证物也是堆叠的，
// 启动的话证物应该堆不起来，甚至消耗掉。」
//
// 卡面（90001210 神域的物证，token amulet，cost 1）：
//   【证据】 / 费用1【启动】抽取1张卡牌。使自己的战场上的证据-1。
//
// 要钉死的三件事：
//   ① 多次上场的证物是「堆叠成一格」还是「每张各占一格」
//   ② 启动一次是否真的抽 1 张
//   ③ 启动是否真的让证据 -1（证物离场）——不消耗就会有等价的白嫖
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';

const RULESET = await loadRuleset();
const lib = await loadCards();
rememberEffects(lib);
const decks = loadDecks();

const EVID = '90001210';

const ad = createMockAdapter({
  ruleset: RULESET, cards: lib, decks: [decks.decks[63], decks.decks[63]], seed: 'ev', gameId: 'ev', maxTurns: 40,
});
ad.clearHand('me');
ad.clearHand('opponent');
ad.clearBoard('me');
ad.clearBoard('opponent');
ad.setResourceTo('me', 10);
// 两张占位手牌，便于观察「启动抽 1 张」
ad.putInHand('me', '10031310');
ad.putInHand('me', '10031310');

const view = (s) => {
  const am = Array.isArray(s?.me?.amulets) ? s.me.amulets : [];
  return {
    hand: (s?.me?.hand ?? []).length,
    deck: s?.me?.deckCount ?? s?.me?.deck ?? '?',
    amulets: am.map((a) => `${a?.name}(stack=${a?.stack ?? '-'},tribe=${a?.tribe ?? '-'})`),
    fieldUsed: (s?.me?.board?.length ?? 0) + am.length,
  };
};
const show = (tag, s) => {
  const v = view(s);
  console.log(`${tag}\n    手牌 ${v.hand} / 牌库 ${v.deck} / 占格 ${v.fieldUsed} / 护符 ${JSON.stringify(v.amulets)}`);
};

// ---- ① 两张证物是否堆叠
ad.putAmulet('me', EVID);
ad.putAmulet('me', EVID);
let st = await ad.readState();
show('① 先后放 2 张【神域的物证】后', st);

// ---- ②③ 启动一次：抽牌？证据 -1？
let acts = enumerateActions(st, RULESET);
const actActs = acts.filter((a) => a?.type === 'ACTIVATE');
console.log(`  ACTIVATE 候选 ${actActs.length} 个：${JSON.stringify(actActs.map((a) => ({ i: a.amuletIndex, cardId: a.cardId })))}`);
if (actActs.length) {
  const r = await ad.doAction(actActs[0]);
  st = await ad.readState();
  show(`② 启动一次后（ok=${r?.ok}）`, st);

  acts = enumerateActions(st, RULESET);
  const again = acts.filter((a) => a?.type === 'ACTIVATE');
  console.log(`  再枚举 ACTIVATE 候选 ${again.length} 个（若证据被消耗，场上只剩 1 张）`);
  if (again.length) {
    const r2 = await ad.doAction(again[0]);
    st = await ad.readState();
    show(`③ 再启动一次后（ok=${r2?.ok}）`, st);
    const acts3 = enumerateActions(st, RULESET).filter((a) => a?.type === 'ACTIVATE');
    console.log(`  第三次枚举 ACTIVATE 候选 ${acts3.length} 个（0 = 证据已耗尽，无法白嫖）`);
  }
}

// ---- ④ 手牌里直接打出证物两次，看落场形态
const ad2 = createMockAdapter({
  ruleset: RULESET, cards: lib, decks: [decks.decks[63], decks.decks[63]], seed: 'ev2', gameId: 'ev2', maxTurns: 40,
});
ad2.clearHand('me');
ad2.clearBoard('me');
ad2.setResourceTo('me', 10);
ad2.putInHand('me', EVID);
ad2.putInHand('me', EVID);
let s2 = await ad2.readState();
console.log('\n④ 手牌里放 2 张证物，连续打出：');
for (let i = 0; i < 2; i += 1) {
  const as = enumerateActions(s2, RULESET).filter((a) => a?.type === 'PLAY_CARD' && String(a.cardId) === EVID);
  if (!as.length) break;
  const r = await ad2.doAction(as[0]);
  s2 = await ad2.readState();
  show(`   打出第 ${i + 1} 张（ok=${r?.ok}）`, s2);
}
