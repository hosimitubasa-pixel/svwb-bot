// 探针：最后 6 张「需新机制」卡在真实对局里是否真的接上了引擎。
//
// 每张卡对应一条**新开的通道**，通道没接上时卡面正文会静默变成空效果
// （数据里写了键、引擎不认，读出来就是 0），所以每块都用「变量」做判据，
// 而不是只断言「打出成功了」。
//
//   1. 10513310 优雅的虫风花   `draw[].countSpec`          X = 【连击】（X=0 必须抽 0 张）
//   后续卡在实现时逐块补齐。
//
// 做法与其余 eval_*_live 一致：离线点名摆局面（putInHand / putUnit / setCounterTo），
// 不走抽牌定序，避免断言跟着牌序漂移。

import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';
// 第 5 块要直接喂门槛函数（浅模拟没有手牌投影，只能这样验口径）。
import { gatePasses } from '../src/core/dynamic.js';

const ruleset = await loadRuleset('svwb');
const cards = await loadCards();
const decks = await loadDecks();
const list = Array.isArray(decks) ? decks : (decks.decks ?? []);

const BUG = '10513310'; // 优雅的虫风花：精灵法术 3 费，抽取X张，X = 连击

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

/** 手牌里**最后一张**指定卡名（同名卡以探针塞进去的那张为准）。 */
const lastOf = (hand, name) => {
  for (let i = hand.length - 1; i >= 0; i -= 1) if (hand[i].name === name) return { i, c: hand[i] };
  return null;
};

const playByName = async (ad, name) => {
  const st = await ad.readState();
  const h = lastOf(st.me.hand, name);
  if (!h) return { err: `no_${name}` };
  const r = await ad.doAction({ type: 'PLAY_CARD', handIndex: h.i, cardId: h.c.cardId });
  return r.ok ? { ok: true } : { err: r.note ?? 'play_failed' };
};

// ---- 1/6：draw.countSpec——X 取【连击】，本卡自身计入 ----
console.log('\n[1] 优雅的虫风花：抽取X张，X = 自己的【连击】');
{
  // 口径：PLAY_CARD 计数器在**效果之前**累加（mock-game.js 里 resolveDrawOps 排在
  // bumpCounters 之后），所以打出的这一张本身已经计进【连击】——与 svwb 的
  //「本回合已使用的卡牌张数，含此卡」一致。于是 combo 设 2、打出后读到 3，抽 3 张。
  const a = newGame(5);
  a.clearHand('me');
  a.putInHand('me', BUG);
  a.setResourceTo('me', 10);
  a.setCounterTo('me', 'combo', 2);
  const d0 = (await a.readState()).me.deckCount;
  const r = await playByName(a, '优雅的虫风花');
  const st = await a.readState();
  check(r.ok === true, `打出优雅的虫风花${r.ok ? '' : `（${r.err}）`}`);
  check(st.me.hand.length === 3, `此前 2 张 + 本卡 = 3 → 手牌 3 张，实得 ${st.me.hand.length}`);
  check(d0 - st.me.deckCount === 3, `牌库被抽走 3 张（${d0} → ${st.me.deckCount}）`);

  // 本回合第一张牌：连击 1，抽 1 张。这一格同时守住「兜底成 1 张」的巧合——
  // 若 countSpec 通道没接上，count 缺省会兜底成 1，这里照样通过，所以必须靠上格区分。
  const b = newGame(5);
  b.clearHand('me');
  b.putInHand('me', BUG);
  b.setResourceTo('me', 10);
  b.setCounterTo('me', 'combo', 0);
  const d1 = (await b.readState()).me.deckCount;
  const r2 = await playByName(b, '优雅的虫风花');
  const st2 = await b.readState();
  check(r2.ok === true, `连击 0 时打出${r2.ok ? '' : `（${r2.err}）`}`);
  check(st2.me.hand.length === 1, `连击 1（含本卡）→ 手牌 1 张，实得 ${st2.me.hand.length} 张`);
  check(d1 - st2.me.deckCount === 1, `牌库被抽走 1 张（${d1} → ${st2.me.deckCount}）`);

  // 计数器值不合法（负数）时整条 op 跳过：宁可这张牌没效果，也不能凭空抽几张。
  const c = newGame(5);
  c.clearHand('me');
  c.putInHand('me', BUG);
  c.setResourceTo('me', 10);
  c.setCounterTo('me', 'combo', -5);
  const d2 = (await c.readState()).me.deckCount;
  const r3 = await playByName(c, '优雅的虫风花');
  const st3 = await c.readState();
  check(r3.ok === true, `非法计数值时打出${r3.ok ? '' : `（${r3.err}）`}`);
  check(st3.me.hand.length === 0, `认不出就整条跳过 → 手牌 ${st3.me.hand.length} 张`);
  check(st3.me.deckCount === d2, `牌库未被消耗（${d2} → ${st3.me.deckCount}）`);

  // (c) 查表口径：数据里必须是 counter 形状，且计数器在 ruleset 声明过
  const cardList = Array.isArray(cards) ? cards : (cards.cards ?? []);
  const card = cardList.find((c) => String(c.id) === BUG);
  const spec = card?.effects?.onPlay?.draw?.[0]?.countSpec;
  check(spec?.counter === 'combo', `卡表 countSpec.counter = ${spec?.counter}（应为 combo）`);
  check(
    Object.prototype.hasOwnProperty.call(ruleset.counters ?? {}, String(spec?.counter)),
    `counters 声明表里有 ${spec?.counter}（否则整条 op 会被跳过）`,
  );
}

