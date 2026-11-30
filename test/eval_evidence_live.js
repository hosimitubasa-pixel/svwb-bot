// 探针：证据（护符类型「证据」）的**消费端**在真实对局里是否真的接上了。
//
// 覆盖三条本回合新加的机制，任何一条断开都会让证据体系的收益静默消失：
//   1. 【启动】证据·护符 → 座位级时点标记（activatedTribesThisTurn）
//   2. 「若本回合中自己【启动】过证据·护符」门槛（gate.src = activatedTribe）
//   3. 「在手牌中发动。自己【启动】证据·护符时，本随从的攻击力与生命值交换。本随从+1/+0。」
//      —— 改写的是**手牌投影**的数值，不是场面单位
//
// 做法与其余 eval_*_live 一致：离线点名摆局面（putAmulet / putInHand / putUnit），
// 不走抽牌，避免断言跟着牌序漂移。

import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';

const ruleset = await loadRuleset('svwb');
const cards = await loadCards();
const decks = await loadDecks();
const list = Array.isArray(decks) ? decks : (decks.decks ?? []);

const EVIDENCE = '90001210'; // 神域的物证
const REPORTER = '11021110'; // 纯真卖报人 2/1
const ONSITE = '11022310'; // 表里的现场验证：5 点，启动过则 10 点
const RIDDLE = '11023310'; // 诺·莱芙的问答：条件召唤

let fail = 0;
const check = (ok, msg) => {
  if (ok) console.log(`  ✓ ${msg}`);
  else {
    fail += 1;
    console.log(`  ✗ ${msg}`);
  }
};

const newGame = (seed) =>
  createMockAdapter({ ruleset, cards, decks: [list[0], list[1]], seed, maxTurns: 10 });

/** 手牌里找**最后一张**指定卡名（putInHand 追加在末尾，卡组自带的同名卡不会干扰）。 */
const lastOf = (hand, name) => {
  for (let i = hand.length - 1; i >= 0; i -= 1) if (hand[i].name === name) return { i, c: hand[i] };
  return null;
};

// ---- 1/3：手牌被动——启动证据后，手牌里的纯真卖报人 2/1 → 2/2 ----
console.log('\n[1] 启动证据·护符 → 手牌被动（攻守交换 +1/+0）');
{
  const ad = newGame(5);
  ad.clearHand('me');
  const putA = ad.putAmulet('me', EVIDENCE);
  const putH = ad.putInHand('me', REPORTER);
  check(putA === '神域的物证', `护符入护符区：${putA}`);
  check(putH === '纯真卖报人', `随从入手牌：${putH}`);
  ad.setResourceTo('me', 10);

  const before = lastOf((await ad.readState()).me.hand, '纯真卖报人');
  check(before?.c.attack === 2 && before?.c.health === 1, `启动前手牌数值 ${before?.c.attack}/${before?.c.health}（应为 2/1）`);

  const st = await ad.readState();
  const ai = (st.me.amulets ?? []).findIndex((a) => a.name === '神域的物证');
  const r = await ad.doAction({ type: 'ACTIVATE', amuletIndex: ai, cardId: EVIDENCE });
  check(r.ok === true, `启动成功${r.ok ? '' : `（${r.note}）`}`);

  const after = lastOf((await ad.readState()).me.hand, '纯真卖报人');
  // 2/1 →交换→ 1/2 →+1/+0→ 2/2
  check(after?.c.attack === 2 && after?.c.health === 2, `启动后手牌数值 ${after?.c.attack}/${after?.c.health}（应为 2/2）`);

  // 唯一性：法术卡不该被这条扫到（手上还有别的牌，数值不能变成 0/0）
  const bad = (await ad.readState()).me.hand.filter((c) => c.type === 'spell' && c.attack === 0);
  check(bad.length === 0, '手牌被动没有误改法术卡');
}

// ---- 2：activatedTribe 门槛——同一张法术，启动前后伤害 5 vs 10 ----
console.log('\n[2] 「若本回合中自己【启动】过证据·护符」');
// 靶子必须是**库里真实存在**的随从，否则 putUnit 静默返回 null，打的是对手 AI 自己
// 铺出来的单位，伤害差就被算到别的基准上去了（上一版探针正是栽在这里）。
const TARGET = (() => {
  const all = Array.isArray(cards) ? cards : (cards.cards ?? []);
  // 卡库字段是 life 而不是 health（health 只出现在场面单位/手牌投影上）。
  const m = all.find((c) => c.type === 'minion' && !c.isToken && Number(c.life) >= 3);
  return m?.id ?? null;
})();

