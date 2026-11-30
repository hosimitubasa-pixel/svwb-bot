// 探针：「在手牌中发动」（手牌被动）9 个触发时点在真实对局里是否真的接上了。
//
// 这一层是**效果无关的通用派发层**（mock-game.js 的 applyHandPassives），
// 数据侧是 cards json 的 effects.handActive，形状为
//   handActive: { <phase>: { when, gate, cost, swapStats, attackBuff, healthBuff, grant } }
// 23 张卡在用：4 张证据系换血/加攻，2 张按对手超进化赐关键词，其余 17 张改自身费用。
//
// 为什么必须在真实对局里点名验：`handActive` 是一个新增的 effects 键，引擎若没接线，
// 数据写对了也**静默不生效**，而 smoke/bench/eval_density 全绿——回归套件根本看不到。
// 所以这里每个 phase 至少一张代表卡，断言落在 readState 投影上（cost / keywords）。
//
// 摆局面的手法与其余 eval_*_live 一致：离线点名摆（putInHand / putUnit / putAmulet），
// 不走抽牌。两点特殊处理：
//   1. 进化门槛：先手第 5 回合起才能进化、第 7 回合起才能超进化（ruleset.evolution.fromTurn），
//      所以先空推 6 个回合（advance）把回合数推过门槛，再清手牌布置样本。
//   2. 空推期间对手牌库已清空、只能疲劳：6 个回合累计 21 点疲劳伤害会打死 20 血的对手，
//      故先把对手主战者血量撑到 40。这不改规则，只是让「推回合」这个动作不会提前终局。

import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';

const ruleset = await loadRuleset('svwb');
const cards = await loadCards();
const decks = await loadDecks();
const list = Array.isArray(decks) ? decks : (decks.decks ?? []);

const MAGNIFIER = '10001210'; // 侦探的放大镜：cost 0 启动的护符
const GOLEM = '10001110'; // 不屈的剑斗士 2/2：给进化当靶子
const CHEAP5 = '10632110'; // 魔境的学生 cost 5：给「原始费用 5 以上」当样本
const CHEAP3 = '10031110'; // 闪光魔法剑士 cost 3：给「原始费用 5 以上」当反例
const TIANGIFT = '10631310'; // 天晶授予 cost 2：召唤 2 个天晶魔手
const TIANERODE = '10632310'; // 正常的侵蚀 cost 1：破坏自己的 1 个天晶魔手
const SIGIL = '90031210'; // 大地之魔片 cost 1：场上唯一的土之印护符承载者
const EVIDENCE = '90001210'; // 神域的物证 cost 1 证据·启动护符：给 when.tribe 当触发源

let fail = 0;
const check = (ok, msg) => {
  if (ok) console.log(`  ✓ ${msg}`);
  else {
    fail += 1;
    console.log(`  ✗ ${msg}`);
  }
};

const newGame = (seed) =>
  createMockAdapter({ ruleset, cards, decks: [list[0], list[1]], seed, maxTurns: 14 });

const endTurn = (ad) => ad.doAction({ type: 'END_TURN' });

const handOf = (st, name) => st.me.hand.find((c) => c.name === name) ?? null;
const costOf = (st, name) => handOf(st, name)?.cost ?? null;
const kwOf = (st, name) => handOf(st, name)?.keywords ?? [];

/**
 * 摆一个「回合数已过进化门槛」的干净局面：
 * 对手清空且主战者血撑到 40（空推时只有疲劳伤害），我方清手牌清场面、10 费。
 */
const prep = async (seed) => {
  const ad = newGame(seed);
  ad.clearHand('opponent');
  ad.clearBoard('opponent');
  ad.clearDeck('opponent');
  ad.setLeaderHealth('opponent', 40);
  for (let i = 0; i < 6; i += 1) await endTurn(ad); // 推到第 7 回合（超进化门槛）
  ad.clearHand('me');
  ad.clearBoard('me');
  ad.setResourceTo('me', 10);
  return ad;
};

