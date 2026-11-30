// 探针：set 10010 的 8 个纹章 body 在真实对局里是否真的接上了。
//
// 这批纹章此前是「只有卡面、没有 body」：授予本身成功、EMBLEM_GAIN 事件照旧产生，
// 但授予之后什么也不发生——静默失效，回归套件（smoke/bench/eval_density）看不出差别。
// 本次把 8 条 body 全部落成 effects，并为此补了三个引擎能力，这一段就是它们的证人：
//
//   1. sequentialUnfired ——「按顺序发动以下 1 个未发动的能力」（不消耗随机源）
//   2. cemetery op       ——「使自己的墓场+N」
//   3. grantDeathSummon  ——「使其获得『【谢幕曲】召唤1个与本随从同名的随从』」
//
// 做法与其余 eval_*_live 一致：离线点名摆局面（grantEmblemTo / putUnit / putInHand），
// 不走抽牌。另外把对手的手牌、场面、牌库全部清空（quiet）：纹章的时点分散在回合开始
// 与回合结束，观测必然跨回合，而对手的随机行动会把「回复了 1 点」这种小差值淹掉。

import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';

const ruleset = await loadRuleset('svwb');
const cards = await loadCards();
const decks = await loadDecks();
const list = Array.isArray(decks) ? decks : (decks.decks ?? []);

const MAGNIFIER = '10001210'; // 侦探的放大镜：cost 0 启动，且启动后不消失
const FIGHTER = '10001110'; // 不屈的剑斗士 2/2
const GOLEM = '10001130'; // 激震的歌利亚 4/5（当 3 点伤害的靶子）

let fail = 0;
const check = (ok, msg) => {
  if (ok) console.log(`  ✓ ${msg}`);
  else {
    fail += 1;
    console.log(`  ✗ ${msg}`);
  }
};

const newGame = (seed) =>
  createMockAdapter({ ruleset, cards, decks: [list[0], list[1]], seed, maxTurns: 12 });

/** 让对手彻底安静：没手牌、没场面、牌库清空（只能疲劳并结束回合）。 */
const quiet = (ad) => {
  ad.clearHand('opponent');
  ad.clearBoard('opponent');
  ad.clearDeck('opponent');
};

const lastOf = (hand, name) => {
  for (let i = hand.length - 1; i >= 0; i -= 1) if (hand[i].name === name) return { i, c: hand[i] };
  return null;
};

const endTurn = (ad) => ad.doAction({ type: 'END_TURN' });

// ---- 1：地害三恶·拉碧妲赫特【吟唱_1】「回合开始时召唤地害之兔」 ----
console.log('\n[1] 地害三恶·拉碧妲赫特：回合开始召唤地害之兔');
{
  const ad = newGame(11);
  quiet(ad);
  ad.clearBoard('me');
  ad.clearHand('me');
  const g = ad.grantEmblemTo('me', '地害三恶·拉碧妲赫特');
  check(g.gained === true, `纹章授予${g.gained ? '成功' : `失败（${g.reason}）`}`);
  const r = await endTurn(ad);
  const st = await ad.readState();
  const rabbits = st.me.board.filter((u) => u.name === '地害之兔');
  check(r.ok === true && rabbits.length === 1, `回合开始召唤地害之兔 ${rabbits.length} 只（应为 1）`);
  check(
    rabbits[0]?.attack === 1 && rabbits[0]?.health === 1,
    `召唤物身材 ${rabbits[0]?.attack}/${rabbits[0]?.health}（应为 1/1）`,
  );
  check((st.me.emblems ?? []).length === 0, `【吟唱_1】到期移除（剩 ${(st.me.emblems ?? []).length} 个）`);
}

// ---- 2：鸟兽述怀【吟唱_2】「回合开始时召唤好奇的老鼠」——两回合各一次 ----
console.log('\n[2] 鸟兽述怀：两个回合开始各召唤 1 只');
{
  const ad = newGame(13);
  quiet(ad);
  ad.clearBoard('me');
  ad.clearHand('me');
  ad.grantEmblemTo('me', '鸟兽述怀');
  await endTurn(ad);
  let st = await ad.readState();
  check(
    st.me.board.filter((u) => u.name === '好奇的老鼠').length === 1,
    `第一回合开始召唤 ${st.me.board.filter((u) => u.name === '好奇的老鼠').length} 只（应为 1）`,
  );
  check((st.me.emblems ?? []).length === 1, `【吟唱_2】第一次之后仍在（${(st.me.emblems ?? []).length} 个）`);
  await endTurn(ad);
  st = await ad.readState();
  const mouse = st.me.board.filter((u) => u.name === '好奇的老鼠').length;
  // 对手已清空，老鼠不会在对手回合被打死；但为了不把断言绑在"对手一次都没动作"上，
  // 第二次只要求「至少还在」并把实际值打出来。
  check(mouse >= 1, `第二回合开始后场上老鼠 ${mouse} 只（应 ≥1）`);
  check((st.me.emblems ?? []).length === 0, `【吟唱_2】第二次之后到期（${(st.me.emblems ?? []).length} 个）`);
}