// ---- 2/6：10953310 驱逐死神——给已有单位挂一条「同名召唤」谢幕曲 ----
// 授予通道（grantDeathSummon，引擎里原本只有纹章在用，数据侧 0 引用）与死亡侧的
// 兑现（adapter resolveLastWords / 浅模拟 simLastWords 都读 u.deathSummonSelf）是
// 分开的两处，任何一处断掉，卡面都会静默变成「什么都没发生」。
// 判据刻意用**行为**而不是内部字段：破坏 → 该随从的位置上出现一只同名同身材的随从。
console.log('\n[2] 驱逐死神：选择的随从获得『谢幕曲：召唤1个同名随从』');
{
  const GIVER = '10953310'; // 驱逐死神（梦魇法术 2 费）
  const TARGET = '10001130'; // 激震的歌利亚（中立 4/5，本身没有谢幕曲）
  const KILLER = '10052310'; // 捕食灵魂（破坏自己的 1 个随从，抽 2 张）

  const playByNameAt = async (ad, name, targetIndex) => {
    const st = await ad.readState();
    const h = lastOf(st.me.hand, name);
    if (!h) return { err: `no_${name}` };
    const r = await ad.doAction({ type: 'PLAY_CARD', handIndex: h.i, targetIndex, cardId: h.c.cardId });
    return r.ok ? { ok: true } : { err: r.note ?? 'play_failed' };
  };

  // (a) 挂上谢幕曲 → 被破坏时召唤同名随从
  const a = newGame(7);
  a.clearHand('me');
  a.clearBoard('me');
  const tName = a.putUnit('me', TARGET);
  a.putInHand('me', GIVER);
  a.putInHand('me', KILLER);
  a.putInHand('me', KILLER);
  a.setResourceTo('me', 10);
  const before = await a.readState();
  check(before.me.board.length === 1 && before.me.board[0].name === tName, `摆好样本：场上 1 只 ${tName}`);

  const g1 = await playByNameAt(a, '驱逐死神', 0);
  const mid = await a.readState();
  check(g1.ok === true, `打出驱逐死神${g1.ok ? '' : `（${g1.err}）`}`);
  check(mid.me.board.length === 1 && mid.me.board[0].name === tName, `授予是挂上去，不立死：${tName} 仍在场`);

  const k1 = await playByNameAt(a, '捕食灵魂', 0);
  const after1 = await a.readState();
  check(k1.ok === true, `打出捕食灵魂（点自己那只）${k1.ok ? '' : `（${k1.err}）`}`);
  check(
    after1.me.board.length === 1 && after1.me.board[0].name === tName,
    `谢幕曲召回同名随从：场上 ${after1.me.board.length} 只（${after1.me.board.map((u) => u.name).join('、') || '空'}）`,
  );
  check(
    after1.me.board[0]?.health === 5 && after1.me.board[0]?.attack === 4,
    `召回来的是授予时的快照身材 ${after1.me.board[0]?.attack}/${after1.me.board[0]?.health}（应为 4/5）`,
  );

  // (b) 召回来的那只**不再**带这条谢幕曲（授予挂在原实例上，不自我复制）
  const k2 = await playByNameAt(a, '捕食灵魂', 0);
  const after2 = await a.readState();
  check(k2.ok === true, `再把召回来的那只破坏掉${k2.ok ? '' : `（${k2.err}）`}`);
  check(after2.me.board.length === 0, `不继承授予 → 场上 ${after2.me.board.length} 只（若继承会无限同名召唤）`);

  // (c) 对照：没被授予时，同样破坏 → 场上就该是空的（证明召唤来自这条授予）
  const b = newGame(7);
  b.clearHand('me');
  b.clearBoard('me');
  b.putUnit('me', TARGET);
  b.putInHand('me', KILLER);
  b.setResourceTo('me', 10);
  const k3 = await playByNameAt(b, '捕食灵魂', 0);
  const ctrl = await b.readState();
  check(k3.ok === true, `对照组：直接破坏${k3.ok ? '' : `（${k3.err}）`}`);
  check(ctrl.me.board.length === 0, `未授予时不召唤，场上 ${ctrl.me.board.length} 只`);

  // (d) 查表口径：数据键必须落在引擎认的那个名字上
  const cardList2 = Array.isArray(cards) ? cards : (cards.cards ?? []);
  const c2 = cardList2.find((x) => String(x.id) === GIVER);
  check(
    c2?.effects?.onPlay?.grantDeathSummon?.[0]?.to === 'selfFollowerChosen',
    `卡表 grantDeathSummon.to = ${c2?.effects?.onPlay?.grantDeathSummon?.[0]?.to}（应为 selfFollowerChosen）`,
  );
}