// ---- 1：onAllySuperEvolve「自己的随从超进化时，费用-3」（10241110 庇护的智龙） ----
console.log('\n[1] onAllySuperEvolve：庇护的智龙 10 → 7');
{
  const ad = await prep(101);
  ad.putInHand('me', '10241110');
  ad.putUnit('me', GOLEM);
  const r = await ad.doAction({ type: 'EVOLVE', attackerIndex: 0, mode: 'super' });
  const st = await ad.readState();
  check(r.ok === true, `超进化${r.ok ? '成功' : `失败（${r.note}）`}`);
  check(costOf(st, '庇护的智龙') === 7, `费用 ${costOf(st, '庇护的智龙')}（应为 7 = 10-3）`);
}

// ---- 2：onAllySuperEvolve「费用变为 1」（10212120 妖精击剑士） ----
console.log('\n[2] onAllySuperEvolve：妖精击剑士 2 → 1（set 语义）');
{
  const ad = await prep(102);
  ad.putInHand('me', '10212120');
  ad.putUnit('me', GOLEM);
  await ad.doAction({ type: 'EVOLVE', attackerIndex: 0, mode: 'super' });
  const st = await ad.readState();
  check(costOf(st, '妖精击剑士') === 1, `费用 ${costOf(st, '妖精击剑士')}（应为 1）`);
}

// ---- 3：onAllySuperEvolve + when.costEq（10441120 玛丽亲 原始费用 3 才触发） ----
console.log('\n[3] onAllySuperEvolve + when.costEq:3：玛丽亲 2 → 0');
{
  const ad = await prep(103);
  ad.putInHand('me', '10441120');
  ad.putUnit('me', CHEAP3); // 原始费用 3
  await ad.doAction({ type: 'EVOLVE', attackerIndex: 0, mode: 'super' });
  const st = await ad.readState();
  check(costOf(st, '梅格的挚友·玛丽亲') === 0, `原始费用 3 超进化：费用 ${costOf(st, '梅格的挚友·玛丽亲')}（应为 0）`);
}
console.log('\n[3b] 同上，原始费用 2 的随从超进化不应触发');
{
  const ad = await prep(104);
  ad.putInHand('me', '10441120');
  ad.putUnit('me', GOLEM); // 原始费用 2
  await ad.doAction({ type: 'EVOLVE', attackerIndex: 0, mode: 'super' });
  const st = await ad.readState();
  check(costOf(st, '梅格的挚友·玛丽亲') === 2, `原始费用 2 超进化：费用 ${costOf(st, '梅格的挚友·玛丽亲')}（应仍为 2）`);
}

// ---- 4：普通进化不应触发 onAllySuperEvolve ----
console.log('\n[4] 普通进化不触发 onAllySuperEvolve：智龙仍 10');
{
  const ad = await prep(105);
  ad.putInHand('me', '10241110');
  ad.putUnit('me', GOLEM);
  const r = await ad.doAction({ type: 'EVOLVE', attackerIndex: 0, mode: 'normal' });
  const st = await ad.readState();
  check(r.ok === true, `普通进化${r.ok ? '成功' : `失败（${r.note}）`}`);
  check(costOf(st, '庇护的智龙') === 10, `费用 ${costOf(st, '庇护的智龙')}（应为 10）`);
}

// ---- 5：onAllyEvolve「自己的随从进化时，费用-1」（10612310 向女王献花） ----
console.log('\n[5] onAllyEvolve：向女王献花 5 → 4（普通进化）');
{
  const ad = await prep(106);
  ad.putInHand('me', '10612310');
  ad.putUnit('me', GOLEM);
  await ad.doAction({ type: 'EVOLVE', attackerIndex: 0, mode: 'normal' });
  const st = await ad.readState();
  check(costOf(st, '向女王献花') === 4, `费用 ${costOf(st, '向女王献花')}（应为 4）`);
}
console.log('\n[5b] 超进化也算「进化」，向女王献花 5 → 4');
{
  const ad = await prep(107);
  ad.putInHand('me', '10612310');
  ad.putUnit('me', GOLEM);
  await ad.doAction({ type: 'EVOLVE', attackerIndex: 0, mode: 'super' });
  const st = await ad.readState();
  check(costOf(st, '向女王献花') === 4, `费用 ${costOf(st, '向女王献花')}（应为 4）`);
}

