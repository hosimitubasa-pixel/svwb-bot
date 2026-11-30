// 【诊断二】多张证物并存时，启动一张是否真的让它离场？
//
// 线索冲突：
//   · 单张证物时启动 → amulets 1→0（tmp_evidence_vanish.mjs 已验证，规则正确）
//   · 自对弈中：每局只供给 8 张证物，却观测到 7 次/局启动，且在场证物数恒为 2、
//     1280 个决策点里**从未出现过 2→1 的下降**
//   ⇒ 唯一自洽的解释：场上有 ≥2 张证据时，启动后的 vanish 静默失败，
//     那张证物留在原位 ⇒ ①永久占格 ②可无限重复启动（只要还有 1 费）。
//
// 卡面实现：activate.onActivate.vanish = [{to:'selfAmuletPick', count:1, where:{tribe:'证据'}}]
// 「selfAmuletPick」是需要挑目标的写法，多张同类并存时可能存在目标解析问题。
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
const FURNACE = '10031210';

async function scenario(label, put) {
  const m = createMockAdapter({
    ruleset, cards, decks: [deck, deck], seed: 20260903, mySeat: 'first', maxTurns: 20, gameId: `ev-${label}`,
  });
  m.clearHand('me');
  m.clearBoard('me');
  m.clearBoard('opponent');
  m.setResourceTo('me', 10);
  for (const [id, n] of put) for (let i = 0; i < n; i += 1) m.putAmulet('me', id);

  let st = await m.readState();
  const desc = (s) => (s.me.amulets ?? []).map((a) => `${a.name}@${a.cardId}/stack=${a.stack}`).join(' + ') || '(空)';
  console.log(`\n===== 场景：${label} =====`);
  console.log(`起始  amulets(${(st.me.amulets ?? []).length}) = ${desc(st)}  hand=${st.me.handCount} pp=${st.me.resource}`);

  for (let k = 1; k <= 3; k += 1) {
    const acts = enumerateActions(st, ruleset);
    const evActs = acts.filter((a) => String(a.type) === 'ACTIVATE' && String(a.cardId ?? '') === EVID);
    console.log(`  第 ${k} 次：证物启动候选 ${evActs.length} 个  ${JSON.stringify(evActs.map((a) => ({ amuletIndex: a.amuletIndex, targetIndex: a.targetIndex, mode: a.mode })))}`);
    if (evActs.length === 0) { console.log('  ⇒ 无候选，停止'); break; }
    const r = await m.doAction(evActs[0]);
    st = await m.readState();
    const ev = (st.events ?? []).filter((e) => e.kind === 'ACTIVATE').slice(-1)[0];
    console.log(`  → ok=${r?.ok}  amulets(${(st.me.amulets ?? []).length}) = ${desc(st)}  hand=${st.me.handCount} pp=${st.me.resource}  evt=${JSON.stringify(ev)}`);
  }
}

await scenario('1 张证物', [[EVID, 1]]);
await scenario('2 张证物', [[EVID, 2]]);
await scenario('2 张证物 + 1 炼金炉', [[EVID, 2], [FURNACE, 1]]);
await scenario('1 张证物 + 1 炼金炉', [[EVID, 1], [FURNACE, 1]]);