// ---- 3/6：10961110 条规成员——「自己的主战者回复时，本随从进化」 ----
// 这个时点在引擎里原本不存在（回复生命只有数值结算，没有广播）。机制侧只提供
// 「哪一方的主战者真的涨了血」这一个信号，条件「若为自己的回合」按 onVanish 的
// 既有口径由 g.activePlayer 判——所以下面同时验「自己回合内会进化」与
// 「一点都没回复（满血）时不算回复」两条。
console.log('\n[3] 条规成员：自己主战者回复时进化');
{
  const SENTRY = '10961110'; // 条规成员（主教 2/2 守护）
  const HEAL = '90021320'; // 黄金之杯（1 费法术，回复自己主战者 2 点）

  // (a) 掉了血再回复 → 进化
  const a = newGame(11);
  a.clearHand('me');
  a.clearBoard('me');
  a.putUnit('me', SENTRY);
  a.putInHand('me', HEAL);
  a.setResourceTo('me', 10);
  a.setLeaderHealth('me', 10);
  const b0 = await a.readState();
  check(b0.me.board.length === 1 && b0.me.board[0].evolved !== true, `样本：未进化的条规成员 ${b0.me.board[0]?.attack}/${b0.me.board[0]?.health}`);
  const h1 = await playByName(a, '黄金之杯');
  const b1 = await a.readState();
  check(h1.ok === true, `打出黄金之杯${h1.ok ? '' : `（${h1.err}）`}`);
  check(b1.me.health === 12, `主战者 10 → ${b1.me.health}（回复 2）`);
  check(b1.me.board[0]?.evolved === true, `主战者回复后本随从进化（evolved=${b1.me.board[0]?.evolved}）`);
  check(
    b1.me.board[0]?.attack === 4 && b1.me.board[0]?.health === 4,
    `进化后身材 ${b1.me.board[0]?.attack}/${b1.me.board[0]?.health}（应为 4/4）`,
  );

  // (b) 满血时打同一张牌：FAQ「灼热的安纳提玛·班德奈特」确认回 0 点也算「回复时」→ 触发进化
  const b = newGame(11);
  b.clearHand('me');
  b.clearBoard('me');
  b.putUnit('me', SENTRY);
  b.putInHand('me', HEAL);
  b.setResourceTo('me', 10);
  b.setLeaderHealth('me', 20);
  const h2 = await playByName(b, '黄金之杯');
  const b2 = await b.readState();
  check(h2.ok === true, `满血打出黄金之杯${h2.ok ? '' : `（${h2.err}）`}`);
  check(b2.me.health === 20, `满血封顶：主战者 ${b2.me.health}`);
  check(b2.me.board[0]?.evolved === true, `满血回血仍触发回复时（evolved=${b2.me.board[0]?.evolved}）`);

  // (c) 查表口径
  const cardList3 = Array.isArray(cards) ? cards : (cards.cards ?? []);
  const c3 = cardList3.find((x) => String(x.id) === SENTRY);
  check(
    Array.isArray(c3?.effects?.onLeaderHeal?.ally?.selfEvolve),
    `卡表 onLeaderHeal.ally.selfEvolve 存在（缺这一支会掉进 onPlay 兜底）`,
  );
}