// ---- 6：onAllyEnter + when.name「天晶魔手进入战场」（10634120 古旧天晶） ----
console.log('\n[6] onAllyEnter + when.name：天晶授予召唤 2 个天晶魔手 → 古旧天晶 10 → 8');
{
  const ad = await prep(108);
  ad.putInHand('me', '10634120');
  ad.putInHand('me', TIANGIFT);
  const st0 = await ad.readState();
  const idx = st0.me.hand.findIndex((c) => c.name === '天晶授予');
  const r = await ad.doAction({ type: 'PLAY_CARD', handIndex: idx });
  const st = await ad.readState();
  const hands = st.me.board.filter((u) => u.name === '天晶魔手').length;
  check(r.ok === true, `打出天晶授予${r.ok ? '成功' : `失败（${r.note}）`}`);
  check(hands === 2, `场上天晶魔手 ${hands} 个（应为 2）`);
  check(costOf(st, '古旧天晶·卡卢基典瑟拉') === 8, `费用 ${costOf(st, '古旧天晶·卡卢基典瑟拉')}（应为 8 = 10-2）`);
}

// ---- 7：onAllyLeave「自己的随从离开战场时，费用-1」（10113130 煌击战士·贝鲁） ----
console.log('\n[7] onAllyLeave：天晶魔手被破坏 → 贝鲁 8 → 7');
{
  const ad = await prep(109);
  ad.putInHand('me', '10113130');
  ad.putInHand('me', TIANGIFT);
  ad.putInHand('me', TIANERODE);
  let st = await ad.readState();
  await ad.doAction({ type: 'PLAY_CARD', handIndex: st.me.hand.findIndex((c) => c.name === '天晶授予') });
  st = await ad.readState();
  const before = costOf(st, '煌击战士·贝鲁');
  const r = await ad.doAction({
    type: 'PLAY_CARD',
    handIndex: st.me.hand.findIndex((c) => c.name === '正常的侵蚀'),
    targetIndex: 0,
    targetZone: 'own',
  });
  st = await ad.readState();
  const left = st.me.board.filter((u) => u.name === '天晶魔手').length;
  check(r.ok === true, `打出正常的侵蚀${r.ok ? '成功' : `失败（${r.note}）`}`);
  check(left === 1, `天晶魔手剩 ${left} 个（应为 1）`);
  check(
    costOf(st, '煌击战士·贝鲁') === before - 1,
    `贝鲁费用 ${before} → ${costOf(st, '煌击战士·贝鲁')}（应 -1）`,
  );
}

// ---- 8：onAllyEnter + when.minCost「原始费用 5 以上」（10673310 恶劣的天斧） ----
console.log('\n[8] onAllyEnter + when.minCost:5：打出 5 费随从 → 天斧 3 → 2（回合结束前）');
{
  const ad = await prep(110);
  ad.putInHand('me', '10673310');
  ad.putInHand('me', CHEAP5);
  let st = await ad.readState();
  await ad.doAction({ type: 'PLAY_CARD', handIndex: st.me.hand.findIndex((c) => c.name === '魔境的学生') });
  st = await ad.readState();
  check(costOf(st, '恶劣的天斧') === 2, `费用 ${costOf(st, '恶劣的天斧')}（应为 2）`);
  await endTurn(ad);
  st = await ad.readState();
  check(costOf(st, '恶劣的天斧') === 3, `回合结束后回到 ${costOf(st, '恶劣的天斧')}（untilEndOfTurn 应还原为 3）`);
}
console.log('\n[8b] 打出原始费用 3 的随从不触发');
{
  const ad = await prep(111);
  ad.putInHand('me', '10673310');
  ad.putInHand('me', CHEAP3);
  let st = await ad.readState();
  await ad.doAction({ type: 'PLAY_CARD', handIndex: st.me.hand.findIndex((c) => c.name === '闪光魔法剑士'), modeIndexes: [0] });
  st = await ad.readState();
  check(costOf(st, '恶劣的天斧') === 3, `费用 ${costOf(st, '恶劣的天斧')}（应仍为 3）`);
}

// ---- 9：onAllyActivate「自己【启动】护符时，费用-1」（11032110 无聊顾问） ----
console.log('\n[9] onAllyActivate：启动放大镜 → 无聊顾问 4 → 3');
{
  const ad = await prep(112);
  ad.putInHand('me', '11032110');
  ad.putAmulet('me', MAGNIFIER);
  const r = await ad.doAction({ type: 'ACTIVATE', amuletIndex: 0 });
  const st = await ad.readState();
  check(r.ok === true, `启动护符${r.ok ? '成功' : `失败（${r.note}）`}`);
  check(costOf(st, '无聊顾问') === 3, `费用 ${costOf(st, '无聊顾问')}（应为 3）`);
}

