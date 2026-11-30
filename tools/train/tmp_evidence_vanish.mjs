// 【诊断】启动『神域的物证』(90001210) 后，它到底离不离场？
//
// 背景：按卡面，证物启动 = 1 费「抽 1 张，然后这张护符消失」。
// 实测（tmp_amulet_mix，2 局 80 决策点）：
//   · 我实际执行了 14 次「启动证物」
//   · 但在场证物数只出现 0/1/2，**从未下降**，FIFO 滞留队列一次都没 shift
// ⇒ 若启动后证物仍留在场上，则它占的格子永远不会回收，且可无限重复启动。
// 本探针直接读状态：启动前/后的 amulets、hand、deck 数量。
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';

const ruleset = await loadRuleset();
const cards = loadCards();
rememberEffects(cards);
const deckLib = loadDecks();
const deck = deckLib.decks[63];

const EVID = '90001210';

// 1) 先看卡库里这张卡的完整数据
const byId = new Map(cards.cards.map((c) => [String(c.id), c]));
const card = byId.get(EVID);
console.log('=== 卡库原文 90001210 神域的物证 ===');
console.log(JSON.stringify({
  id: card?.id, name: card?.name, cost: card?.cost, type: card?.type,
  keywords: card?.keywords, tribe: card?.tribe, effects: card?.effects,
}, null, 2));

// 2) 行为验证
const m = createMockAdapter({
  ruleset, cards, decks: [deck, deck], seed: 20260902, mySeat: 'first', maxTurns: 20, gameId: 'ev-vanish',
});
m.clearHand('me');
m.clearBoard('me');
m.clearBoard('opponent');
m.setResourceTo('me', 10);
m.putAmulet('me', EVID);

const snap = (st, tag) => {
  const am = st.me.amulets ?? [];
  console.log(
    `${tag.padEnd(10)} amulets=${am.length} [${am.map((a) => `${a.name}(id=${a.cardId},stack=${a.stack})`).join(', ')}]`
    + `  hand=${st.me.handCount} deck=${st.me.deckCount} pp=${st.me.resource} field=${(st.me.board ?? []).length + am.length}`,
  );
};

let st = await m.readState();
snap(st, '起始');

for (let k = 1; k <= 2; k += 1) {
  const acts = enumerateActions(st, ruleset);
  const evActs = acts.filter((a) => String(a.type) === 'ACTIVATE' && String(a.cardId ?? '') === EVID);
  const allActs = acts.filter((a) => String(a.type) === 'ACTIVATE');
  console.log(`\n第 ${k} 次启动前：ACTIVATE 候选 ${allActs.length} 个，其中证物 ${evActs.length} 个 `
    + `[${allActs.map((a) => `${a.cardId}@${a.amuletIndex}`).join(', ')}]`);
  if (evActs.length === 0) { console.log('  ⇒ 没有证物启动候选，无法重复启动'); break; }
  const r = await m.doAction(evActs[0]);
  st = await m.readState();
  const ev = (st.events ?? []).filter((e) => e.kind === 'ACTIVATE').slice(-1)[0];
  snap(st, `第${k}次后`);
  console.log(`  doAction.ok=${r?.ok} 事件=${JSON.stringify(ev)}`);
}