// ---- 4/6：结算期「从牌组随机变身」——法术变身随从 / 【启动】变身手牌 ----
console.log('\n[4] 壮美的明越花（变身自己牌组随从）/ 被侵略的世界（手牌变对手牌组卡）');
{
  // 口径：「变身为牌组中随机1张…的复制」是**复制**，牌组不因此减少（不是检索）。
  // 探针用 clearDeck + putDeck 把随机池收敛到 1 张，「随机」就退化成确定，断言才钉得住；
  // 否则只能断言「变了」，变错了也看不出来。
  const DECK_MINION = '10311120'; // 妖精剑的后继者 = 2 费 1/3，无能力
  const DECK_SPELL = '10021310'; // 女仆的礼仪 = 2 费法术（用来验 filter:'minion'）
  const TOKEN = '90031110'; // 泥尘巨像 = 2/2，牌组里不会有，拿它当「变身前的样子」

  // (a) 池里只有 1 张随从：两只随从**各自**掷一次，都变成它（FAQ：可以变成同一张，不分池）
  const a = newGame(5);
  a.clearHand('me');
  a.clearBoard('me');
  a.clearDeck('me');
  a.putDeck('me', DECK_MINION);
  a.putDeck('me', DECK_MINION);
  a.putUnit('me', TOKEN);
  a.putUnit('me', TOKEN);
  a.putInHand('me', '10533310');
  a.setResourceTo('me', 10);
  const a0 = await a.readState();
  check(
    a0.me.board.length === 2 && a0.me.board.every((u) => u.attack === 2 && u.health === 2),
    `样本：两只 ${a0.me.board.map((u) => `${u.attack}/${u.health}`).join('、')} 泥尘巨像`,
  );
  const ra = await playByName(a, '壮美的明越花');
  const a1 = await a.readState();
  check(ra.ok === true, `打出壮美的明越花${ra.ok ? '' : `（${ra.err}）`}`);
  check(a1.me.board.length === 2, `场上仍是 2 只（变身不增减数量），实得 ${a1.me.board.length}`);
  check(
    a1.me.board.every((u) => u.name === '妖精剑的后继者'),
    `两只都在结算期变身成牌组那一张（${a1.me.board.map((u) => u.name).join('、')}）`,
  );
  check(
    a1.me.board.every((u) => u.attack === 1 && u.health === 3),
    `身材取副本 ${a1.me.board.map((u) => `${u.attack}/${u.health}`).join('、')}（应为 1/3）`,
  );
  check(a1.me.deckCount === 2, `复制不消耗牌组：牌库 ${a0.me.deckCount} → ${a1.me.deckCount}`);

  // (b) 反向：池里只有法术时**一张都不变**——这条才真正验到 filter:'minion'。
  //     若 filter 被忽略，法术卡也会被当成副本塞到场上的随从身上。
  const b = newGame(5);
  b.clearHand('me');
  b.clearBoard('me');
  b.clearDeck('me');
  b.putDeck('me', DECK_SPELL);
  b.putUnit('me', TOKEN);
  b.putInHand('me', '10533310');
  b.setResourceTo('me', 10);
  const rb = await playByName(b, '壮美的明越花');
  const b1 = await b.readState();
  check(rb.ok === true, `无随从池时打出${rb.ok ? '' : `（${rb.err}）`}`);
  check(b1.me.board.length === 1 && b1.me.board[0]?.name === '泥尘巨像', `池里没有随从 → 不变身（${b1.me.board[0]?.name}）`);
  check(b1.me.board[0]?.attack === 2 && b1.me.board[0]?.health === 2, `身材保持 2/2（${b1.me.board[0]?.attack}/${b1.me.board[0]?.health}）`);

  // (c) 护符【启动】：点名手牌 index → 那张变成**对手**牌组里的随机1张的复制
  const AMULET = '10602210';
  const c = newGame(5);
  c.clearHand('me');
  c.clearDeck('opponent');
  c.putDeck('opponent', '10022110'); // 王室御用车夫 = 1/2
  c.putInHand('me', DECK_SPELL);
  c.putInHand('me', '10001110'); // 不屈的剑斗士 = 2/2
  c.putAmulet('me', AMULET);
  c.setResourceTo('me', 5);
  const rc = await c.doAction({ type: 'ACTIVATE', amuletIndex: 0, cardId: AMULET, handIndex: 1 });
  const c1 = await c.readState();
  check(rc.ok === true, `启动被侵略的世界${rc.ok ? '' : `（${rc.note ?? 'activate_failed'}）`}`);
  check(c1.me.hand.length === 2, `手牌张数不变（变身不是抽牌），实得 ${c1.me.hand.length}`);
  check(c1.me.hand[0]?.name === '女仆的礼仪', `没被点名的第 1 张不动（${c1.me.hand[0]?.name}）`);
  check(c1.me.hand[1]?.name === '王室御用车夫', `被点名的第 2 张变成对手牌组那张（${c1.me.hand[1]?.name}）`);
  check(c1.opponent.deckCount === 1, `对手牌库未被抽走（${c1.opponent.deckCount} 张）`);

  // (d) 反向：对手牌库空 → 无名可随机，整条 op 跳过，手牌原样（不凭空造一张卡）
  const d = newGame(5);
  d.clearHand('me');
  d.clearDeck('opponent');
  d.putInHand('me', DECK_SPELL);
  d.putInHand('me', '10001110');
  d.putAmulet('me', AMULET);
  d.setResourceTo('me', 5);
  const rd = await d.doAction({ type: 'ACTIVATE', amuletIndex: 0, cardId: AMULET, handIndex: 1 });
  const d1 = await d.readState();
  check(rd.ok === true, `对手牌库空时启动${rd.ok ? '' : `（${rd.note ?? 'activate_failed'}）`}`);
  check(
    d1.me.hand.length === 2 && d1.me.hand[1]?.name === '不屈的剑斗士',
    `无名可随机 → 手牌原样（${d1.me.hand.map((x) => x.name).join('、')}）`,
  );

  // (e) 向后兼容：决策层不点名（越界 index）时退化成确定挑选，仍恰好变 1 张——
  //     否则这条通道在真实对局里会永远落空（legality 没有手牌选择这一维）。
  const e = newGame(5);
  e.clearHand('me');
  e.clearDeck('opponent');
  e.putDeck('opponent', '10022110');
  e.putInHand('me', DECK_SPELL);
  e.putInHand('me', '10001110');
  e.putAmulet('me', AMULET);
  e.setResourceTo('me', 5);
  const re = await e.doAction({ type: 'ACTIVATE', amuletIndex: 0, cardId: AMULET, handIndex: 99 });
  const e1 = await e.readState();
  check(re.ok === true, `非法手牌索引时启动${re.ok ? '' : `（${re.note ?? 'activate_failed'}）`}`);
  check(
    e1.me.hand.filter((x) => x.name === '王室御用车夫').length === 1 && e1.me.hand.length === 2,
    `退化为确定挑选 → 恰好 1 张变身（${e1.me.hand.map((x) => x.name).join('、')}）`,
  );

  // (f) 查表口径：两条通道的数据形状（引擎不认的键会静默算出 0 效果）
  const cardList4 = Array.isArray(cards) ? cards : (cards.cards ?? []);
  const tr = cardList4.find((x) => String(x.id) === '10533310')?.effects?.onPlay?.transformRandom?.[0];
  check(tr?.to === 'selfFollowerAll' && tr?.deck === 'self' && tr?.filter === 'minion', `卡表 transformRandom = ${JSON.stringify(tr)}`);
  const th = cardList4.find((x) => String(x.id) === AMULET)?.effects?.activate?.onActivate?.transformHand?.[0];
  check(
    th?.pick === 'chosen' && th?.into?.fromDeck === 'foe',
    `卡表 transformHand = ${JSON.stringify(th)}（来源必须是对手牌组）`,
  );
}