// ---- 10：onPlayCard「自己使用卡牌时，回合结束前费用-1」（10914120 香风的变貌·飞燕） ----
console.log('\n[10] onPlayCard：打出天晶授予 → 香风的变貌 9 → 8（回合结束前）');
{
  const ad = await prep(113);
  ad.putInHand('me', '10914120');
  ad.putInHand('me', TIANGIFT);
  let st = await ad.readState();
  await ad.doAction({ type: 'PLAY_CARD', handIndex: st.me.hand.findIndex((c) => c.name === '天晶授予') });
  st = await ad.readState();
  check(costOf(st, '香风的变貌·飞燕') === 8, `费用 ${costOf(st, '香风的变貌·飞燕')}（应为 8）`);
  await endTurn(ad);
  st = await ad.readState();
  check(costOf(st, '香风的变貌·飞燕') === 9, `回合结束后回到 ${costOf(st, '香风的变貌·飞燕')}（应为 9）`);
}

// ---- 11：onEarthRite「自己发动【土之秘术】时，费用-1」（10731310 召唤仆从） ----
console.log('\n[11] onEarthRite：发动土之秘术 → 召唤仆从 4 → 3');
{
  const ad = await prep(114);
  ad.putAmulet('me', SIGIL); // 土之印的承载者：场上没土之印护符时「土之印+N」无处可加
  ad.putInHand('me', '10731310'); // A：用来加土之印
  ad.putInHand('me', '10731310'); // B：观察对象
  ad.putInHand('me', CHEAP3); // 闪光魔法剑士：【土之秘术】模式会消耗 1 个土之印
  let st = await ad.readState();
  const idxA = st.me.hand.findIndex((c) => c.name === '召唤仆从');
  const rA = await ad.doAction({ type: 'PLAY_CARD', handIndex: idxA });
  st = await ad.readState();
  check(rA.ok === true, `打出召唤仆从 A${rA.ok ? '成功' : `失败（${rA.note}）`}`);
  check(st.me.earthRiteFired === 0, `A 只加土之印、未发动秘术：earthRiteFired=${st.me.earthRiteFired}（应为 0）`);
  const midCosts = st.me.hand.filter((c) => c.name === '召唤仆从').map((c) => c.cost);
  check(midCosts.length === 1 && midCosts[0] === 4, `未发动秘术时 B 的费用 ${midCosts.join(',')}（应为 4）`);
  const rB = await ad.doAction({
    type: 'PLAY_CARD',
    handIndex: st.me.hand.findIndex((c) => c.name === '闪光魔法剑士'),
    modeIndexes: [1],
  });
  st = await ad.readState();
  const afterCosts = st.me.hand.filter((c) => c.name === '召唤仆从').map((c) => c.cost);
  check(rB.ok === true, `打出闪光魔法剑士（模式2 消耗土之秘术）${rB.ok ? '成功' : `失败（${rB.note}）`}`);
  check(st.me.earthRiteFired >= 1, `发动秘术后 earthRiteFired=${st.me.earthRiteFired}（应 ≥1）`);
  check(afterCosts[0] === 3, `发动秘术后 B 的费用 ${afterCosts.join(',')}（应为 3）`);
}

// ---- 12：onTurnEnd 无条件「自己的回合结束时，费用-1」（90014320 绝命的痛击） ----
console.log('\n[12] onTurnEnd：绝命的痛击 6 → 5 → 4（永久累积）');
{
  const ad = await prep(115);
  ad.putInHand('me', '90014320');
  await endTurn(ad);
  let st = await ad.readState();
  check(costOf(st, '绝命的痛击') === 5, `第一个回合结束后 ${costOf(st, '绝命的痛击')}（应为 5）`);
  ad.setResourceTo('me', 10);
  await endTurn(ad);
  st = await ad.readState();
  check(costOf(st, '绝命的痛击') === 4, `第二个回合结束后 ${costOf(st, '绝命的痛击')}（应为 4，永久减费不被回合结束还原）`);
}