const hitOf = async (doActivate) => {
  const ad = newGame(7);
  ad.clearBoard('opponent');
  const target = TARGET ? ad.putUnit('opponent', TARGET) : null;
  if (!target) return { err: 'no_target_unit' };
  ad.setUnitHealth('opponent', 0, 30); // 抬高当前血量：5 与 10 都打不死，才留得住读数
  ad.clearHand('me');
  ad.putInHand('me', ONSITE);
  ad.setResourceTo('me', 20);

  if (doActivate) {
    ad.putAmulet('me', EVIDENCE);
    const st = await ad.readState();
    const ai = (st.me.amulets ?? []).findIndex((a) => a.name === '神域的物证');
    const ra = await ad.doAction({ type: 'ACTIVATE', amuletIndex: ai, cardId: EVIDENCE });
    if (!ra.ok) return { err: `activate:${ra.note}` };
  }

  const st = await ad.readState();
  const h = lastOf(st.me.hand, '表里的现场验证');
  if (!h) return { err: 'no_card' };
  const hpBefore = Number(st.opponent.board[0]?.health);
  const r = await ad.doAction({ type: 'PLAY_CARD', handIndex: h.i, cardId: ONSITE, targetIndex: 0 });
  if (!r.ok) return { err: `play:${r.note}` };
  const after = (await ad.readState()).opponent.board[0];
  return { dmg: hpBefore - Number(after?.health), hpBefore, hpAfter: Number(after?.health) };
};

{
  const plain = await hitOf(false);
  const boosted = await hitOf(true);
  if (plain.err || boosted.err) {
    check(false, `对局失败：${plain.err ?? boosted.err}`);
  } else {
    check(plain.dmg === 5, `未启动时伤害 ${plain.dmg}（30 → ${plain.hpAfter}，应为 5）`);
    check(boosted.dmg === 10, `启动证据后伤害 ${boosted.dmg}（30 → ${boosted.hpAfter}，应为 10）`);
  }
}

// ---- 3：回合边界——标记必须复位（否则第二回合白嫖 10 点） ----
console.log('\n[3] 标记在下回合复位');
{
  const ad = newGame(9);
  ad.clearHand('me');
  ad.putAmulet('me', EVIDENCE);
  ad.setResourceTo('me', 20);
  const st = await ad.readState();
  const ai = (st.me.amulets ?? []).findIndex((a) => a.name === '神域的物证');
  const ra = await ad.doAction({ type: 'ACTIVATE', amuletIndex: ai, cardId: EVIDENCE });
  check(ra.ok === true, '本回合启动成功');
  const e = await ad.doAction({ type: 'END_TURN' });
  check(e.ok === true, '结束回合（对手回合内部跑完，回到我方）');

  ad.clearBoard('opponent');
  if (!TARGET || !ad.putUnit('opponent', TARGET)) {
    check(false, '靶子随从摆不上场');
  } else {
    ad.setUnitHealth('opponent', 0, 30);
    ad.putInHand('me', ONSITE);
    ad.setResourceTo('me', 20);
    const st2 = await ad.readState();
    const h = lastOf(st2.me.hand, '表里的现场验证');
    if (!h) check(false, '下回合手牌里找不到探针卡');
    else {
      const hpBefore = Number(st2.opponent.board[0]?.health);
      const r = await ad.doAction({ type: 'PLAY_CARD', handIndex: h.i, cardId: ONSITE, targetIndex: 0 });
      const after = (await ad.readState()).opponent.board[0];
      const d = hpBefore - Number(after?.health);
      check(r.ok && d === 5, `新回合伤害 ${d}（30 → ${after?.health}，应为 5，说明标记已复位）`);
    }
  }
}

// ---- 4：诺·莱芙的问答——条件召唤 ----
console.log('\n[4] 诺·莱芙的问答（启动过才多召唤 1 只）');
const summonCountOf = async (doActivate) => {
  const ad = newGame(11);
  ad.clearHand('me');
  ad.clearBoard('me');
  ad.putInHand('me', RIDDLE);
  ad.setResourceTo('me', 20);
  if (doActivate) {
    ad.putAmulet('me', EVIDENCE);
    const st = await ad.readState();
    const ai = (st.me.amulets ?? []).findIndex((a) => a.name === '神域的物证');
    const ra = await ad.doAction({ type: 'ACTIVATE', amuletIndex: ai, cardId: EVIDENCE });
    if (!ra.ok) return { err: `activate:${ra.note}` };
  }
  const st = await ad.readState();
  const h = lastOf(st.me.hand, '诺·莱芙的问答');
  if (!h) return { err: 'no_card' };
  const r = await ad.doAction({ type: 'PLAY_CARD', handIndex: h.i, cardId: RIDDLE });
  if (!r.ok) return { err: `play:${r.note}` };
  const after = await ad.readState();
  return {
    reporters: after.me.board.filter((u) => u.name === '纯真卖报人').length,
    amulets: (after.me.amulets ?? []).filter((a) => a.name === '神域的物证').length,
  };
};

{
  const a = await summonCountOf(false);
  const b = await summonCountOf(true);
  if (a.err || b.err) check(false, `对局失败：${a.err ?? b.err}`);
  else {
    check(a.reporters === 0, `未启动：卖报人 ${a.reporters}（应为 0）`);
    check(b.reporters === 1, `启动后：卖报人 ${b.reporters}（应为 1）`);
    // 「使自己的战场上的证据-1」不排除承载启动的那张自己：场上只摆 1 张物证时启动会把它
    // 自己消掉（这正是 11003210 那种「本卡牌消失时回血」的设计前提），剩下 1 张来自问答的召唤。
    check(b.amulets === 1, `启动后物证护符 ${b.amulets}（启动自消 1 张 + 问答召唤 1 张）`);
  }
}

console.log(`\n===== ${fail === 0 ? '全部通过' : `${fail} 项失败`} =====`);
process.exit(fail === 0 ? 0 : 1);