// ---- 3：徒然的证言【吟唱_2】「回合开始时主战者回复1点，将神域的物证加入手牌」 ----
console.log('\n[3] 徒然的证言：回复 + 把神域的物证加入手牌');
{
  const ad = newGame(17);
  quiet(ad);
  ad.clearBoard('me');
  ad.clearHand('me');
  ad.setLeaderHealth('me', 10);
  ad.grantEmblemTo('me', '徒然的证言');
  await endTurn(ad);
  const st = await ad.readState();
  check(st.me.health === 11, `主战者 ${st.me.health}（10 → 应为 11）`);
  const ev = lastOf(st.me.hand, '神域的物证');
  check(ev !== null, `手牌得到神域的物证（${ev ? '有' : '无'}）`);
  check(ev?.c.type === 'amulet', `加入的卡类型 ${ev?.c.type}（应为 amulet）`);
}

// ---- 4：末日变换·格莫瑞「回合结束时使自己的墓场+2」 ----
console.log('\n[4] 末日变换·格莫瑞：回合结束墓场 +2（cemetery op）');
{
  const ad = newGame(19);
  quiet(ad);
  ad.clearBoard('me');
  ad.clearHand('me');
  const before = (await ad.readState()).me.cemetery;
  ad.grantEmblemTo('me', '末日变换·格莫瑞');
  await endTurn(ad);
  const mid = (await ad.readState()).me.cemetery;
  check(mid.extra - before.extra === 2, `第一次回合结束墓场 ${before.extra} → ${mid.extra}（应 +2）`);
  await endTurn(ad);
  const after = (await ad.readState()).me.cemetery;
  check(after.extra - mid.extra === 2, `第二次回合结束再 +2（${mid.extra} → ${after.extra}）`);
  check(after.count === after.extra, `计数与名册一致（count ${after.count} / extra ${after.extra}）`);
}

// ---- 5：诺茵华薇儿的审讯「启动时按顺序发动 1 个未发动的能力」 ----
// 三个模式依次是：敌方随机随从 3 伤 → 主战者回复 2 点 → 回 1 点 EP 并移除自身纹章。
// 护符每回合只能启动一次，所以这条同时验证了【启动】的时点（onAllyActivate）
// 和跨回合的模式推进；顺序一旦搞错，读到的就是另一条的数值。
console.log('\n[5] 诺茵华薇儿的审讯：三次启动依次推进三个模式');
{
  const ad = newGame(23);
  quiet(ad);
  ad.clearBoard('me');
  ad.clearHand('me');
  ad.setLeaderHealth('me', 15);
  ad.putAmulet('me', MAGNIFIER);
  ad.putUnit('opponent', GOLEM);
  ad.setUnitHealth('opponent', 0, 10);
  ad.grantEmblemTo('me', '诺茵华薇儿的审讯');

  // 侦探的放大镜是「【启动】破坏本卡牌」，一次启动就把自己炸掉——
  // 想连做三次就得每回合重新摆一张新的，否则第二次直接 no_amulet（那是探针的锅，不是引擎的）。
  const activate = async () => {
    ad.putAmulet('me', MAGNIFIER);
    const st = await ad.readState();
    const ai = (st.me.amulets ?? []).findIndex((a) => a.name === '侦探的放大镜');
    if (ai < 0) return { ok: false, note: 'no_amulet' };
    return ad.doAction({ type: 'ACTIVATE', amuletIndex: ai, cardId: MAGNIFIER });
  };

  // 模式 1：敌方随机随从 3 伤
  const r1 = await activate();
  check(r1.ok === true, `第一次启动${r1.ok ? '成功' : `失败（${r1.note}）`}`);
  const hp1 = (await ad.readState()).opponent.board[0]?.health;
  check(hp1 === 7, `靶子血量 10 → ${hp1}（模式1：3 伤）`);

  // 模式 2：主战者回复 2 点
  await endTurn(ad);
  const beforeHeal = (await ad.readState()).me.health;
  const r2 = await activate();
  check(r2.ok === true, `第二次启动${r2.ok ? '成功' : `失败（${r2.note}）`}`);
  const afterHeal = (await ad.readState()).me.health;
  check(afterHeal - beforeHeal === 2, `主战者 ${beforeHeal} → ${afterHeal}（模式2：回复 2 点）`);

  // 模式 3：回 1 点 EP，并移除自身纹章
  // EP 上限在本引擎里是固定值（ruleset.evolution.epStart=2，尚未建模「上限随回合增长」），
  // 所以「回复进化点」在装满时按上限原样吃掉。这里验证的就是这条上限语义：
  // 余额不变、但模式3 确实被选中（纹章自毁是模式3 独有的收尾）。
  await endTurn(ad);
  const beforeEp = (await ad.readState()).me.epRemaining;
  const r3 = await activate();
  check(r3.ok === true, `第三次启动${r3.ok ? '成功' : `失败（${r3.note}）`}`);
  const st3 = await ad.readState();
  check(st3.me.epRemaining === beforeEp, `EP ${beforeEp} → ${st3.me.epRemaining}（模式3：不超上限）`);
  check(
    !(st3.me.emblems ?? []).some((e) => e.name === '诺茵华薇儿的审讯'),
    '模式3 结算后纹章已移除',
  );
}