// ---- 13：onTurnEnd + gate counter combo（10913310 绯岸橙醉 连击 3） ----
console.log('\n[13] onTurnEnd + gate【连击_3】：绯岸橙醉 4 → 3');
{
  const ad = await prep(116);
  ad.putInHand('me', '10913310');
  ad.setCounterTo('me', 'combo', 3);
  await endTurn(ad);
  const st = await ad.readState();
  check(costOf(st, '绯岸橙醉') === 3, `连击 3：费用 ${costOf(st, '绯岸橙醉')}（应为 3）`);
}
console.log('\n[13b] 连击不足 3 不触发');
{
  const ad = await prep(117);
  ad.putInHand('me', '10913310');
  await endTurn(ad);
  const st = await ad.readState();
  check(costOf(st, '绯岸橙醉') === 4, `连击 0：费用 ${costOf(st, '绯岸橙醉')}（应仍为 4）`);
}

// ---- 14：onTurnEnd + gate selfLifeMax（10954120 伽罗塔德 对 泽特 生命 12 以下） ----
console.log('\n[14] onTurnEnd + gate selfLifeMax:12：伽罗塔德 8 → 7');
{
  const ad = await prep(118);
  ad.putInHand('me', '10954120');
  ad.setLeaderHealth('me', 12);
  await endTurn(ad);
  const st = await ad.readState();
  check(costOf(st, '伽罗塔德 对 泽特') === 7, `生命 12：费用 ${costOf(st, '伽罗塔德 对 泽特')}（应为 7）`);
}
console.log('\n[14b] 生命 20 不触发');
{
  const ad = await prep(119);
  ad.putInHand('me', '10954120');
  ad.setLeaderHealth('me', 20);
  await endTurn(ad);
  const st = await ad.readState();
  check(costOf(st, '伽罗塔德 对 泽特') === 8, `生命 20：费用 ${costOf(st, '伽罗塔德 对 泽特')}（应仍为 8）`);
}

// ---- 15：onEnemySuperEvolve 只认「对手的」超进化（10302110 / 10303110） ----
console.log('\n[15] onEnemySuperEvolve：自己超进化不应触发自己手牌里的这两张');
{
  const ad = await prep(120);
  ad.putInHand('me', '10302110'); // 抗拒叹息之人：卡面只有【守护】
  ad.putInHand('me', '10303110'); // 充满勇气之人：卡面只有【突进】
  ad.putUnit('me', GOLEM);
  await ad.doAction({ type: 'EVOLVE', attackerIndex: 0, mode: 'super' });
  const st = await ad.readState();
  check(!kwOf(st, '抗拒叹息之人').includes('毁灭'), `抗拒叹息之人关键词 ${kwOf(st, '抗拒叹息之人').join('/')}（不应含毁灭）`);
  check(!kwOf(st, '充满勇气之人').includes('疾驰'), `充满勇气之人关键词 ${kwOf(st, '充满勇气之人').join('/')}（不应含疾驰）`);
}
console.log('[15b] 正例（对手侧超进化）依赖对手 AI 自己超进化，离线不可定点，故不在此断言');

// ---- 16：证据系手牌被动的原文语义（11021110 纯真卖报人：交换攻防并 +1 攻） ----
console.log('\n[16] 证据系 onAllyActivate + when.tribe：启动证据护符后纯真卖报人身材翻转');
{
  const ad = await prep(121);
  ad.putInHand('me', '11021110'); // 纯真卖报人 2/1
  const st0 = await ad.readState();
  const c0 = handOf(st0, '纯真卖报人');
  ad.putAmulet('me', EVIDENCE); // 证据·启动护符：when.tribe 判的是被启动的这张护符
  const r = await ad.doAction({ type: 'ACTIVATE', amuletIndex: 0 });
  const st = await ad.readState();
  const c1 = handOf(st, '纯真卖报人');
  check(r.ok === true, `启动护符${r.ok ? '成功' : `失败（${r.note}）`}`);
  check(
    c0 && c1 && c0.attack === 2 && c0.health === 1,
    `初始身材 ${c0?.attack}/${c0?.health}（应为 2/1）`,
  );
  check(
    c1 && c1.attack === 2 && c1.health === 2,
    `启动后身材 ${c1?.attack}/${c1?.health}（交换 2/1 → 1/2 再 +1 攻 → 2/2）`,
  );
}

console.log(`\n${fail === 0 ? '全部通过' : `失败 ${fail} 项`}`);
process.exit(fail === 0 ? 0 : 1);