// ---- 6/6：handTopCostSumGtFoe——跨方手牌「原始费用最大的3张」合计比较 ----
console.log('\n[5] 手持军配团扇的伟丈夫：进化时按双方手牌费用合计决定是否全场破坏');
{
  const CARD_E = '10502120'; // 4 费 4/5 中立随从
  const COST7 = '10533310'; // 7 费法术（壮美的明越花）
  const COST3 = '10341310'; // 3 费法术（雷霆之怒）
  const COST1 = '10021110'; // 1 费随从（须臾剑士）
  const FOE_A = '10001110'; // 不屈的剑斗士 2/2
  // 对手场面上的第二只必须**没有谢幕曲**：王室御用车夫（10022110）被破坏时会留下一个
  //「骑士」token，场面数就不会归零——那是卡面自身的正确行为，会让本块断言误报。
  const FOE_B = '10021110'; // 须臾剑士 1/1

  // 推到「我方回合且进化已解禁、且有进化点」。END_TURN 期间对手会自己打完整个回合，
  // 所以场面与手牌都在**推进之后**才摆，否则会被对手的行动冲掉。
  const ready = async (ad) => {
    for (let i = 0; i < 10; i += 1) {
      const st = await ad.readState();
      if (st.turn >= 5 && st.me.epRemaining > 0) return st;
      await ad.doAction({ type: 'END_TURN' });
    }
    return ad.readState();
  };
  // 摆一个「我方 1 只（待进化）+ 对手 2 只 + 双方给定手牌」的局面并进化。
  const scenario = async (seed, ownHand, foeHand) => {
    const ad = newGame(seed);
    const st = await ready(ad);
    ad.clearBoard('me');
    ad.clearBoard('opponent');
    ad.clearHand('me');
    ad.clearHand('opponent');
    ad.putUnit('me', CARD_E);
    ad.putUnit('opponent', FOE_A);
    ad.putUnit('opponent', FOE_B);
    for (const id of ownHand) ad.putInHand('me', id);
    for (const id of foeHand) ad.putInHand('opponent', id);
    const r = await ad.doAction({ type: 'EVOLVE', attackerIndex: 0, mode: 'normal' });
    const after = await ad.readState();
    return { r, after, st };
  };

  // (a) 我方 7 费 > 对手 2 费 → 条件成立 → 对手随从全灭
  const a = await scenario(11, [COST7], ['10061120']);
  check(a.r.ok === true, `进化被受理${a.r.ok ? '' : `（${a.r.note ?? 'evolve_failed'}）`}`);
  check(a.after.me.board[0]?.evolved === true, `源随从已进化（evolved=${a.after.me.board[0]?.evolved}）`);
  check(
    a.after.me.board[0]?.attack === 6 && a.after.me.board[0]?.health === 7,
    `进化后身材 6/7（应为 6/7，实得 ${a.after.me.board[0]?.attack}/${a.after.me.board[0]?.health}）`,
  );
  check(
    a.after.opponent.board.length === 0,
    `7 费 > 2 费 → 对手随从全灭（剩 ${a.after.opponent.board.length} 只）`,
  );

  // (b) 我方 1 费 < 对手 7 费 → 条件不成立 → 对手随从原封不动
  const b = await scenario(12, [COST1], [COST7]);
  check(b.r.ok === true, `进化被受理${b.r.ok ? '' : `（${b.r.note ?? 'evolve_failed'}）`}`);
  check(
    b.after.opponent.board.length === 2,
    `1 费 < 7 费 → 对手随从不动（剩 ${b.after.opponent.board.length} 只）`,
  );

  // (c) 双方都空手牌：0 > 0 不成立 → 不许「空手牌就算达成」而白炸一场
  const c = await scenario(13, [], []);
  check(c.r.ok === true, `进化被受理${c.r.ok ? '' : `（${c.r.note ?? 'evolve_failed'}）`}`);
  check(
    c.after.opponent.board.length === 2,
    `双方空手牌 0 > 0 不成立 → 对手随从不动（剩 ${c.after.opponent.board.length} 只）`,
  );

  // (d) 只取**最大 3 张**，且「大于」不含相等：我方 [7,1,1,1] 前3=9，对手 [3,3,3]=9。
  //     若实现错误地把第 4 张也加进来（10 > 9）就会白炸——这条专门盯这个错法。
  const d = await scenario(14, [COST7, COST1, COST1, COST1], [COST3, COST3, COST3]);
  check(d.r.ok === true, `进化被受理${d.r.ok ? '' : `（${d.r.note ?? 'evolve_failed'}）`}`);
  check(
    d.after.opponent.board.length === 2,
    `前3张 9 vs 9 相等不成立 → 对手随从不动（剩 ${d.after.opponent.board.length} 只）`,
  );

  // (e) 门槛函数口径：读**原始**费用（cost 被改写成 0 时仍按 originalCost 算），
  //     且拿不到双方手牌时一律不成立（浅模拟/合法性枚举方向是漏算）。
  const gate = { src: 'handTopCostSumGtFoe', top: 3 };
  check(
    gatePasses(gate, {}, null, {}, null) === false,
    '缺 handCards 时门槛不成立（浅模拟方向：漏算）',
  );
  check(
    gatePasses(gate, {}, null, {}, { handCards: { own: [{ cost: 0, originalCost: 5 }], foe: [] } }) === true,
    '原始费用优先于当前费用（cost=0 但 originalCost=5 时计入 5）',
  );
  check(
    gatePasses(gate, {}, null, {}, { handCards: { own: [{ originalCost: 2 }], foe: [{ originalCost: 2 }] } }) === false,
    '合计相等时不成立（「大于」不是「大于等于」）',
  );
  check(
    gatePasses(
      { all: [gate] },
      {},
      null,
      {},
      { handCards: { own: [{ originalCost: 9 }], foe: [] } },
    ) === true,
    '组合门槛（all）把 ctx 透传下去，不被中间层吃掉',
  );

  // (f) 查表口径：引擎不认的键会静默算出 0 效果，所以形状也要断言
  const cardList5 = Array.isArray(cards) ? cards : (cards.cards ?? []);
  const de = cardList5.find((x) => String(x.id) === CARD_E)?.effects?.onEvolve?.destroy?.[0];
  check(
    de?.to === 'enemyFollowerAll' && de?.gate?.src === 'handTopCostSumGtFoe' && de?.gate?.top === 3,
    `卡表 onEvolve.destroy = ${JSON.stringify(de)}`,
  );
}

console.log(fail === 0 ? '\n全部通过' : `\n失败 ${fail} 项`);
process.exit(fail === 0 ? 0 : 1);