// ---- 6：千金大参谋·阿尔梅莉洁「回合结束时按顺序发动 1 个未发动的能力」 ----
console.log('\n[6] 千金大参谋·阿尔梅莉洁：按顺序发黄金短剑 → 黄金之杯');
{
  const ad = newGame(29);
  quiet(ad);
  ad.clearBoard('me');
  ad.clearHand('me');
  ad.grantEmblemTo('me', '千金大参谋·阿尔梅莉洁');
  await endTurn(ad);
  let st = await ad.readState();
  check(lastOf(st.me.hand, '黄金短剑') !== null, '第一次回合结束：手牌得到黄金短剑');
  check(lastOf(st.me.hand, '黄金之杯') === null, '此时还没轮到黄金之杯（顺序未被打乱）');
  await endTurn(ad);
  st = await ad.readState();
  check(lastOf(st.me.hand, '黄金之杯') !== null, '第二次回合结束：手牌得到黄金之杯');
  check(
    !(st.me.emblems ?? []).some((e) => e.name === '千金大参谋·阿尔梅莉洁'),
    '【吟唱_2】两次之后到期移除',
  );
}

// ---- 7：理想国之神·列加尔「自己使用随从时，使其获得『谢幕曲：召唤1个同名随从』」 ----
// grantDeathSummon 走的是「授予时把快照挂到单位上」，卡库里查不到这条正文，
// 所以先验证快照真的挂上了（投影里能看见），死亡时的补召唤由同一条 op 承担。
console.log('\n[7] 理想国之神·列加尔：打出随从 → 获得同名召唤型谢幕曲');
{
  const ad = newGame(31);
  quiet(ad);
  ad.clearBoard('me');
  ad.clearHand('me');
  ad.setResourceTo('me', 10);
  ad.grantEmblemTo('me', '理想国之神·列加尔');
  ad.putInHand('me', FIGHTER);
  const st = await ad.readState();
  const h = lastOf(st.me.hand, '不屈的剑斗士');
  check(h !== null, '随从已在手牌');
  const r = await ad.doAction({ type: 'PLAY_CARD', handIndex: h?.i ?? 0, cardId: FIGHTER });
  check(r.ok === true, `打出随从${r.ok ? '成功' : `失败（${r.note}）`}`);
  const u = (await ad.readState()).me.board.find((x) => x.name === '不屈的剑斗士');
  check(u?.deathSummonSelf?.name === '不屈的剑斗士', `谢幕曲快照已挂上（${u?.deathSummonSelf?.name ?? '无'}）`);
  // 快照存的是「授予那一刻的真实身材」，所以不能写死卡面的 2/2：
  // 能量够 4 时【爆能强化_4】会把剑斗士变成 5/5，快照就该是 5/5。
  check(
    u?.deathSummonSelf?.attack === u?.attack && u?.deathSummonSelf?.health === u?.health,
    `快照身材 ${u?.deathSummonSelf?.attack}/${u?.deathSummonSelf?.health}（应与场上 ${u?.attack}/${u?.health} 一致）`,
  );
  check(
    Array.isArray(u?.tempGrants) && u.tempGrants.length > 0,
    `同时获得「无法攻击随从或主战者」（tempGrants ${JSON.stringify(u?.tempGrants ?? [])}）`,
  );
}

console.log(`\n${fail === 0 ? '全部通过。' : `失败 ${fail} 项。`}`);
process.exit(fail === 0 ? 0 : 1);
