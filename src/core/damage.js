// 伤害结算的唯一实现。
//
// 为什么必须只有一份：候选评分走 core/legality.js 的浅模拟，真实对局走
// adapter/mock-game.js。两处各写一套伤害逻辑，评分依据的模拟就会和真实对局
// 算得不一样，而且**不会报错**——只是评分悄悄偏了，选出来的动作越来越差。
// projectUnit / effectiveCost 已经用同样的理由收敛到 dynamic.js。
//
// 职责边界：本文件只改「主战者与场上随从的血量」。墓地累加、对局结束判定
// 属于引擎职责，留在 adapter —— 浅模拟不需要它们。
//
// 与 effects.js 的分工：
//   effects.js  声明要做什么（纯语义，无副作用）
//   damage.js   把它落到谁身上（有副作用，只碰血量）

import {
  resolveValue,
  bumpCounters,
  evolveByEffect,
  gatePasses,
  gateSatisfied,
  payConsumeGate,
  addCounter,
  earthSigilKeyword,
  earthSigilTotal,
  addEarthSigil,
  consumeEarthSigil,
  cardXValue,
  bumpHandCounters,
  cardCounterNames,
} from './dynamic.js';
import { gainEmblem, removeEmblem } from './emblem.js';
// 规则层状态（攻击限制两维、是否拥有【谢幕曲】）。放在 core/states.js 里而不是各引擎内部，
// 是因为 legality 与 mock-game 必须判得一模一样。
import { hasLastWords, attackPolicyOf, leaderDamageUpOf, LEADER_DAMAGE_UP_MAX, SUPER_EVOLVE_IMMUNE } from './states.js';

/** 单位是否带某个场面标记。grants 可能缺失（早于关键词落地的单位），故兜底。 */
// 与 core/states.js 的 `has` 同一口径：tempGrants（带时限授予）与 grants 一视同仁。
// 只查 grants 会让「回合结束前获得 X」这类授予在**本回合内**失效——例如超进化随从的
// 当回合免伤，判定写在 damageUnit 里，漏读 tempGrants 就等于这条规则不存在。
const has = (u, mark) => (u.grants ?? []).includes(mark) || (u.tempGrants ?? []).includes(mark);

/**
 * 求值一个动态数值来源。
 *
 * 卡面写「造成X点伤害，X为本随从的攻击力」时，提取期拿不到攻击力——那要等
 * 这张牌真的上场。所以提取期只记录来源，结算期才求值。
 *
 * 认得的来源三类：
 *   场面读值（ref）：本卡自身攻击力、本卡费用、双方随从总数、敌我随从数之差、
 *                    自己的手牌中护符数 —— 这些都在结算那一刻直接读得到；
 *   ruleset 声明的计数器（{counter, times, max, min}，交给 dynamic.js 的 resolveValue）；
 *   调用方传入的执行结果（extras，见 deckVanished）。
 * 认不出来就返回 0：宁可当这张牌没效果，也不要凭空造一个数出来。
 */
function evalAmount(spec, self, selfUnit, foe, card, extras = null) {
  if (!spec || typeof spec !== 'object') return 0;
  let raw;
  if (spec.ref === 'selfAttack') {
    raw = Math.max(0, Number(selfUnit?.attack) || 0);
  } else if (spec.ref === 'selfCost') {
    raw = Math.max(0, Number(selfUnit?.cost ?? card?.cost) || 0);
  } else if (spec.ref === 'boardCount') {
    // 「战场上的随从」= 双方存活随从，不分敌我。
    const live = (arr) => (arr ?? []).filter((u) => u && u.health > 0).length;
    raw = live(self?.board) + live(foe?.board);
  } else if (spec.ref === 'selfBoardCount') {
    // 「自己的战场上的随从的张数」：只数自己这边（「带来静寂的拔刀」的扫场伤害）。
    raw = (self?.board ?? []).filter((u) => u && u.health > 0).length;
  } else if (spec.ref === 'selfOtherCardCount') {
    // 「自己的战场上的其他卡牌的张数」：随从 + 护符，再排除正在结算的这一张自己。
    // 卡面写「卡牌」不写「随从」，护符必须算进来；而 board 与 amulets 是两个数组，
    // 只数 board 会让「先毁场再打脸」的伤害凭空少一半。
    const others = (self?.board ?? []).filter((u) => u && u.health > 0 && (!selfUnit || u !== selfUnit)).length;
    const amulets = (self?.amulets ?? []).filter((a) => a && !a.expired).length;
    raw = others + amulets;
  } else if (spec.ref === 'selfOtherFollowerCount') {
    // 「自己的战场上的其他**随从**的张数」（10573110 神经遮蔽者：按张数回能量点）。
    // 与上面的 selfOtherCardCount 差一个护符：回收资源时卡面常常只数随从，
    // 混进护符会把 5 费卡的回能凭空抬高 1~2 点，直接影响本回合能不能再打牌。
    raw = (self?.board ?? []).filter((u) => u && u.health > 0 && (!selfUnit || u !== selfUnit)).length;
  } else if (spec.ref === 'selfFollowerHighCostCount') {
    // 「原始费用为 N 或以上的随从的张数」：读**卡面费用**（originalCost）。
    // 减费后的 cost 会把「原始费用5」的随从数成 3 费，斩杀线凭空虚低；
    // 阈值缺省按 5——宁可少数一个，也不能把便宜随从算成高费。
    const need = Number(spec.minCost) || 5;
    raw = (self?.board ?? []).filter(
      (u) => u && u.health > 0 && (Number(u.originalCost ?? u.cost) || 0) >= need,
    ).length;
  } else if (spec.ref === 'boardDiff') {
    // 「对手的随从数减去自己的随从数」：卡面允许为负（此时效果无意义），按 0 处理。
    const live = (arr) => (arr ?? []).filter((u) => u && u.health > 0).length;
    raw = Math.max(0, live(foe?.board) - live(self?.board));
  } else if (spec.ref === 'handAmuletCount') {
    // 只看自己的手牌：对手手牌是隐藏信息（project 里就是 null）。
    raw = (self?.hand ?? []).filter((c) => c && c.type === 'amulet').length;
  } else if (spec.ref === 'handFollowerTribeCount') {
    // 「X为自己的手牌中的『妖精』·随从的张数」（起源剑师·阿玛兹）。
    // 手牌同样是只看自己那份。随从判定要认两种写法：卡库里叫 minion，投影到手牌
    // 是 ruleset 的 follower —— 只认一种会让这张卡在所有真实对局里恒为 0。
    const tribe = typeof spec.tribe === 'string' ? spec.tribe : '';
    raw = (self?.hand ?? []).filter((c) => {
      if (!c) return false;
      if (c.type !== 'follower' && c.type !== 'minion') return false;
      if (!tribe) return true;
      return Array.isArray(c.tribe) && c.tribe.includes(tribe);
    }).length;
  } else if (spec.ref === 'handTribeFollowerMaxAttack') {
    // 「X为选择的随从的攻击力」（10473110 向往天空的回归者）：选择自己手牌中的1张
    // 创造物·随从，按它的攻击力造成伤害。手牌随从取攻击力最大那张是玩家的最优选择；
    // 没有符合的随从时按卡面 FAQ X=0。手牌投影的 type 是引擎词 follower，tribe 是
    // 中文数组——只认 follower，不把手牌里的法术/护符算进来。
    const tribe = typeof spec.tribe === 'string' ? spec.tribe : '';
    const pool = (self?.hand ?? []).filter((c) => {
      if (!c) return false;
      if (c.type !== 'follower') return false;
      if (!tribe) return true;
      return Array.isArray(c.tribe) && c.tribe.includes(tribe);
    });
    raw = pool.reduce((mx, c) => Math.max(mx, Number(c.attack) || 0), 0);
  } else if (spec.ref === 'earthSigil') {
    // 「X为自己的战场上的土之印数」（黎明炼金术师·诺诺）：土之印是护符自带的 stack，
    // 求和与【土之秘术_N】门槛同源（earthSigilTotal），不另开一套读法。
    // 关键词由数据自带：core 不认识「土之印」这个词本身（不变量 I1）。
    raw = Math.max(0, earthSigilTotal(self, spec.keyword));
  } else if (spec.ref === 'enterTribeDistinct') {
    // 「X为本次对战中进入战场的自己的『创造物』·随从的**种类**」（虚刻的安纳提玛）：
    // 数去重后的卡名个数，不是登场次数。记录见 bumpCounters 的 enterLog
    // （名字 → 入场那一刻的种族），与 gate src:'enterTribeDistinct' 同一份数据。
    const log = self?.enterLog;
    const tribe = typeof spec.tribe === 'string' ? spec.tribe : '';
    let n = 0;
    if (log && typeof log === 'object') {
      for (const tribes of Object.values(log)) {
        if (!Array.isArray(tribes)) continue;
        if (tribe && !tribes.includes(tribe)) continue;
        n += 1;
      }
    }
    raw = n;
  } else if (spec.ref === 'enterByName') {
    // 「X为本次对战中进入战场的自己的**其他**『同名卡』的张数」（反照的赤红）。
    // enter:卡名 的累加发生在效果结算之后，所以正在结算的这一张自己没被算进去，
    // 卡面的「其他」二字正好对上；召唤到场的不计（漏算，不虚高）。
    const name = typeof spec.name === 'string' ? spec.name : '';
    raw = name ? Math.max(0, Number(self?.counters?.[`enter:${name}`]) || 0) : 0;
  } else if (spec.ref === 'cardX') {
    // 「X」是卡面自述的变量（「X起始为2，【魔力增幅时】使本卡牌的X+1」）。
    //
    // 随从：入场时已由 projectUnit 物化并定格到单位上（见 mock-game.js 的 makeUnit），
    // 结算期只读那个数。
    // 法术：**没有单位可挂**（selfUnit 为 null）。此前只读 selfUnit.x，于是
    // 「对…造成X点伤害」的法术 X 恒为 0——不报错，只是这张牌永远打不出伤害
    // （10131320 暴风破 就这样在空场上被当成 1 费空过用掉了）。
    // X 的载体是**正在结算的这张牌**自己（调用方传进来的 card，打出去前它的
    // counters 还在），所以按 effects.x 的声明现算一次。
    const frozen = Number(selfUnit?.x);
    raw = Number.isFinite(frozen)
      ? Math.max(0, frozen)
      : Math.max(0, Number(cardXValue(card, self)) || 0);
  } else if (spec.ref === 'fusionKindCount') {
    // 「X为与本卡牌【融合】的种类」（篡夺的继承者·辛瑟莱兹）：**种类**，不是张数——
    // 同一种财宝融两张是 2 张、1 种，用 fused 会把伤害凭空翻倍。
    // 值在入场时抄到单位上（adapter 的 PLAY_CARD 与 legality 的 FOLLOW 分支各抄一次），
    // 与门槛 src:'sourceFused' 读的是同一份记账。没融合过就是 0（卡面也就没伤害）。
    raw = Math.max(0, Number(selfUnit?.fusedKindCount) || 0);
  } else if (spec.ref === 'emblemCount') {
    // 「X为自己的纹章数」：数的是**纹章区**里的条目数，含正在结算的这一枚
    // （卡面写的是「自己的纹章数」，纹章自己也是自己的纹章）。
    // 纹章不占场地格，所以这里绝不能借用 board / amulets 的张数。
    raw = (self?.emblems ?? []).filter((e) => e && !e.expired).length;
  } else if (spec.ref === 'boardTribeCount') {
    // 「X为自己的战场上的证据数」（11053310 诺克坦的审讯）：数的是**场面**上
    // 带某个种族的卡牌张数，随从与护符都要算——「证据」是护符（90001210 神域的物证），
    // 只数 board 会恒为 0，伤害凭空消失。
    // 种族名由数据给出（spec.tribe），core 不认识「证据」这个词本身（不变量 I1）；
    // 与 handFollowerTribeCount 同一口径，只是把池从手牌换成场面。
    const tribe = typeof spec.tribe === 'string' ? spec.tribe : '';
    const hit = (card) => !!card && (!tribe || (Array.isArray(card.tribe) && card.tribe.includes(tribe)));
    const units = (self?.board ?? []).filter((u) => u && u.health > 0 && hit(u)).length;
    // 堆叠护符（证据）占一个栏位但代表 N 张：按 stack 累加，否则「证据×2」会被数成 1
    // （11053310 诺克坦的审讯的 X 直接少算一半）。
    const amulets = (self?.amulets ?? [])
      .filter((a) => a && a.destroyed !== true && !a.expired && hit(a))
      .reduce((s, a) => s + Math.max(1, Number(a.stack) || 1), 0);
    raw = units + amulets;
  } else if (spec.ref === 'prevDestroyed') {
    // 「X 为因本能力破坏的张数」（10163110 终焉的白骨圣堂之主：先破坏自己的所有护符，
    // 再按张数对对手全场与主战者造成伤害）。与 deckVanished 同构——这个数既不在场面上，
    // 也不是任何计数器的账，而是**同一段能力前半句**的执行结果，由 applyDamageOps 在
    // 物化时从局部变量 prevDestroyed 并进 extras 递进来（只有那里看得见返回值）。
    // 拿不到就是 0：卡面此时也就没有伤害，绝不退化成「数一下场上还剩几张」那种猜测。
    raw = Math.max(0, Number(extras?.prevDestroyed) || 0);
  } else if (spec.ref === 'deckVanished') {
    // 「X为因本能力消失的卡牌的张数」：这个数不在场面上，也不是牌库残量，而是
    // **同一段能力前半句**的执行结果。核心层看不到牌库（见 core/deck.js 文件头），
    // 所以只能由调用方把刚算出的张数经由 extras 递进来。拿不到就是 0：
    // 漏算一段分配伤害，好过凭空造一个 X 打对手全体。
    raw = Math.max(0, Number(extras?.deckVanished) || 0);
  } else if (spec.ref === 'lastDiscard') {
    // 「X为因本能力舍弃的张数」（11044110 天噬三恶·莱特欧芙）：与 prevDestroyed /
    // deckVanished 同构——这个数既不在场面上，也不是计数器，而是**同一段能力前半句**
    // 的执行结果，由 applyDamageOps 在物化时把 applyDiscardOp 的累加递进 extras。
    // 拿不到就是 0（此时后半句也就没有伤害）；绝不退化成「数一下墓地」那种猜测，
    // 因为墓地还包括被破坏的随从。
    raw = Math.max(0, Number(extras?.discarded) || 0);
  } else if (spec.ref === 'foeLeaderHpMissing') {
    // 「X为『对手的主战者的生命值的最大值减去对手的主战者的生命值』」
    // （11044120 龙惧·吉尔沃）：读的是**对手主战者已掉的量**，与伤害无关。
    // 上限缺失时退回 ruleset 之外的 20（本函数拿不到 ruleset，且 20 是标准起手血）。
    // 减出来的负数按 0 处理：回满血之后这条入口曲就是 0 伤害，卡面如此。
    const max = Number(foe?.maxHealth ?? 20);
    raw = Math.max(0, max - (Number(foe?.health) || 0));
  } else {
    // 兜底交给 ruleset 的计数器表。owner 必须传这张牌自己：`{counter, from:'card'}`
    // （【魔力增幅】类）读的是**持卡者**的计数器，不传就恒为 0，伤害凭空消失。
    raw = resolveValue(spec, self, card ?? selfUnit);
  }
  // negate 用于「-X」这种反向用法（「使其-0/-X」）：求值逻辑共用一份，符号在这里翻。
  return spec.negate ? -raw : raw;
}

/**
 * 回退「回合结束前」的临时增益。由两个引擎在各自回合结束（END_TURN / resolveTurnEnd）
 * 对本方与对方各调一次——两侧的临时增益都在**自己**回合结束时失效，所以调用时机一致。
 */
/**
 * 「回合结束前，使自己的所有手牌的费用±N」。
 *
 * 改的是手牌**投影**上的 `cost`，因为 effectiveCost / playCost 读的就是它：
 * 另开一套「临时减费表」会让打出动作与评分各读一个字段，两边迟早对不上。
 *
 * 两条纪律：
 *   1. 下限 0——费用减成负数会反过来产生 PP；
 *   2. 每次改动累加到同一个 `tempCostBase` 上，回合结束时一次还原到最初的值，
 *      而不是逐次反向加减（多次「+1」后一次「-1」也能还原对）。
 *
 * 卡面写的是「自己的所有手牌」，没有随从/法术的限定，所以整手都吃；
 * 带职业限定的写法（「自己的手牌中的所有梦魇·卡牌」，`1041…`赛蕾丝）用 `op.cls`
 * 收窄——中立卡不属任何职业，不吃。
 *
 * 两种时限，靠 `op.permanent` 区分：
 *   - 缺省（`until:'ownTurnEnd'`）：记 `tempCostBase`，回合结束由 revertTempBuffs 还原；
 *   - `permanent:true`：卡面没有「回合结束前」，不记基准，还原时自然找不到这笔账。
 *     若手牌上已有临时基准，则把永久那部分并进基准里——否则回合结束会把永久减费
 *     一起退掉，等于白打。
 */
function applyHandCostOp(self, op) {
  const delta = Number(op.delta);
  if (!Number.isFinite(delta) || delta === 0) return;
  const hand = Array.isArray(self?.hand) ? self.hand : null;
  // 手牌对象在 adapter 的 ctx.hands 里；core 只读到投影时（浅模拟）可能拿不到，
  // 那就什么都不改——漏算一次减费，好过改到一个看不见的临时对象上。
  if (!hand) return;
  for (const hc of hand) {
    if (!hc || typeof hc !== 'object') continue;
    // 职业限定只认卡面写的那个职业：中立卡（cls 为「中立」）不在内。
    if (op.cls && hc.cls !== op.cls) continue;
    // 类型限定（「玛纳利亚·法术」）：手牌投影用引擎词 follower/spell/amulet，
    // 只认 op.type 完全相等；缺字段当不匹配（少算，不把减费贴到别的类型上）。
    if (op.type && hc.type !== op.type) continue;
    // 种族限定（「玛纳利亚·法术」的「玛纳利亚」）：手牌投影的 tribe 是中文数组。
    if (typeof op.tribe === 'string' && op.tribe) {
      const tribes = Array.isArray(hc.tribe) ? hc.tribe : [];
      if (!tribes.includes(op.tribe)) continue;
    }
    const now = Number(hc.cost) || 0;
    if (hc.tempCostBase != null) {
      // 已有临时账：永久部分要并进基准，否则还原时会被一起退掉。
      if (op.permanent) hc.tempCostBase = Math.max(0, hc.tempCostBase + delta);
    } else if (!op.permanent) {
      hc.tempCostBase = now;
    }
    hc.cost = Math.max(0, now + delta);
  }
}

export function revertTempBuffs(player) {
  for (const u of player?.board ?? []) {
    if (!u) continue;
    // 带时限的关键词授予（「对手的回合结束前，使其获得『无法攻击随从或主战者』」）：
    // 与数值临时增益同一套到期纪律——挂在 tempGrants 上，在**持有者**自己的回合结束时清。
    // 不给它单开一个计时器，是因为卡面的时限只有「回合结束前」这一种粒度。
    if (u.tempGrants?.length) u.tempGrants = [];
    // 带时限的「1回合可以攻击N次」（纹章：贝尔迪俪亚&卡诗黛儿）：同样在持有者自己的
    // 回合结束时回收。attacksPerTurn 是这张卡本来的攻击次数上限，临时增量单独记一笔，
    // 回收时减回去而不是直接置 1——否则会把阿尔弭斯这类本来就能攻击 2 次的卡打回 1 次。
    if (u.tempAttackTimes) {
      u.attacksPerTurn = Math.max(1, (Number(u.attacksPerTurn) || 1) - u.tempAttackTimes);
      u.attacksLeft = Math.min(Number(u.attacksLeft) || 0, u.attacksPerTurn);
      u.tempAttackTimes = 0;
    }
    if (!u?.tempBuffs?.length) continue;
    for (const t of u.tempBuffs) {
      u.attack = Math.max(0, (Number(u.attack) || 0) - (Number(t.attack) || 0));
      u.health = (Number(u.health) || 0) - (Number(t.health) || 0);
      // maxHealth 只在加血时才被抬高（与 applyBuffOp 对称），回退也只减血的那部分。
      if (t.health > 0) u.maxHealth = (Number(u.maxHealth) || 0) - t.health;
    }
    u.tempBuffs = [];
  }

  // 手牌上的临时费用修正（「回合结束前，使自己的所有手牌的费用±N」）：
  // 与场上增益同一套到期纪律——在**持有者**自己的回合结束时还原。
  // 注意这里遍历的是 player.hand，而不是 ctx.hands：core 只在拿到投影时能动它，
  // adapter 必须让 player.hand 指向同一批对象引用，否则这笔还原落不到实际手牌上。
  for (const hc of player?.hand ?? []) {
    if (!hc || typeof hc !== 'object') continue;
    if (hc.tempCostBase == null) continue;
    hc.cost = hc.tempCostBase;
    delete hc.tempCostBase;
  }
}

/**
 * 对单位造成伤害，处理屏障（抵消一次伤害后消失）。返回是否死亡。
 */
export function damageUnit(u, dmg) {
  // 【超进化当回合免伤】规则：超进化过的随从**在自己这个回合内不会受到伤害**，
  // 因此也不会因伤害被破坏（下个对手回合恢复正常）。
  // 承载走带时限通道 tempGrants —— 超进化时把 'immuneDamage' 塞进 tempGrants，
  // 由 revertTempBuffs 在持有者自己回合结束时整组清空（damage.js L270-276），
  // 不需要额外计时器，也不会污染永久 grants（否则超进化随从会永久免伤）。
  // 必须在屏障之前拦：免伤挡下的这一击本来就没造成伤害，不该白吃一次屏障。
  if (SUPER_EVOLVE_IMMUNE && has(u, 'immuneDamage')) return false;
  if (has(u, 'barrier')) {
    u.grants = u.grants.filter((g) => g !== 'barrier');
    return false;
  }
  u.health -= dmg;
  return u.health <= 0;
}

/**
 * 对主战者造成伤害，并把「受到的伤害 +N」算进去。返回**实际**造成的伤害量。
 *
 * 为什么必须是一个函数：主战者扣血点散在八处 damage op 分支、适配器的普通攻击、
 * 浅模拟的普通攻击里。加伤标记只在其中三五处生效，就是「真对局掉 4 血、评分以为
 * 掉 3 血」——不报错的那种错。所以所有主战者伤害都走这里，一处也不能绕。
 *
 * 语义按「每次伤害实例 +N」：一次 op 打一次主战者就 +N 一次，不是每点 +N。
 * 卡面写的是「受到的伤害+1」，指每一次受到伤害的行为，而不是伤害的每一点。
 *
 * 返回实际值是为了【虹吸】：是否回血、回多少都该跟**实际伤害**走，用 op.amount
 * 会让「打了 3 点但主战者吃了 4 点」少回 1。
 */
export function hurtLeader(side, amount) {
  if (!side) return 0;
  const base = Math.max(0, Math.trunc(Number(amount) || 0));
  const real = base + leaderDamageUpOf(side);
  side.health = (Number(side.health) || 0) - real;
  return real;
}

/**
 * 「分配N点伤害」：总量为 N 的池，按**登场先后顺序**逐点往下扣。
 *
 * 逐点而不是「一次给出致死量」是刻意的：屏障只吸收一次伤害，逐点结算下
 * 屏障随从吃 1 点就碎、余下点数继续传给下一个目标；一次性扣致死量会让整段
 * 伤害被屏障吞掉，等于凭空少打。
 *
 * board 数组顺序就是登场顺序（手牌打出、效果召唤、瞬念召唤三个落点都是 push），
 * 已经死掉的单位留在数组里但 health<=0，靠 find 的过滤跳过——不能中途 splice，
 * 清场统一由 applyDamageOps 末尾负责。
 *
 * leader 非 null 表示卡面允许打主战者（「所有随从和主战者分配」）：随从全部
 * 结算完的余量才落到主战者。返回落到主战者身上的点数。
 */
export function distributeDamage(board, pool, leader = null, onHit = null) {
  let left = Math.max(0, Number(pool) || 0);
  while (left > 0) {
    const target = board.find((u) => u.health > 0);
    if (!target) break;
    const dead = damageUnit(target, 1);
    // 逐点分配同样算「受到伤害」：每一点都通知（存活才通知）。
    if (!dead && typeof onHit === 'function') onHit(target);
    left -= 1;
  }
  if (left > 0 && leader) hurtLeader(leader, left);
  return left;
}

/**
 * 从存活单位里挑 count 个目标，先打残血的。
 *
 * 「随机 N 个」与「选择 N 个」在真实规则里不同：前者系统抽、后者玩家指定。
 * 这里统一按血量升序取——选择方通常就是想解场，随机方的期望值也偏向打死
 * 小随从而非大随从，两者在此近似一致。已知偏差，方向是不会算出比真实
 * 更强的斩杀线。
 */
function pickTargets(alive, count) {
  const pool = [...alive];
  const picked = [];
  for (let i = 0; i < count && pool.length > 0; i += 1) {
    pool.sort((x, y) => x.health - y.health || x.attack - y.attack);
    picked.push(pool.shift());
  }
  return picked;
}

/**
 * 破坏类效果未显式传入 chosenTarget 时，默认挑敌方威胁身材最大的存活随从
 * （优先未免疫破坏，按 1.5*atk + 0.5*hp 降序，同分按 atk 降序）。
 */
function pickThreatTargets(alive, count) {
  const pool = [...alive];
  const picked = [];
  const score = (u) => (Number(u?.attack) || 0) * 1.5 + (Number(u?.health) || 0) * 0.5;
  for (let i = 0; i < count && pool.length > 0; i += 1) {
    pool.sort((x, y) => {
      const ix = has(x, 'immuneDestroy') ? 1 : 0;
      const iy = has(y, 'immuneDestroy') ? 1 : 0;
      if (ix !== iy) return ix - iy;
      return score(y) - score(x) || (Number(y?.attack) || 0) - (Number(x?.attack) || 0);
    });
    picked.push(pool.shift());
  }
  return picked;
}

/**
 * 「拆自己的护符」是否会发生：卡面把破坏自己的护符写成本卡收益前提时（`selfAmuletFirst`），
 * 破坏 op 在**没有玩家指定目标**的情况下会优先动自己的护符，那后半句的奖励才有依托
 * （10664110 崇高的憎恶·康蒂玛：「若选择了自己的护符，则对对手的战场上的所有随从造成3点伤害」）。
 *
 * 这个判断必须在两处求值，且必须是同一个函数：
 *   1. `applyDestroyOp` 挑池时——决定真的拆哪张；
 *   2. `applyDamageOps` 批首预判——「若…则…」的伤害段在 flat 里**排在破坏段之前**
 *      （effects.js 先展开 damage 再展开 destroy），拿不到破坏的返回值，只能预判。
 * 两处各写一遍迟早分叉，所以只留这一个出处。
 *
 * 保守方向：自己的护符区为空就是 false，后半句整条不结算。
 */
function selfAmuletFirstTarget(op, self, selfUnit = null) {
  if (op?.selfAmuletFirst !== true) return null;
  const zone = Array.isArray(self?.amulets) ? self.amulets : null;
  if (!zone || zone.length === 0) return null;
  // 「自己的战场上的**其他**卡牌」：护符打出的入场曲（10663210 崇高的天书）里，
  // 刚入场的本卡此刻正躺在 amulets 尾部——不剔掉它就会当场自毁，而卡面的
  // 「其他」明确把它排除在外。判定与破坏必须打到同一张，所以这里返回目标本身。
  const pool = zone.filter((a) => a && a !== selfUnit && a.destroyed !== true);
  const target = pool[pool.length - 1] ?? null;
  if (!target) return null;
  // 不可破坏的护符拆不掉，后半句自然不成立——两处求值必须看到同一个结论。
  return has(target, 'immuneDestroy') ? null : target;
}

function selfAmuletFirstHit(op, self, selfUnit = null) {
  return selfAmuletFirstTarget(op, self, selfUnit) !== null;
}

/**
 * 目标池筛选（`op.where`）：「随机X个**攻击力为 4 或以下**的随从」里加粗的那部分。
 *
 * 随机/全体类目标没有「选哪个」的自由，但「谁在池子里」是硬规则——不筛就会把
 * 8 攻的大怪一起贴上标记。只认白名单字段（effects.js 已校验过一遍），
 * 认不出的字段直接忽略：筛错方向会放大结果，忽略只会少算。
 */
function filterPool(pool, where) {
  const list = (pool ?? []).filter((u) => u && u.health > 0);
  if (!where || typeof where !== 'object') return list;
  return list.filter((u) => {
    const atk = Number(u.attack) || 0;
    const hp = Number(u.health) || 0;
    if (Number.isFinite(where.maxAttack) && atk > where.maxAttack) return false;
    if (Number.isFinite(where.minAttack) && atk < where.minAttack) return false;
    if (Number.isFinite(where.maxHealth) && hp > where.maxHealth) return false;
    if (Number.isFinite(where.minHealth) && hp < where.minHealth) return false;
    // 「受伤的随从」：当前血量 < 上限。上限拿不到（老数据/浅模拟投影里没有 maxHealth）
    // 时按「没受伤」处理——方向是少算，不会把满血的单位一起拆掉。
    if (where.damaged === true) {
      const max = Number(u.maxHealth);
      if (!Number.isFinite(max) || hp >= max) return false;
    }
    if (where.damaged === false) {
      const max = Number(u.maxHealth);
      if (Number.isFinite(max) && hp < max) return false;
    }
    // 「拥有【谢幕曲】的卡牌」是规则层状态，不是卡面关键词字面——判据见 core/states.js。
    if (where.lastWords === true && !hasLastWords(u)) return false;
    if (where.lastWords === false && hasLastWords(u)) return false;
    // 种族限定（「妖精·随从」）：单位上的 tribe 是**数组**（一张卡可能有两个部族），
    // 所以判据是「包含」，不是相等。缺字段就当不匹配——筛错方向会放大结果，
    // 少筛只会少算。
    if (typeof where.tribe === 'string') {
      const tribes = Array.isArray(u.tribe) ? u.tribe : [];
      if (!tribes.includes(where.tribe)) return false;
    }
    if (typeof where.excludeTribe === 'string') {
      const tribes = Array.isArray(u.tribe) ? u.tribe : [];
      if (tribes.includes(where.excludeTribe)) return false;
    }
    // 具名限定（「所有『霸道之金龙』」）：卡名精确相等。这里不做前缀/包含匹配，
    // 因为「霸道之金龙」与「霸道之银龙」共享前缀，模糊匹配会把两只都算上。
    if (typeof where.name === 'string' && String(u.name ?? '') !== where.name) return false;
    // 系列名限定（「巨像·随从」「式神·随从」）：「巨像」不是某一张卡的名字，
    // 『守护者巨像』『泥岩巨像』都算，所以这一支必须用**包含**而不是相等。
    // 与上面 name 分成两个字段而不是把 name 放宽：具名句式靠精确相等挡住了
    // 「霸道之金龙 / 霸道之银龙」这种共享前缀的诱饵，那条不能用包含。
    if (typeof where.nameIncludes === 'string') {
      const needle = where.nameIncludes.trim();
      if (!needle || !String(u.name ?? '').includes(needle)) return false;
    }
    // 关键词限定（「破坏对手的战场上的随机2个拥有【守护】的随从」10874110）：
    // 单位的 keywords 是中文关键词数组（与库里的中文卡面同源），判「包含」。
    // 缺字段当不匹配——筛错方向会放大结果，少筛只会少算。
    if (typeof where.keyword === 'string') {
      const kw = where.keyword.trim();
      if (!kw) return false;
      const kws = Array.isArray(u.keywords) ? u.keywords : [];
      if (!kws.includes(kw)) return false;
    }
    return true;
  });
}

/**
 * 目标池 = `where` 筛选 + `op.cls` 职业筛选。
 *
 * 两条通道是分开的，不能互相顶替：
 *   `where` 筛**属性**（血量/攻击力/部族/卡名）——一张卡可以有多个部族，所以是「包含」；
 *   `op.cls` 筛**职业**——库里写「皇家」而卡面写「皇家护卫」，所以走前缀匹配。
 * 把职业塞进 where 会变成第二份真相（two channels, two truths），反之亦然。
 *
 * 统一在这里合并，是因为漏掉 cls 的后果不是少算而是**算错**：
 * 「其他所有皇家护卫·随从获得【屏障】」漏了 cls 就变成全队吃屏障，斩杀线直接被算穿。
 */
function poolForCls(pool, op) {
  const list = filterPool(pool, op?.where);
  const cls = typeof op?.cls === 'string' ? op.cls : '';
  return cls ? list.filter((u) => clsPrefixMatch(u.cls, cls)) : list;
}

/**
 * 「选择自己的战场上的 1 个 (进化前的)(其他)(X·) 随从，使其进化」的候选池。
 *
 * 挑法与 buff/grant 的 `selfFollowerChosen` 同一取向：玩家指定了就用指定的（越界/落在
 * 池外就作废），没指定就取攻击力最高的那个——不追求还原玩家的真实选择，只保证
 * **不会算出比真实更强的局面**。
 *
 * 三个限定词是硬规则，必须在挑人之前筛掉：
 *   excludeSelf   「其他随从」——自己这张牌不是候选
 *   unevolvedOnly 「进化前的随从」——已经进化过的单位不能再进化（evolveByEffect 也会拒，
 *                 但不预筛的话就会把名额浪费在一只必然被拒的单位上，等于少算一次进化）
 *   where.nameIncludes 「巨像·随从」这类系列名
 * 池子空了返回空数组，调用方据此**整条不结算**——绝不退回本随从/监听者。
 */
function selfEvolveChosenPool(self, selfUnit, op) {
  let pool = (self?.board ?? []).filter((u) => u && u.health > 0);
  if (op?.excludeSelf === true) pool = pool.filter((u) => u !== selfUnit);
  if (op?.unevolvedOnly === true) pool = pool.filter((u) => !u.evolved);
  pool = poolForCls(pool, op);
  return pool.sort(
    (x, y) => (Number(y.attack) || 0) - (Number(x.attack) || 0) || (Number(y.health) || 0) - (Number(x.health) || 0),
  );
}

/**
 * 「指定目标」的取值区：动作里的 `targetZone` 决定 `targetIndex` 指的是哪个数组。
 *
 * 索引纪律和以前一样硬——**永远指该数组的原索引**，枚举与结算必须用同一条数组，
 * 否则会「选第 2 个、打中第 3 个」而且不报错。
 *
 * 为什么要开这个维度：原实现里 `targetIndex` 只能指对手随从，于是「选择自己战场上的
 * 1 张卡」「选择战场上的 1 张卡使其变身」这类效果只能由引擎替玩家挑（挑血最少/攻击最高）。
 * 而这几类效果的最优目标恰恰高度依赖局面——自己的护符要献祭还是留给下回合、
 * 变身打自己的残血随从还是打对手的大随从——把它定死等于砍掉一半可能性。
 *
 * 缺省朝向对手：旧动作不带 `targetZone`，行为与以前完全一致。
 * 护符区（foeAmulet/ownAmulet）在这里只做取值，是否可破坏由调用方按词表决定。
 */
function chosenPool(self, foe, zone) {
  if (zone === 'own') return self.board ?? [];
  if (zone === 'foeAmulet') return foe.amulets ?? [];
  if (zone === 'ownAmulet') return self.amulets ?? [];
  return foe.board ?? [];
}

/**
 * 取出玩家指定的那个单位；没指定、索引越界、或已经死了都返回 null。
 *
 * 返回 null 一律**退回自动降级**而不是空转——降级方向见各调用点，结论都是
 * 「少算一点」而不是「凭空多打一次」。
 */
function chosenUnit(self, foe, op) {
  if (!Number.isInteger(op.chosenTarget)) return null;
  const u = chosenPool(self, foe, op.chosenZone)[op.chosenTarget];
  return u && u.health > 0 ? u : null;
}

/**
 * 与 chosenUnit 同源，但**不看血量**：返回玩家指定的那个单位，哪怕它已经被本次
 * 结算的前半段破坏了。
 *
 * 为什么需要这一支：「选择对手的 1 个随从，破坏它，并破坏对手战场上所有与其同名的
 * 随从」（11074110）里，后半句引用的「其」是前半句那个被破坏的对象——名字不会因为
 * 它死掉而改变。走 chosenUnit 会拿到 null（`health > 0` 不成立），整段同名破坏被
 * 静默跳过，卡面少算一大半。清场在本批次末尾才做，所以数组槽位与名字都还在。
 *
 * 仍然要求「槽位上真有卡」：玩家没选或索引越界时照旧返回 null，由调用方跳过。
 */
function chosenUnitEvenIfDead(self, foe, op) {
  if (!Number.isInteger(op.chosenTarget)) return null;
  return chosenPool(self, foe, op.chosenZone)[op.chosenTarget] ?? null;
}

/**
 * 变身：把目标原地换成另一张卡（身材、关键词、卡名一起换）。
 *
 * 三条刻意保守的处理，方向一律是「少给」而不是「多给」：
 *   1. **不记墓地、不触发谢幕曲**：真实规则里这是「变成」，原来的卡没有「离场」。
 *      uid 也保持不变——否则同一个场位在日志里会凭空换人，回放对不上。
 *   2. **不恢复用过的攻击**：`hasAttackedThisTurn` 原样保留，绝不给一次凭空的额外攻击。
 *      但**新拿到的 rush 要当场生效**——「变身为 4 攻疾驰」的全部价值就在这一个词上，
 *      不重算 `canAttack` 等于这条效果在引擎里不存在（用户口径：变完直接冲脸）。
 *      与 core/legality.js 里「进化获得突进即可当回合行动」同一口径。
 *   3. `evolved` 归零：变出来的是一张新卡，不该继承旧卡的进化状态。
 */
/**
 * 变身落地的唯一实现：把 `u` 原地换成 `op` 描述的那张卡。
 *
 * 抽成模块级是为了让「来源是牌组」的那条通道（applyTransformRandomOp）复用同一份
 * 落地纪律——两处各写一套是这类改动最容易埋下的分歧，而且不会报错。
 */
function morphUnit(u, op, ruleset, keywords) {
  if (!u || u.health <= 0) return;
  if (op.cardId != null) u.cardId = String(op.cardId);
  if (op.name) u.name = String(op.name);
  u.attack = Number(op.attack) || 0;
  u.health = Number(op.health) || 0;
  u.maxHealth = Number(op.health) || 0;
  u.keywords = [...keywords];
  // 关键词 → 场面标记，与 core/summon.js 同源（都走 ruleset.grantsOf）。
  u.grants = [...new Set(keywords.flatMap((k) => ruleset?.grantsOf?.(k) ?? []))];
  u.evolved = false;
  // 新拿到的 rush（含【疾驰】的 canHitLeader）当回合即可行动，前提是本回合还没攻击过。
  if (!u.hasAttackedThisTurn && u.attack > 0 && u.grants.includes('rush')) u.canAttack = true;
}

function applyTransformOp(self, foe, op, ruleset, selfUnit = null) {
  const keywords = Array.isArray(op.keywords) ? op.keywords : [];
  const morph = (u) => morphUnit(u, op, ruleset, keywords);

  // 「使战场上的其他所有随从变身为『X』」：范围是敌我双方，但**不含本源自己**——
  // 卡面的「其他」是硬规则，把自己也变掉会让这张牌的身材凭空消失（误算）。
  // 拿不到 selfUnit（回声/监听器等时点）时取双方全场：此时本源不是合法对象，
  // 「其他」在语义上就等于全体，不会多算。
  if (op.to === 'otherFollowerAll') {
    const pool = [...(self?.board ?? []), ...(foe?.board ?? [])];
    for (const u of pool) if (u !== selfUnit) morph(u);
    return;
  }

  // 「使自己的战场上的所有随从…变身为」（10533310）：只含己方，且**含本源自己**。
  // 「其他」这两个字是把上一条与本条区分开的唯一依据，不能顺手复用同一套范围。
  if (op.to === 'selfFollowerAll') {
    for (const u of self?.board ?? []) morph(u);
    return;
  }

  const u = chosenUnit(self, foe, op);
  if (!u) return; // 没指定目标就不变身：猜一个目标比不变身更容易算错
  morph(u);
}

/**
 * 「使自己的战场上的所有随从分别变身为自己的牌组中的随机1张随从的复制随从」
 *（10533310 壮美的明越花）。
 *
 * 与 applyTransformOp 的唯一差别是**来源**：目标卡要等到结算期从牌组里抽，
 * 而且每个随从各抽一次（卡表 QA 说得很直白：牌组里只有两张候选时，两个随从
 * 各自独立按 50% 抽，不保证抽到两张不同的）。所以这里做成「先抽、再交给
 * applyTransformOp 落地」，落地的那一套保守纪律（不记墓地、不重置攻击、evolved 归零）
 * 完全复用，不另写一份。
 *
 * 牌组来自 opts.piles（adapter 挂的 { own, foe }）：core 不知道谁是 me/opponent，
 * 也不知道牌组存在哪。没有 piles 时整条跳过——浅模拟就是这种情况（它是漏算方向：
 * 变身在评分上既可能变强也可能变弱，但「什么都没发生」不会凭空多给一张大怪）。
 */
function applyTransformRandomOp(self, foe, op, ruleset, selfUnit, opts = {}) {
  const piles = opts.piles;
  if (!piles || typeof piles !== 'object') return;
  const src = op.deck === 'foe' ? piles.foe : piles.own;
  if (!Array.isArray(src) || src.length === 0) return;

  const targets = [];
  if (op.to === 'selfFollowerAll') {
    for (const u of self?.board ?? []) if (u && u.health > 0) targets.push(u);
  } else if (op.to === 'otherFollowerAll') {
    for (const u of [...(self?.board ?? []), ...(foe?.board ?? [])]) {
      if (u && u.health > 0 && u !== selfUnit) targets.push(u);
    }
  } else {
    const u = chosenUnit(self, foe, op);
    if (u) targets.push(u); // 没点名就不变身：猜一个目标比不变身更容易算错
  }
  if (targets.length === 0) return;

  const rng = typeof opts.rng === 'function' ? opts.rng : null;
  // filter:'minion' 按卡库词筛（「随机1张**随从**」）。词表外的 filter 一律当成不过滤——
  // 那一侧是"多算"（可能选中法术），所以只有确切写了 minion 才筛，不猜。
  const pool = op.filter === 'minion' ? src.filter((c) => c && c.type === 'minion') : src;
  if (pool.length === 0) return;

  for (const u of targets) {
    const raw = rng ? Number(rng()) : 0;
    const frac = Number.isFinite(raw) ? Math.min(0.999999, Math.max(0, raw)) : 0;
    const pick = pool[Math.floor(frac * pool.length)];
    if (!pick?.name) continue;
    const health = Number(pick.life ?? pick.health);
    // 变出来的随从必须有正的生命：牌库里混进一张 0 生命的卡时，宁可这次不变。
    if (!Number.isFinite(health) || health <= 0) continue;
    const keywords = Array.isArray(pick.keywords) ? pick.keywords : [];
    morphUnit(
      u,
      {
        cardId: pick.id ?? pick.cardId,
        name: String(pick.name),
        attack: Number(pick.atk ?? pick.attack) || 0,
        health,
        keywords,
      },
      ruleset,
      keywords,
    );
  }
}

/**
 * 破坏：把目标血量直接归零，交给 applyDamageOps 末尾统一收尸。
 *
 * 与伤害的关键差别：破坏不看血量，也不该被屏障挡住。所以这里不走
 * damageUnit（它处理屏障与减伤），而是直接置 0——一个「破坏 1 个随从」
 * 的效果要是按等量伤害实现，5/5 和 1/1 的收益就会被算成一样。
 *
 * @param {object} self 行动方
 * @param {object} foe  对手
 * @param {object} op   { to, count, chosenTarget? }
 * @param {object|null} selfUnit 本卡若为从者，刚入场的那个单位（不能选自己）
 */
function applyDestroyOp(self, foe, op, selfUnit, opts = {}, ruleset = null) {
  // 真的被破坏了几个：`requiresPrevDestroy` 用它判「上一半破坏到底发生了没有」。
  // 必须数**实际离场**的，不能数「选中了几个」——免疫破坏的单位被选中也没离场，
  // 拿选中数当判据会让后半句凭空发动。
  let killed = 0;
  const kill = (u) => {
    if (!u || u.health <= 0) return;
    // 「不会被能力破坏」：只挡破坏，不挡消失（vanish）。
    if (op.via !== 'vanish' && has(u, 'immuneDestroy')) return;
    // 「使其消失，召唤对应数量的复制随从」（10652310 最强的诱惑 / 10272120 阿基姆 / 11064120 亚教偶像）：
    // 在清空目标血量之前，完整克隆对方随从当前全部状态（身材、受损上限、进化、超进化、全部词条与攻击次数等）。
    if (op.summonCopy === true && Array.isArray(self?.board)) {
      const rs = ruleset ?? opts?.ruleset ?? null;
      const cap = Number(rs?.boardMax ?? rs?.raw?.board?.max ?? 5);
      const used = self.board.length + (self.amulets?.length ?? 0);
      if (used < cap) {
        const gMarks = [...new Set(u.grants ?? [])];
        const tMarks = [...new Set(u.tempGrants ?? [])];
        const canActNow = gMarks.includes('rush') || gMarks.includes('canHitLeader')
          || tMarks.includes('rush') || tMarks.includes('canHitLeader');
        const perTurn = Math.max(1, Number(u.attacksPerTurn ?? u.attackTimes) || 1);
        const copyAtk = Math.max(0, Number(u.attack) || 0);
        const copyHp = Math.max(1, Number(u.health) || 1);
        const copy = {
          uid: `copy-${u.uid ?? u.cardId}-${self.board.length}`,
          cardId: String(u.cardId ?? u.id ?? 'copy'),
          name: u.name ?? 'copy',
          originalCost: Number(u.originalCost ?? u.cost) || 0,
          cost: Number(u.cost ?? u.originalCost) || 0,
          ...(u.cls ? { cls: u.cls } : {}),
          attack: copyAtk,
          health: copyHp,
          maxHealth: Math.max(copyHp, Number(u.maxHealth ?? copyHp) || copyHp),
          attacksPerTurn: perTurn,
          attacksLeft: perTurn,
          canAttack: copyAtk > 0 && canActNow,
          hasAttackedThisTurn: false,
          grants: gMarks,
          ...(tMarks.length > 0 ? { tempGrants: tMarks } : {}),
          keywords: [...(u.keywords ?? [])],
          tribe: Array.isArray(u.tribe) ? [...u.tribe] : [],
          evolved: u.evolved === true,
          ...(u.superEvolved === true ? { superEvolved: true } : {}),
        };
        self.board.push(copy);
        if (rs) bumpCounters(self, 'UNIT_ENTER', copy, rs);
      }
    }
    u.health = 0;
    // 「消失」与「破坏」的区别全在这里：消失不进墓地、不触发谢幕曲。
    // 标记打在单位上，由 settleDeaths / simLastWords 分流。
    if (op.via === 'vanish') u.vanished = true;
    killed += 1;
  };

  /**
   * 护符离开战场：**只打标记**，摘除与收尸都交给批末的 sweepZone。
   *
   * 早先这里直接 `side.amulets = filter(...)`，护符就从场上消失了却**不进 deaths**，
   * 于是「自己的卡牌在战场上消失时」（11052110 永住守墓人 / 11053110 鬼录护士 /
   * 11054110 残思侦探·诺克坦）与「本卡牌在战场上消失时」（11003210 理想国·涅格尔赫亚）
   * 全都看不见——护符明明消掉了，监听器一声不响。
   *
   * `via === 'vanish'` 的 op 顺手打 vanished：批末收尸据此把它排除在墓地/谢幕曲/
   * 破坏计数之外（见 mock-game 的 settleDeaths），与「破坏」严格区分。
   */
  const markGone = (a) => {
    if (!a || a.destroyed === true) return false;
    if (op.via === 'vanish') a.vanished = true;
    a.destroyed = true;
    return true;
  };

  /**
   * 护符清理的统一入口，`where.tribe` 在这里生效。
   *
   * 「使自己的战场上的所有**证据·护符**消失」（11053310 诺克坦的审讯）把筛选条件
   * 写死在卡面上。早先三条 All 分支直接 `amulets = []`、完全没读 where，结果是
   * 结算时把**所有**护符一起清掉——这比少结算更糟：它不是漏掉收益，而是凭空
   * 多出一份负面结果，还会把用户整局的护符布局一次抹掉。
   *
   * 不筛（没有 where.tribe）就是整片清空，那是 `allAmulet` 的原有语义，保持不变。
   */
  const wipeAmulets = (side) => {
    const arr = Array.isArray(side?.amulets) ? side.amulets : null;
    if (!arr || arr.length === 0) return 0;
    const tribe = typeof op.where?.tribe === 'string' ? op.where.tribe : null;
    const doomed = tribe
      ? arr.filter((a) => a && Array.isArray(a.tribe) && a.tribe.includes(tribe))
      : arr;
    let n = 0;
    for (const a of doomed) if (markGone(a)) n += 1;
    return n;
  };

  switch (op.to) {
    case 'attackTarget': {
      // 交战对手：这次攻击的目标。目标已经死了就没有可破坏的对象。
      const t = opts.attackTarget;
      if (t && t.health > 0) kill(t);
      break;
    }
    case 'enemyFollowerChosen':
    case 'boardCardChosen': {
      const pinned = chosenUnit(self, foe, op);
      if (pinned) {
        kill(pinned);
        break;
      }
      // 「选择战场上的1张其他卡牌：若选择了自己的护符，则…」型卡面（康蒂玛）：
      // 玩家指定的位置优先；没有指定时按卡面设计意图**先动自己的护符**——
      // 后半句的奖励就挂在这上面，改挑对手随从会让整段奖励从此失效。
      // 护符不在 board 里而是独立数组，也不走 kill()：护符库里 life 恒为 0，
      // kill 的「health<=0 跳过」会把每一张护符都当成已死。所以只打 destroyed 标记，
      // 由 applyDamageOps 批末的 sweepZone 统一摘除并计入 selfDeaths（谢幕曲/护符名册）。
      const amuletFirst = selfAmuletFirstTarget(op, self, selfUnit);
      if (amuletFirst) {
        amuletFirst.destroyed = true;
        killed += 1;
        break;
      }
      // 兜底池：「选择**自己的**战场上的 1 张其他卡牌」（10372210 破坏的荒野）把区写死在
      // 卡面上，`op.zone` 就是那条硬规则。没有它时仍旧退回对手随从（旧口径，全库兼容）；
      // 有了它还退回 foe.board，就会把「拆自己」静默算成「拆对手」——方向错、而且更强。
      const zonePool = op.zone === 'own' ? self.board : foe.board;
      const basePool =
        op.excludeSelf === true || op.zone === 'own'
          ? (zonePool ?? []).filter((u) => u && u !== selfUnit)
          : zonePool;
      const pool = poolForCls(basePool, op);
      const chosenList = op.zone === 'own'
        ? pickTargets(pool, op.count)
        : pickThreatTargets(pool, op.count);
      for (const t of chosenList) kill(t);
      break;
    }
    case 'enemyFollowerRandom': {
      const pool = poolForCls(foe.board, op);
      // 「破坏对手的战场上的随机1个**攻击力最大**的随从」（11073310 最凶恶的收容）：
      // 挑哪一张由卡面写死了（攻击力最大），所以引擎按卡面挑，不套 pickTargets 的
      // 「血量最低优先」——那会把一张 8/1 的威胁换成 1/1，方向正好相反。
      // 同攻击力时取靠前的一张，与 pickTargets 的确定性口径一致（core 不注入 RNG）。
      if (op.pickMode === 'maxAttack') {
        const sorted = [...pool].sort((a, b) => (Number(b?.attack) || 0) - (Number(a?.attack) || 0));
        for (const t of sorted.slice(0, Math.max(0, Number(op.count) || 1))) kill(t);
        break;
      }
      for (const t of pickTargets(pool, op.count)) kill(t);
      break;
    }
    // 「使对手的战场上的所有与其同名的随从消失/破坏」：同名基准缺省是本源自己。
    // 拿不到本源（不在打出/超进化时点）就整条不结算——不知道「其」是谁时，
    // 把对手整场清空是彻底错的方向。
    //
    // anchor:'chosen'（11074110 人灭三恶·兰佩吉）把基准换成**上一条 op 选中的随从**：
    // 那句写的是「选择对手的 1 个随从，破坏…所有与其同名的随从」，「其」指被选中的那个。
    // 此时拿不到选中目标同样整条跳过——退回源单位卡名会去打另一批随从，是错算。
    case 'enemyFollowerSameName': {
      // 基准单位：anchor:'chosen' 取玩家选中的那张。用 chosenUnitEvenIfDead 而不是
      // chosenUnit —— 同名的这半句通常紧跟着「破坏选中的那张」，此时它血量已是 0，
      // 走带血量判断的那支会拿到 null，整段静默跳过。
      const anchorUnit =
        op.anchor === 'chosen' ? chosenUnitEvenIfDead(self, foe, op) : selfUnit ?? null;
      const want = anchorUnit?.name ?? null;
      if (!want) break;
      for (const u of poolForCls(foe.board, op)) if (u.name === want) kill(u);
      break;
    }
    // 「随机N个非交战对手的随从」：随机池里要**先剔掉**本次攻击的交战对手。
    // 交战时（attackTarget 存在）必须剔，否则同一次攻击会破坏两个单位；
    // 打主战者时 attackTarget 为 null，剔除自然不生效，与卡面「非交战对手」
    // 在那种情形下无从谈起是一致的。
    case 'randomEnemyFollowerExceptAttackTarget': {
      const clashTarget = opts.attackTarget ?? null;
      const pool = poolForCls(foe.board, op).filter((u) => u !== clashTarget);
      for (const t of pickTargets(pool, op.count)) kill(t);
      break;
    }
    case 'selfFollowerChosen': {
      // 自毁是代价时通常无从选择，但「选择自己战场上的 1 张卡」是玩家的自由——
      // 玩家指定了就照办，没指定才退回「选最弱的那个、且不选刚入场的本卡」。
      const pinned = chosenUnit(self, foe, op);
      if (pinned && pinned !== selfUnit) {
        kill(pinned);
        break;
      }
      const pool = poolForCls(self.board, op).filter((u) => u !== selfUnit);
      for (const t of pickTargets(pool, op.count)) kill(t);
      break;
    }
    case 'selfFollowerRandom': {
      const pool = poolForCls(self.board, op).filter((u) => u !== selfUnit);
      for (const t of pickTargets(pool, op.count)) kill(t);
      break;
    }
    // 「破坏战场上的随机N个其他随从」：敌我双方都是目标，唯独排除正在结算的自己。
    // 卡面写「战场上的」不写「对手的」时是两侧通杀，所以随机池是 self.board + foe.board
    // 再剔 selfUnit；漏掉一边会少拆、不剔自己会把本体一起炸掉（都是误算）。
    case 'otherFollowerRandom': {
      const pool = poolForCls([...(self.board ?? []), ...(foe.board ?? [])], op).filter((u) => u !== selfUnit);
      for (const t of pickTargets(pool, op.count)) kill(t);
      break;
    }
    // 全场铺开的形态：目标不靠选，词表本身已确定是谁。
    // 但「谁」可以被 where 筛：「使对手的战场上的所有生命值为3或以下的随从消失」
    // （铁拳神父 10062110）范围仍是全场，只是带一道池筛。不过滤就会变成无差别清场。
    case 'otherFollowerAll':
      for (const u of [...self.board, ...foe.board]) if (!selfUnit || u !== selfUnit) kill(u);
      break;
    case 'allFollower':
      for (const u of [...self.board, ...foe.board]) kill(u);
      break;
    case 'enemyFollowerAll':
      for (const u of poolForCls(foe.board, op)) kill(u);
      break;
    case 'selfFollowerAll':
      for (const u of poolForCls(self.board, op)) kill(u);
      break;
    // 监听器场景的「该随从」：入场者。拿不到入场者就整条跳过——退回监听者自己
    // 会让一张护符把自己炸了，是误算。
    case 'entrant': {
      const e = opts.entrant;
      if (e && e.health > 0) kill(e);
      break;
    }
    // 「本卡牌」：监听者 / 打出者本体（护符自毁同样走 markGone 摘出 amulets）。
    case 'selfCard':
      if (selfUnit) {
        if (selfUnit.cardType === 'amulet' || (Array.isArray(self.amulets) && self.amulets.includes(selfUnit))) {
          selfUnit.health = 0;
          if (markGone(selfUnit)) killed += 1;
        } else if (selfUnit.health > 0) {
          kill(selfUnit);
        }
      }
      break;
    // 护符不进 board，单独一个数组；消失护符直接摘除，不记墓地。
    // 三条 All 都走 wipeAmulets，`where.tribe` 才是「证据·护符」那种限定语生效的地方。
    case 'allAmulet':
      killed += wipeAmulets(self);
      killed += wipeAmulets(foe);
      break;
    case 'enemyAmuletAll':
      killed += wipeAmulets(foe);
      break;
    case 'selfAmuletAll':
      killed += wipeAmulets(self);
      break;
    // 「使自己的战场上的证据-1 / -2」（90001210 神域的物证、11003210 理想国·涅格尔赫亚、
    // 11073310 最凶恶的收容）：按 where.tribe 挑 count 张离场。
    //
    // 取**靠前**的 count 张而不是随机：core 层没有 RNG（与 1595 行「同费用取手牌靠前」同一口径），
    // 而证据护符彼此等价，挑哪一张对局面没有区别，为两张一样的 token 开一条随机源不值得。
    //
    // **不排除 selfUnit**：卡面写的是「自己的战场上的证据-1」，没有「其他」限定，
    // 而 11003210 自带「本卡牌在战场上消失时，回复自己的主战者2点生命值」——
    // 那张卡的存在本身就说明「消到自己」是合法结果。曾经为了躲开「启动顺手消掉
    // 承载它的证据」而排除 selfUnit，结果场上只有一张证据时启动变成白付1费什么也不做，
    // 反而与卡面冲突。
    case 'selfAmuletPick': {
      const arr = Array.isArray(self.amulets) ? self.amulets : [];
      const tribe = typeof op.where?.tribe === 'string' ? op.where.tribe : null;
      let left = Math.max(0, Number(op.count) || 1);
      if (left > 0) {
        for (const a of arr) {
          if (left <= 0) break;
          if (!a || a.destroyed === true || a.expired) continue;
          if (tribe && !(Array.isArray(a.tribe) && a.tribe.includes(tribe))) continue;
          // 堆叠护符（证据）消耗的是**层数**，不是整张卡：证据×2 启动一次只是变成 ×1，
          // 栏位保留、hasActivatedThisTurn 保持 true（本回合不许再启动剩下的 ×1）。
          const cur = Math.max(1, Number(a.stack) || 1);
          if (cur > left) {
            a.stack = cur - left;
            left = 0;
          } else {
            left -= cur;
            a.stack = 0;
            // 层数减到 0 是**规则状态**离场：按 11003210 裁定「证据变为0时，不会消失
            // 而是被破坏」，所以只打 destroyed、不打 vanished——否则自指的【消失时】
            // 会在 settleDeaths 里被 vanished 过滤命中而误发动。
            if (a.destroyed !== true) {
              a.destroyed = true;
              killed += 1;
            }
          }
        }
      }
      break;
    }
    // 「破坏自己的战场上的其他所有卡牌」：随从 + 护符，两边都要清。
    // 「其他」= 排除正在结算的这一张自己，否则超进化后的本体先把自己炸了，
    // 后面的效果全落在空场上。护符与随从一样算进 killed：卡面说的是破坏，
    // 不是消失，破坏计数要涨（名册那一份仍由 mock 侧的收尸路径负责）。
    case 'selfOtherCardAll': {
      for (const u of poolForCls(self.board, op)) if (!selfUnit || u !== selfUnit) kill(u);
      if (Array.isArray(self.amulets)) {
        for (const a of self.amulets) if (markGone(a)) killed += 1;
      }
      break;
    }
    default:
      break; // 词表外的 target 由 effects.js 过滤，这里兜底不结算
  }
  return killed;
}

/**
 * 「使其返回手牌」：把目标随从移出战场，并交给调用方的收集器还回手牌。
 *
 * 三条与破坏**刻意不同**的处理：
 *   1. **不置 0 血、不进 deaths**：回手不是死亡。混进破坏通道会让对手白拿一次
 *      死亡计数（「本局自己的随从被破坏的次数」类效果直接算多），还会误触发
 *      【谢幕曲】——这两样在真实规则里都不会发生。
 *   2. **不打 vanished / bounced 标记以外的东西**：清场收尸只看 deaths，本函数
 *      不注册任何离场单位，所以调用方不需要额外协调。
 *   3. **手牌由调用方落地**：core 不认识卡库，造不出标准手牌条目（要把身材、
 *      关键词、纹章标记全部还原成「库里那张卡」的形态）。收集器缺省不传时
 *      （浅模拟、监听器路径）就只离场——手牌少算一张，方向是保守的。
 *
 * 手牌已满（9 张）时**不能**再塞：真实规则里回手时手牌满则该卡消失。这里同样
 * 不回手，但离场照常已完成——两件事分开记，调用方据此丢卡即可。
 *
 * @param {object} self 行动方
 * @param {object} foe  对手
 * @param {object} op   { to, count, where?, excludeSelf?, chosenTarget?, chosenZone? }
 *   `to` 可选 'enemyFollowerChosen' / 'selfFollowerChosen' / 'selfOtherCardChosen' /
 *   'enemyFollowerAll' / 'selfCard'。只有 `selfOtherCardChosen` 会动护符区。
 * @param {object|null} selfUnit 本卡若为随从，当前那个单位
 * @param {object} opts { bounced?: Array<{cardId,name,owner}>, ... }
 */
function applyBounceOp(self, foe, op, selfUnit, opts = {}) {
  const picked = [];
  // zone 记的是「这张卡当时在哪个数组里」：随从区 board、护符区 amulets。
  // 不记的话，护符被选中后去 board 里 indexOf 不到，会被当成「已离场」跳过——
  // 表面上挑中了目标，实际什么都没发生，而返回值还是 1（静默空操作）。
  const take = (u, owner, zone = 'board') => {
    if (!u || u.health <= 0) return;
    // 同一张卡被两个分支同时选中时不重复记——回一次就够，重复会把一张卡塞两手牌。
    if (picked.some((p) => p.unit === u)) return;
    picked.push({ unit: u, owner, zone });
  };

  switch (op.to) {
    case 'enemyFollowerChosen': {
      // 玩家指定了目标就照办；没指定（或落在对手区之外）退回「挑最弱的」。
      // 降级方向与破坏一致：不追求还原真实选择，只保证不算出比真实更强的局面。
      const pinned = chosenUnit(self, foe, op);
      if (pinned) {
        take(pinned, 'foe');
        break;
      }
      for (const t of pickTargets(poolForCls(foe.board, op), op.count)) take(t, 'foe');
      break;
    }
    case 'selfFollowerChosen': {
      const pinned = chosenUnit(self, foe, op);
      // 「其他随从」不许选自己：玩家指定了本卡也作废，退回降级挑法。
      if (pinned && !(op.excludeSelf === true && pinned === selfUnit)) {
        take(pinned, 'self');
        break;
      }
      const pool = poolForCls(self.board, op).filter((u) => !(op.excludeSelf === true && u === selfUnit));
      for (const t of pickTargets(pool, op.count)) take(t, 'self');
      break;
    }
    case 'enemyFollowerAll':
      for (const t of poolForCls(foe.board, op)) take(t, 'foe');
      break;
    // 「选择自己的战场上的1张其他卡牌」：随从 + 护符，且不能是本卡。
    //
    // 只走自动挑法（`pinZone` 对任何 chosenZone 都返回 null，玩家指定的索引贴不上来）：
    // 两个数组共用一套索引就是两义，宁可让引擎按「先随从、再护符，各自挑最弱」来挑。
    // 先随从后护符是刻意的方向：护符多是持续收益，被自己弹回去通常比弹一个弱随从更亏，
    // 只有场上没有随从可弹时才动护符——保证「只有护符可弹」的场面不是空操作。
    case 'selfOtherCardChosen': {
      const alive = (arr) => (Array.isArray(arr) ? arr : []).filter((u) => u && u.health > 0);
      const notSelf = (u) => !(op.excludeSelf === true && u === selfUnit);
      const followers = poolForCls(alive(self.board), op).filter(notSelf);
      const amulets = poolForCls(alive(self.amulets), op).filter(notSelf);
      let left = op.count;
      for (const t of pickTargets(followers, left)) {
        take(t, 'self');
        left -= 1;
      }
      if (left > 0) for (const t of pickTargets(amulets, left)) take(t, 'self', 'amulet');
      break;
    }
    // 「本随从/本卡牌返回手牌」：没有目标可挑，就是正在结算的这一张。
    case 'selfCard':
      if (selfUnit) take(selfUnit, 'self');
      break;
    default:
      return 0; // 词表外的 target 由 effects.js 过滤，这里兜底不结算
  }

  for (const { unit, owner, zone } of picked) {
    const side = owner === 'self' ? self : foe;
    const arr = zone === 'amulet' ? side.amulets : side.board;
    const i = Array.isArray(arr) ? arr.indexOf(unit) : -1;
    // 不在场上（已被别的前半句弹走/破坏）就跳过：重复离场会让收集器多还一张手牌。
    if (i < 0) continue;
    arr.splice(i, 1);
    // 只留一条语义痕迹给日志/探针，不参与收尸（deaths 列表里没有它）。
    unit.bounced = true;
    opts.bounced?.push({ cardId: String(unit.cardId ?? ''), name: unit.name, owner });
  }
  return picked.length;
}

/**
 * 身材增减：改 attack / health（以及 maxHealth）。
 *
 * 两条容易搞错的规则：
 *   1. 加血要同步加 maxHealth——否则「+0/+1」看起来加了，下一回合又被压回去。
 *   2. 减血只减当前血量，不动 maxHealth；减到 0 以下由末尾统一收尸。
 *
 * 己方增益不给 chosenTarget：目标索引目前只对齐 foe.board，再开一个
 * self.board 索引会让「同一个 targetIndex 指谁」变成两义。宁可让引擎
 * 自动挑攻击力最高的己方随从（最常见的最优解），也不制造索引歧义。
 *
 * @param {object} self 行动方
 * @param {object} foe  对手
 * @param {object} op   { to, deltaAttack, deltaHealth, count, chosenTarget? }
 * @param {object|null} selfUnit 本卡若为从者，刚入场的那个单位
 */
/** 职业名前缀匹配：卡面写「皇家护卫」，卡库里写「皇家」。空值一律不匹配。 */
function clsPrefixMatch(a, b) {
  const x = String(a ?? '');
  const y = String(b ?? '');
  if (!x || !y) return false;
  return x.startsWith(y) || y.startsWith(x);
}

/**
 * 「使其攻击力变为N」：赋值，不是增减。
 *
 * 与 applyBuffOp 分开：buff 的分量是相对值（+2/-1），而「变为4」是绝对值——
 * 原来 5/5 的随从会**降到** 4，折成 deltaAttack 就永远只能加不能减。
 * 只动 attack，不动 health：卡面只提攻击力。
 *
 * @param {object} self 行动方
 * @param {object} foe  对手
 * @param {object} op   { to, attack, cls? }
 * @param {object|null} selfUnit 本卡若为从者，刚入场的那个单位
 */
function applySetAttackOp(self, foe, op, selfUnit) {
  const set = (u) => {
    if (!u || u.health <= 0) return;
    if (op.cls && !clsPrefixMatch(u.cls, op.cls)) return;
    u.attack = Math.max(0, Number(op.attack) || 0);
  };

  switch (op.to) {
    case 'enemyFollowerAll':
      for (const u of foe.board) set(u);
      break;
    case 'selfFollowerAll':
      for (const u of self.board) set(u);
      break;
    case 'selfUnit':
      set(selfUnit);
      break;
    default:
      break; // 词表外的 target 由 effects.js 过滤，这里兜底不结算
  }
}

/**
 * 「使其生命值变为1」：赋值当前生命值，不动 maxHealth。
 *
 * 与 setAttack 同构，但**必须**按 *Chosen 接住玩家那次选择：莉莉是「选择对手的
 * 战场上的1个随从」，选谁直接决定谁被抹成 1 血，退回自动挑就变成替玩家决策。
 * 不动 maxHealth 的理由：卡面说的是生命值而非上限；把上限压到 1 会让之后任何
 * 「回复生命值」都被上限挡住，属于**误算**（比漏算危险）。
 * health 由 effects.js 保证 ≥ 1，这里不再兜底成 0——留个 0 血僵尸比不结算更糟。
 *
 * @param {object} self 行动方
 * @param {object} foe  对手
 * @param {object} op   { to, health, chosenTarget?, chosenZone? }
 * @param {object|null} selfUnit 本卡若为从者，刚入场的那个单位
 */
function applySetHealthOp(self, foe, op, selfUnit) {
  const set = (u) => {
    if (!u || u.health <= 0) return;
    if (op.cls && !clsPrefixMatch(u.cls, op.cls)) return;
    u.health = Math.max(1, Number(op.health) || 1);
  };

  switch (op.to) {
    case 'enemyFollowerAll':
      for (const u of foe.board) set(u);
      break;
    case 'selfFollowerAll':
      for (const u of self.board) set(u);
      break;
    case 'selfUnit':
      set(selfUnit);
      break;
    case 'enemyFollowerChosen':
    case 'selfFollowerChosen':
    case 'boardCardChosen': {
      const pinned = chosenUnit(self, foe, op);
      if (pinned) {
        set(pinned);
        break;
      }
      // 没拿到玩家选择就退回确定性降级：攻击力最高的那只。（不许对全体生效）
      const pool = op.to === 'selfFollowerChosen' ? self.board : foe.board;
      const alive = pool.filter((u) => u.health > 0);
      if (alive.length) set(alive.reduce((a, b) => (Number(b.attack) || 0) > (Number(a.attack) || 0) ? b : a));
      break;
    }
    default:
      break; // 词表外的 target 由 effects.js 过滤，这里兜底不结算
  }
}

/**
 * 「使其失去所有能力」（silence）。
 *
 * 一次静默必须同时关掉**三处**承载，漏一处就是静默失效而不是少算：
 *   1. `u.grants`   —— 运行期关键词标记（【守护】【突进】【必杀】【屏障】…）。
 *                     core 侧 `has(u, mark)` 只读它，清空即全部失效。
 *   2. `u.keywords` —— 卡面中文关键词。投影层与策略层按它估值；不清会让 AI 继续
 *                     把一只已经没有【守护】的随从当成墙。
 *   3. 卡面时点能力（谢幕曲 / 攻击时 / 交战时 / 启动 / 进化时）—— 由 effects.js 的
 *                     `effectsOf()` 短路 `silenced` 实现。这里**绝不删** `u.effects`
 *                     与 `u.cardId`：沉默是可恢复的状态标记，删掉就把「沉默前是什么」
 *                     一起丢了。
 * 另外把「1回合可以攻击N次」收回 1：它同样是卡面能力，留着等于沉默后还能连击（多算）。
 *
 * @param {object} self 行动方
 * @param {object} foe  对手
 * @param {object} op   { to, count?, chosenTarget?, chosenZone? }
 * @param {object|null} selfUnit 本卡若为随从，刚入场的那个单位
 */
/**
 * 「使对手的主战者获得『受到的伤害+1』」（10474120 唯一王者·别西卜）。
 *
 * 只在主战者（`side`）上累加一个数字，不改任何血量：真正加伤是扣血那一刻
 * 由 hurtLeader 读出来的。这样「一次授予、多次生效」自然成立，也不需要
 * 记住「是哪张卡授的」。
 *
 * to 词表只放 foeLeader / selfLeader：
 *   foeLeader  —— 卡面「使对手的主战者获得…」（最常见）
 *   selfLeader —— 对称写法（「使自己的主战者获得…」，如自伤套路的代价）
 * 词表外的 to 整条不发生：这类 op 一旦落错边，结果是给对手加伤，属于最坏的方向。
 */
function applyLeaderDamageUpOp(self, foe, op) {
  const amount = Math.trunc(Number(op.amount) || 0);
  if (amount === 0) return;
  const side = op.to === 'foeLeader' ? foe : op.to === 'selfLeader' ? self : null;
  if (!side) return;
  // 夹取：脏数据（比如一个失控的 amount）不能把评分里的任意一脚算成斩杀。
  const cur = Math.trunc(Number(side.damageUp) || 0);
  side.damageUp = Math.max(0, Math.min(cur + amount, LEADER_DAMAGE_UP_MAX));
}

function applySilenceOp(self, foe, op, selfUnit = null) {
  const silence = (u) => {
    if (!u || !(u.health > 0)) return;
    u.silenced = true;
    u.grants = [];
    u.keywords = [];
    if ((Number(u.attacksPerTurn) || 1) > 1) {
      u.attacksPerTurn = 1;
      const left = Math.min(Number(u.attacksLeft) || 1, 1);
      u.attacksLeft = left;
      if (left <= 0) u.canAttack = false;
    }
  };
  // 目标张数：缺省 1（卡面绝大多数是「1 个随从」）。
  const want = Number.isFinite(Number(op.count)) && Number(op.count) > 0 ? Math.trunc(Number(op.count)) : 1;

  switch (op.to) {
    case 'enemyFollowerAll':
      for (const u of foe.board ?? []) silence(u);
      break;
    case 'selfFollowerAll':
      for (const u of self.board ?? []) silence(u);
      break;
    case 'selfUnit':
      silence(selfUnit);
      break;
    case 'enemyFollowerChosen':
    case 'boardCardChosen': {
      const pinned = chosenUnit(self, foe, op);
      if (pinned) {
        silence(pinned);
        // 「选择…2个随从」的补齐口径与伤害段完全一致（同一套 pickTargets），
        // 否则同一张卡会沉默一只、打另一只。
        const rest = want - 1;
        if (rest > 0) {
          const pool = (foe.board ?? []).filter((u) => u.health > 0 && u !== pinned);
          for (const t of pickTargets(pool, rest)) silence(t);
        }
        break;
      }
      // 没指定（或指定的已经不在了）：退回与伤害段相同的确定性挑法。
      for (const t of pickTargets((foe.board ?? []).filter((u) => u.health > 0), want)) silence(t);
      break;
    }
    case 'selfFollowerChosen': {
      const pinned = chosenUnit(self, foe, op);
      if (pinned) {
        silence(pinned);
        const rest = want - 1;
        if (rest > 0) {
          const pool = (self.board ?? []).filter((u) => u.health > 0 && u !== pinned);
          for (const t of pickTargets(pool, rest)) silence(t);
        }
        break;
      }
      for (const t of pickTargets((self.board ?? []).filter((u) => u.health > 0), want)) silence(t);
      break;
    }
    default:
      break; // 词表外的 target 由 effects.js 过滤，这里兜底不结算
  }
}

function applyBuffOp(self, foe, op, selfUnit, entrant = null) {  const bump = (u) => {
    if (!u || u.health <= 0) return;
    // op.cls 是卡面「自己的其他所有梦魇·随从+2/+2」里的职业限定：对不上的不吃这一口。
    // 与 grant 的同类过滤同一套前缀匹配（库里写「皇家」而卡面写「皇家护卫」）。
    if (op.cls && !clsPrefixMatch(u.cls, op.cls)) return;
    u.attack = Math.max(0, (Number(u.attack) || 0) + op.deltaAttack);
    u.health = (Number(u.health) || 0) + op.deltaHealth;
    if (op.deltaHealth > 0) {
      u.maxHealth = (Number(u.maxHealth) || Number(u.health) || 0) + op.deltaHealth;
    }
    // 「回合结束前」的增益要记住，回合结束回退。记在单位上而不是结算方，
    // 是因为同一个随从可能被多条临时增益叠到，回退必须逐条镜像。
    if (op.until === 'endOfTurn') {
      u.tempBuffs = [...(u.tempBuffs ?? []), { attack: Number(op.deltaAttack) || 0, health: Number(op.deltaHealth) || 0 }];
    }
  };

  // 己方增益：自动挑攻击力最高的（并列时挑血厚的），排除刚入场的本卡。
  const bestOwn = (pool) =>
    [...pool].sort(
      (x, y) => (Number(y.attack) || 0) - (Number(x.attack) || 0) || (Number(y.health) || 0) - (Number(x.health) || 0),
    );

  switch (op.to) {
    case 'selfUnit':
      bump(selfUnit); // 「本随从+X/+Y」，只作用于刚入场的这张卡
      break;
    case 'entrant':
      // 监听时点里的「使其-1/-1」：目标就是入场者。没拿到入场者（不在监听时点）
      // 就整条不结算——绝不能退回监听者自己。
      if (entrant) bump(entrant);
      break;
    case 'enemyFollowerChosen':
    case 'boardCardChosen': {
      const pinned = chosenUnit(self, foe, op);
      if (pinned) {
        bump(pinned);
        break;
      }
      for (const t of pickTargets(foe.board.filter((u) => u.health > 0), op.count)) bump(t);
      break;
    }
    // 「全体」也必须过 where/cls：「使自己的战场上的所有『天晶魔手』+1/+0」若不过滤，
    // 就会给场上每一只都贴一口——那不是少算一点，是把整局算穿。where/cls 都缺席时
    // poolForCls 与原来的整表遍历等价（只额外滤掉 health<=0，而 bump 本来也会拒）。
    // 这一支与 grant 的同类分支（L1131 起）从此同一口径。
    case 'enemyFollowerAll':
      for (const u of poolForCls(foe.board, op)) bump(u);
      break;
    case 'selfFollowerAll':
      for (const u of poolForCls(self.board, op)) bump(u);
      break;
    case 'otherSelfFollowerAll':
      for (const u of poolForCls(self.board, op)) if (u !== selfUnit) bump(u);
      break;
    case 'selfFollowerChosen': {
      const pinned = chosenUnit(self, foe, op);
      if (pinned) {
        bump(pinned);
        break;
      }
      const pool = self.board.filter((u) => u.health > 0 && u !== selfUnit);
      for (const t of bestOwn(pool).slice(0, op.count)) bump(t);
      break;
    }
    case 'selfFollowerRandom': {
      // 「使自己的战场上的随机1个随从+1/+1」：与破坏侧的 selfFollowerRandom 同一口径，
      // 都走 pickTargets（确定性挑残血的）。纹章本体不在 board 里，排除 selfUnit 是空操作，
      // 但保留它让这条与旁边的 selfFollowerChosen 写法一致。
      // 为什么要这一支而不是复用 selfFollowerChosen：chosen 是「挑攻击力最高的」，
      // 随机就该是随机——同一句话里的 buff 与 grant 还得分到同一个单位身上。
      // 走 poolForCls 是为了让具名句式「随机1个『X』+1/+0」能把 where.name 传下来；
      // where/cls 都缺席时它与原来的 filter 完全等价。
      const pool = poolForCls(self.board.filter((u) => u && u !== selfUnit), op);
      for (const t of pickTargets(pool, op.count)) bump(t);
      break;
    }
    case 'selfFollowerLeftmost': {
      // 「使自己的战场上的从左起的 N 个随从+1/+0」（11043310）：位置顺序是卡面写死的，
      // 既不是随机也不是玩家指定。board 数组本身就是从左到右的登场顺序，所以直接取前 N。
      // 与上面几支的差别只在**选谁**，因此同样过 poolForCls/where/cls。
      const pool = poolForCls(self.board, op);
      for (const u of pool.slice(0, Math.max(1, op.count))) bump(u);
      break;
    }
    default:
      break; // 词表外的 target 由 effects.js 过滤，这里兜底不结算
  }
}

/**
 * 关键词授予：把中文关键词翻成场面标记贴到单位上。
 *
 * 翻译只认 ruleset.grantsOf——引擎不认关键词字面。缺 ruleset 时**什么都不贴**：
 * 猜一个默认标记（比如把「屏障」当成减伤）比不贴更危险，会让斩杀线凭空虚高。
 *
 * @param {object} self 行动方
 * @param {object} foe  对手
 * @param {object} op   { to, keyword, count, chosenTarget? }
 * @param {object|null} selfUnit 本卡若为从者，刚入场的那个单位
 * @param {object|undefined} ruleset 提供 grantsOf 的规则集
 */
function applyGrantOp(self, foe, op, selfUnit, ruleset, entrant = null, attackTarget = null) {
  const marks = typeof ruleset?.grantsOf === 'function' ? ruleset.grantsOf(op.keyword) : [];
  if (!marks.length) return;

  const tag = (u) => {
    if (!u || u.health <= 0) return;
    // 卡名/卡号限定（可选，缺省不限）。用来表达「选择自己的战场上的1个『某某』」这类
    // 把对象钉死在**特定卡**上的目标词（90054320 爱绝的飞翔只肯给本体 10354120 疾驰）。
    // 不加这道守卫时，selfFollowerChosen 退化成「场上最强的那个」，疾驰就贴到了别的随从
    // 身上——凭空多出一次攻击，方向是**多算**，正是纪律里最不能接受的那一侧。
    // 只挡不改：命中不了就整条不结算（少给），绝不改成「那就贴给别人」。
    if (op.cardId != null && String(u.cardId) !== String(op.cardId)) return;
    if (op.name != null && u.name !== op.name) return;
    // op.until 存在＝带时限的授予（「对手的回合结束前，使其获得…」）。它不进 grants
    // （那是永久标记），而是记在 tempGrants 上，由 revertTempBuffs 在持有者自己的
    // 回合结束时清掉。授予方在自己回合给出、持有者是对手，于是正好在对手回合结束到期。
    if (op.until) {
      u.tempGrants = Array.isArray(u.tempGrants) ? u.tempGrants : [];
      for (const m of marks) if (!u.tempGrants.includes(m)) u.tempGrants.push(m);
      return;
    }
    u.grants = Array.isArray(u.grants) ? u.grants : [];
    for (const m of marks) if (!u.grants.includes(m)) u.grants.push(m);
    // 疾驰/突进共同点是「当回合即可攻击」。只往上抬、绝不往下压；
    // 若本回合已经攻击过则不再凭空复活攻击权。
    if (marks.includes('rush') && (Number(u.attack) || 0) > 0 && !u.hasAttackedThisTurn) u.canAttack = true;
  };

  const bestOwn = (pool) =>
    [...pool].sort(
      (x, y) => (Number(y.attack) || 0) - (Number(x.attack) || 0) || (Number(y.health) || 0) - (Number(x.health) || 0),
    );

  // 「全体」类目标的对象有时是**刚入场的一小批**（「使那2个『怨灵』获得【虹吸】」）。
  // 场上若还留着同名的旧单位，全贴会扩大范围（误算），所以按 op.limit 收窄。
  // 取**末位**而不是最强：board 的追加顺序就是入场顺序，末位正是刚入场的那批；
  // 按攻击力排序会去贴场上原本更大的同名单位，与卡面指的完全不是同一批。
  const limitPool = (pool, op) => {
    const lim = Number(op.limit);
    if (!Number.isFinite(lim) || lim <= 0 || pool.length <= lim) return pool;
    return pool.slice(pool.length - lim);
  };

  switch (op.to) {
    case 'selfUnit':
      tag(selfUnit);
      break;
    case 'attackTarget':
      tag(attackTarget);
      break;
    case 'selfFollowerAll':
      // 自己的全体也要过 where：「使自己的战场上的所有妖精·随从获得【毁灭】」若不过滤，
      // 就会给场上每一只都贴上毁灭——那不是少算一点，是把斩杀线算穿。
      // 职业限定（op.cls）同理，一并交给 poolForCls。
      for (const u of limitPool(poolForCls(self.board, op), op)) tag(u);
      break;
    case 'otherSelfFollowerAll':
      for (const u of limitPool(poolForCls(self.board, op), op)) if (u !== selfUnit) tag(u);
      break;
    case 'selfFollowerChosen': {
      const pinned = chosenUnit(self, foe, op);
      if (pinned) {
        tag(pinned);
        break;
      }
      // 降级时同样要过 where：「选择自己的 1 个巨像·随从」在场上有别的更大的随从时
      // 不能退而求其次贴到它身上。
      const pool = poolForCls(self.board, op).filter((u) => u !== selfUnit);
      for (const t of bestOwn(pool).slice(0, op.count)) tag(t);
      break;
    }
    case 'enemyFollowerAll':
      for (const u of poolForCls(foe.board, op)) tag(u);
      break;
    case 'enemyFollowerRandom':
      // 「随机X个」：X 可能是动态的（纹章数），已在 applyDamageOps 里物化成 op.count。
      for (const t of pickTargets(poolForCls(foe.board, op), op.count)) tag(t);
      break;
    case 'enemyFollowerChosen':
    case 'boardCardChosen': {
      const pinned = chosenUnit(self, foe, op);
      if (pinned) tag(pinned);
      else for (const t of pickTargets(poolForCls(foe.board, op), op.count)) tag(t);
      break;
    }
    case 'selfFollowerRandom': {
      // 与 applyBuffOp 的同名分支必须给出**同一个**单位：「使随机1个随从-2/-0且获得
      // 【守护】」是两条 op。pickTargets 按 health 升序、并列时按 attack 升序，
      // 而 -2/-0 不动 health，所以先跑哪支都落到同一人身上。
      const pool = poolForCls(self.board, op).filter((u) => u !== selfUnit);
      for (const t of pickTargets(pool, op.count)) tag(t);
      break;
    }
    case 'entrant':
      // 监听器句：「自己的其他随从进入战场时，使其获得【突进】」。
      // 目标由调用方以 opts.entrant 传入；不在监听时点（拿不到 entrant）就整条跳过，
      // 绝不退回 selfUnit——那会变成「监听者自己获得突进」，是不折不扣的误算。
      // op.cls 是卡面「其他X·随从」的职业限定，对不上也不贴。
      if (op.cls && !clsPrefixMatch(entrant?.cls, op.cls)) break;
      tag(entrant);
      break;
    case 'selfFollowerLeftmost': {
      // 与 applyBuffOp 的同名分支必须落在同一批单位上：「使其+1/+0并获得【守护】」
      // 是两条 op，各自抽样就会一半贴在左边的随从、另一半贴到别处。
      // 两侧都按 board 数组序取前 N，参数一致就必然同一批。
      const pool = poolForCls(self.board, op);
      for (const u of pool.slice(0, Math.max(1, op.count))) tag(u);
      break;
    }
    default:
      break;
  }
}

/**
 * 「自己的回合结束时，使本随从消失」：给单位挂一个到期标记，**不当场结算**。
 *
 * 为什么不能复用 destroy：destroy 是「现在就走」，而这句话的时点是持有者自己的
 * 回合结束——此刻离场会让本回合的场面判断全错（AI 会以为交换已经完成）。
 * 所以只写标记，由 expireMarkedDeaths 在回合结束的收尾段落地。
 *
 * 目标池的抽法与 applyGrantOp 完全一致（同 count、同 countSpec、同 where），
 * 因为这句话的授予与到期离场必须落在**同一批**单位上：两条 op 各自随机抽样就会
 * 出现「贴了标记的那只没走、走的是另一只」。pickTargets 的排序是确定性的，
 * 参数一致就必然同一批。
 */
function applyExpireOp(self, foe, op, selfUnit, entrant = null, attackTarget = null) {
  const mark = (u) => {
    if (!u || u.health <= 0) return;
    // 同一单位上只留一个到期时点：卡面目前也只有这一种（自己的回合结束时）。
    u.expire = { at: op.at ?? 'ownTurnEnd', mode: op.mode === 'destroy' ? 'destroy' : 'vanish' };
  };

  switch (op.to) {
    case 'selfUnit':
      mark(selfUnit);
      break;
    case 'attackTarget':
      mark(attackTarget);
      break;
    case 'selfFollowerAll':
      for (const u of poolForCls(self.board, op)) mark(u);
      break;
    case 'otherSelfFollowerAll':
      for (const u of poolForCls(self.board, op)) if (u !== selfUnit) mark(u);
      break;
    case 'selfFollowerChosen':
      for (const t of pickTargets(poolForCls(self.board, op).filter((u) => u !== selfUnit), op.count)) mark(t);
      break;
    case 'selfFollowerRandom':
      for (const t of pickTargets(poolForCls(self.board, op).filter((u) => u !== selfUnit), op.count)) mark(t);
      break;
    case 'enemyFollowerAll':
      for (const u of poolForCls(foe.board, op)) mark(u);
      break;
    case 'enemyFollowerRandom':
      for (const t of pickTargets(poolForCls(foe.board, op), op.count)) mark(t);
      break;
    case 'enemyFollowerChosen':
    case 'boardCardChosen': {
      const pinned = chosenUnit(self, foe, op);
      if (pinned) mark(pinned);
      else for (const t of pickTargets(poolForCls(foe.board, op), op.count)) mark(t);
      break;
    }
    case 'entrant':
      mark(entrant);
      break;
    default:
      break;
  }
}

/**
 * 把「到特定时点离场」的标记落地：把标记到的单位置 0 血并打上消失标记。
 *
 * 返回本次离场的单位，收尸仍由调用方（两个引擎各自的清场流程）负责——
 * 收尸会连带触发【谢幕曲】，而「消失」按规则**不触发**谢幕曲，
 * 所以这里给 mode !== 'destroy' 的单位打 vanished 标记，把分流交给既有的
 * settleDeaths / simLastWords（它们已经认这个标记，见 applyDestroyOp）。
 */
export function expireMarkedDeaths(player, at = 'ownTurnEnd') {
  const out = [];
  for (const u of player?.board ?? []) {
    if (!u || u.health <= 0) continue;
    const e = u.expire;
    if (!e || e.at !== at) continue;
    u.health = 0;
    if (e.mode !== 'destroy') u.vanished = true;
    delete u.expire;
    out.push(u);
  }
  return out;
}

/**
 * 挂「回合结束时，对自己的主战者造成N点伤害，对本随从造成M点伤害」这份债。
 *
 * 与 applyExpireOp 是同一族的延迟时点：**当场什么都不做**，只往单位上写一份声明，
 * 由持有者自己的回合结束去兑现（真结算见 adapter/mock-game.js 的 resolveTurnEnd
 * 的 a0 段）。为什么不折成 damage op：卡面写的时点是持有者的回合结束，而这张卡
 * （缠绕密林·丽梅格 的超进化时）是在**我的回合**打出的——当场落血会把两个回合
 * 之后才该发生的两件事提前到现在，对手的血线会被算低、场面交换也会被判错。
 *
 * 抽池规则与 applyGrantOp / applyExpireOp 完全一致（同 count、同 countSpec、同 where），
 * 因为它们在同一句话里必须落在同一批单位上：各自随机抽样就会三批人。
 */
export function applyGrantTurnEndOp(self, foe, op, selfUnit) {
  const leader = Number(op.leader) || 0;
  const unit = Number(op.unit) || 0;
  if (leader <= 0 && unit <= 0) return;

  const mark = (u) => {
    if (!u || u.health <= 0) return;
    // 同一单位只留一份债：目前卡面没有叠两层的情形，后写覆盖前写即可。
    u.turnEndHurt = { leader, unit };
  };

  switch (op.to) {
    case 'selfUnit':
      mark(selfUnit);
      break;
    case 'enemyFollowerAll':
      for (const u of poolForCls(foe.board, op)) mark(u);
      break;
    case 'enemyFollowerRandom':
      for (const t of pickTargets(poolForCls(foe.board, op), op.count)) mark(t);
      break;
    case 'enemyFollowerChosen':
    case 'boardCardChosen': {
      const pinned = chosenUnit(self, foe, op);
      if (pinned) mark(pinned);
      else for (const t of pickTargets(poolForCls(foe.board, op), op.count)) mark(t);
      break;
    }
    default:
      break; // 词表外的 target 由 effects.js 挡住，这里兜底不结算
  }
}

/**
 * 授予「1回合可以攻击N次」。
 *
 * 这是独立于关键词的一条能力：中文关键词表里没有它，grants 也贴不了标记，只能改
 * `attacksPerTurn / attacksLeft` 这两个数值。三条纪律：
 *   1. **只加不减**：delta 为负是数据错误，直接忽略——卡面只有「可以攻击N次」这一种方向。
 *   2. **本回合已经攻击过也要能再用一次**：授予发生在「攻击时」，此刻 spendAttack 尚未执行，
 *      所以 attacksLeft 补到上限之后，紧随其后的 spendAttack 会把它减到上限-1，正好够再动
 *      一次。这个顺序不是巧合，改 fireAttackWatchers 的位置就会失准。
 *   3. **到期回收**：op.until 存在时把增量记进 tempAttackTimes，由 revertTempBuffs 在
 *      持有者自己的回合结束时减回去。永久授予（无 until）不进这本账。
 *
 * @param {object} self 行动方
 * @param {object} foe  对手
 * @param {object} op   { to, delta, count, chosenTarget?, cls? }
 * @param {object|null} selfUnit 本卡若为从者，刚入场的那个单位
 * @param {object|null} entrant  监听时点里的入场者/攻击者
 */
function applyAttackTimesOp(self, foe, op, selfUnit, entrant = null) {
  const delta = Number(op.delta) || 1;
  if (delta <= 0) return;

  const bump = (u) => {
    if (!u || u.health <= 0) return;
    u.attacksPerTurn = Math.max(1, (Number(u.attacksPerTurn) || 1) + delta);
    u.attacksLeft = Math.max(Number(u.attacksLeft) || 0, 0) + delta;
    // 已经攻击完的单位要恢复到「还能动」，否则加出来的次数用不上。
    u.canAttack = u.attacksLeft > 0;
    if (op.until) u.tempAttackTimes = (Number(u.tempAttackTimes) || 0) + delta;
  };

  switch (op.to) {
    case 'selfUnit':
      bump(selfUnit);
      break;
    case 'entrant':
      // 与 applyGrantOp 同一条纪律：监听时点拿不到入场者就整条不结算，
      // 绝不退回 selfUnit——那会把能力贴到监听者自己身上。
      if (op.cls && !clsPrefixMatch(entrant?.cls, op.cls)) break;
      bump(entrant);
      break;
    case 'selfFollowerAll':
      for (const u of self.board) bump(u);
      break;
    case 'otherSelfFollowerAll':
      for (const u of self.board) if (u !== selfUnit) bump(u);
      break;
    case 'selfFollowerChosen': {
      const pinned = chosenUnit(self, foe, op);
      if (pinned) {
        bump(pinned);
        break;
      }
      const pool = self.board.filter((u) => u.health > 0 && u !== selfUnit);
      const sorted = [...pool].sort(
        (x, y) => (Number(y.attack) || 0) - (Number(x.attack) || 0) || (Number(y.health) || 0) - (Number(x.health) || 0),
      );
      for (const t of sorted.slice(0, Number(op.count) || 1)) bump(t);
      break;
    }
    case 'enemyFollowerAll':
      for (const u of foe.board) bump(u);
      break;
    default:
      break;
  }
}

/**
 * 回复生命。
 *
 * 主战者回血必须封顶：生命上限是公开规则（ruleset.leaderHealth），
 * 不封顶会让「回复 5 点」在 19 血时凭空造出 24 血，对手的斩杀线就被算错了。
 * 已经超过上限（有提升上限的卡）时不往下压。
 * 上限本身也可能被卡面改过（「使主战者的生命值最大值±N」），所以先读这一方自己的
 * maxHealth，只在它缺失时才退回规则值——否则上限被降 2 之后，回血还能补回旧上限。
 */
function applyHealOp(self, op, selfUnit, ruleset) {
  const amount = Number(op.amount);
  if (!Number.isFinite(amount) || amount <= 0) return;

  if (op.to === 'selfLeader') {
    const cap = Number(self.maxHealth ?? ruleset?.leaderHealth ?? 20);
    self.health = Math.max(self.health, Math.min(self.health + amount, Math.max(cap, self.health)));
    // 「自己的主战者回复时」：即使满血回 0 点也算一次回复（见 FAQ「灼热的安纳提玛·班德奈特」）。
    // 记一笔脉冲，由 adapter 在收尸/结算收口处消费（settleLeaderHealWatchers）。
    self.leaderHealPulse = (Number(self.leaderHealPulse) || 0) + 1;
    return;
  }

  if (op.to === 'selfFollowerAll') {
    for (const u of self.board ?? []) {
      if (!u || u.health <= 0) continue;
      u.health = Math.min(u.health + amount, Number(u.maxHealth ?? u.health));
    }
    return;
  }

  if (op.to === 'selfUnit') {
    const u = selfUnit;
    if (!u || u.health <= 0) return;
    u.health = Math.min(u.health + amount, Number(u.maxHealth ?? u.health));
  }
}

/**
 * 「本随从进化。」
 *
 * 落在**刚打出/召唤出来的那一张**身上，所以不需要目标选择——这正是它比
 * 「使其进化」好提取的地方：后者要指定谁进化，提取器确定不了对象。
 *
 * 免费、不吃本回合那一次、不发动【进化时】——三条都由 ruleset.evolution.byEffect
 * 声明，这里只负责把结果记到 counters 上并停手。已进化过的随从会被 evolveByEffect
 * 拒掉，于是 times>1 的情形自然只发生一次。
 */
function applySelfEvolveOp(self, op, selfUnit, ruleset) {
  if (!selfUnit) return;
  const times = Number(op.times) || 1;
  for (let i = 0; i < times; i += 1) {
    const r = evolveByEffect(selfUnit, op.mode, ruleset);
    if (!r.ok) return;
    // 效果进化仍计入【奥义_N】【解放奥义_N】的进化次数（ruleset: countsAsEvolution）。
    bumpCounters(self, 'EVOLVE', null, ruleset);
  }
}

/**
 * 「使自己的战场上的进化前的随从进化」（【奥义】）/「改为超进化」（【解放奥义】）。
 *
 * 与 applySelfEvolveOp 的分工：那个作用于「本随从」，这个作用于**场面上的其它随从**，
 * 所以对象只能到结算期才确定。挑法按血量升序（与 pickTargets 的降级取向一致，
 * 见那里的注释：不追求还原玩家的真实选择，只保证不会算出比真实更强的局面）。
 *
 * alsoSelf：卡面写「该随从与本随从进化」时才置位——本随从也是这场效果的对象之一。
 * 不进化的对象：已经进化过的（evolveByEffect 会拒），所以不必在这里预筛。
 */
function applyEvolveBoardOp(self, op, selfUnit, ruleset) {
  if (!self) return;
  const board = Array.isArray(self.board) ? self.board.filter((u) => u && u.health > 0) : [];
  // all（「战场上的所有进化前的随从」）按字面把本随从也算进去——同一批卡里，
  // 想排除自己的那张会写成「其他的随从」+「该随从与本随从进化」（尤斯提斯），
  // 措辞差异就是规则差异，不能统一成一套。
  const base = op.all === true ? board : board.filter((u) => u !== selfUnit);
  const pool = [...base].sort((x, y) => (Number(x.health) || 0) - (Number(y.health) || 0));
  const want = op.all === true ? pool.length : Math.max(0, Math.trunc(Number(op.count) || 0));
  const targets = pool.slice(0, want);
  const list = op.alsoSelf === true && selfUnit ? [selfUnit, ...targets] : targets;
  for (const u of list) {
    const r = evolveByEffect(u, op.mode === 'super' ? 'super' : 'normal', ruleset);
    // 效果进化计入【奥义_N】的进化次数——与 applySelfEvolveOp 同一口径。
    if (r.ok) bumpCounters(self, 'EVOLVE', null, ruleset);
  }
}

/**
 * 「破坏自己的『纹章：X』」。
 *
 * 不做「没找到就报错」：卡面若写「若有则」就是条件句，没有同名纹章时本来就该空转。
 * 与倒计数到期分开走（见 core/emblem.js 的 removeEmblem）。
 */
function applyEmblemRemoveOp(self, op, opts) {
  if (!self || !op.emblemName) return;
  const removed = removeEmblem(self, op.emblemName);
  if (removed.length > 0 && Array.isArray(opts.emblemLog)) {
    for (const e of removed) opts.emblemLog.push({ who: opts.who ?? null, gained: false, reason: 'destroyed', emblem: e });
  }
}

/**
 * 舍弃手牌。
 *
 * 不按「价值」挑牌：自己的手牌看得见内容、对手的只看得见张数，若按价值挑，
 * 等于用全知信息做决定——评分层一旦调整权重，这套挑法就会反过来误导决策。
 * 引擎只保证张数扣对，固定从末尾丢（末尾是最新抽到的，破坏既有计划最小）。
 * 真正的选牌权在决策层。
 */
function applyDiscardOp(player, op) {
  if (!player) return 0;
  const want = Math.max(0, Math.trunc(Number(op.count) || 0));
  if (want <= 0) return 0;

  const hand = Array.isArray(player.hand) ? player.hand : null;
  if (!hand) {
    // 带判据（「舍弃其中随机1张证据·护符」）时手牌里没有内容就判不了弃哪张：
    // 宁可一张都不弃，也不能把关键手牌随手丢掉。
    if (op.where && typeof op.where === 'object') return 0;
    // 浅模拟与对手侧只有张数，没有内容。
    const n = Math.min(Math.max(0, Number(player.handCount ?? 0)), want);
    player.handCount = Math.max(0, Number(player.handCount ?? 0) - want);
    return n;
  }

  // 「舍弃自己的手牌中的证据·护符」这类定点弃牌：op.where 给出挑哪一张。
  // 认不出判据就整条不弃——「随手丢一张」是误算，宁可少弃（方向是漏算）。
  const matches = (c) => {
    if (!c || typeof c !== 'object') return false;
    const where = op.where && typeof op.where === 'object' ? op.where : null;
    if (!where) return true;
    const tribe = typeof where.tribe === 'string' ? where.tribe : '';
    if (tribe && !(Array.isArray(c.tribe) && c.tribe.includes(tribe))) return false;
    const type = typeof where.type === 'string' ? where.type : '';
    if (type) {
      // 卡库写 minion，手牌投影写 follower（两者同义，见 draw.js 的同类折算）。
      const same = (a, b) => a === b || (a === 'minion' && b === 'follower') || (a === 'follower' && b === 'minion');
      if (!same(String(c.type ?? ''), type)) return false;
    }
    const kw = typeof where.keyword === 'string' ? where.keyword : '';
    if (kw && !(Array.isArray(c.keywords) && c.keywords.includes(kw))) return false;
    return true;
  };

  // 「使自己的手牌中的随机1张**费用最小**的卡牌消失」（90061140 地害之兔）：
  // 卡面把挑哪张写死了，才允许引擎按卡面挑。同费用取手牌里靠前的一张
  // （确定性取第一张：随机挑需要注入 RNG，为一张卡开一条新随机源不值得；
  //  代价是同费用时挑的是"最早抽到的"，与真随机的差别仅限同费用内部）。
  if (op.pickMode === 'minCost') {
    let idx = -1;
    let best = Infinity;
    hand.forEach((c, i) => {
      if (!matches(c)) return;
      const cost = Number(c?.cost ?? c?.originalCost ?? 0) || 0;
      if (cost < best) {
        best = cost;
        idx = i;
      }
    });
    if (idx < 0) return 0;
    const gone = hand.splice(idx, 1);
    // 「消失」不是「舍弃」：卡不进墓地（vanish:true 时跳过墓地记账）。
    if (op.vanish !== true) player.cemetery = Number(player.cemetery ?? 0) + gone.length;
    player.handCount = hand.length;
    return gone.length;
  }

  // 「舍弃自己的手牌中的**所有**证据·护符」（11044110 天噬三恶·莱特欧芙）：
  // all 只对带判据的弃牌有意义（无限定就等于把手牌全弃），所以缺 where 时不认 all。
  if (op.all === true && op.where && typeof op.where === 'object') {
    const keep = [];
    let n = 0;
    for (const c of hand) {
      if (matches(c)) n += 1;
      else keep.push(c);
    }
    if (n <= 0) return 0;
    hand.length = 0;
    hand.push(...keep);
    if (op.vanish !== true) player.cemetery = Number(player.cemetery ?? 0) + n;
    player.handCount = hand.length;
    return n;
  }

  // 有判据但没写 all：挑第一张匹配的（确定性，不引随机源）。
  if (op.where && typeof op.where === 'object') {
    // 无判据 = 卡面就是「随机N张」（挑哪张不影响结果时按靠后丢弃，保持原有行为）。
    const idx = hand.findIndex((c) => matches(c));
    if (idx < 0) return 0;
    const gone = hand.splice(idx, 1);
    if (op.vanish !== true) player.cemetery = Number(player.cemetery ?? 0) + gone.length;
    player.handCount = hand.length;
    return gone.length;
  }
  const n = Math.min(hand.length, want);
  if (n <= 0) return 0;
  const gone = hand.splice(hand.length - n, n);
  // 舍弃进墓地（谢幕曲不发动：只有「被破坏」才触发谢幕曲，这是两件事）。
  // 「消失」变体（vanish:true）不进墓地——两者是不同的事件。
  if (op.vanish !== true) player.cemetery = Number(player.cemetery ?? 0) + gone.length;
  player.handCount = hand.length;
  return gone.length;
}

/**
 * 资源回复 / 扩张。
 *
 * 两种资源的语义差别必须分开处理：
 * - `maxPp`（「使自己的能量点最大值+1」）抬高整局上限，并且当回合立刻多出 1 点可用 PP
 *   ——游戏里 ramp 是「本回合就能多打一张」的即时收益，只加上限会让评分严重低估它。
 * - `pp`（「回复2点能量点」）只补余额，不得越过 maxPp。
 * 进化点同理：`ep` 普通、`sep` 超进化，各有自己的上限（ruleset.evolution）。
 */
function applyRestoreOp(self, op, ruleset) {
  const amount = Number(op.amount);
  if (!Number.isFinite(amount) || amount === 0) return;

  if (op.what === 'maxPp') {
    // PP 上限写在 ruleset.resource.max（不是 maxResource，也没有 raw.pp）。
    const cap = Number(ruleset?.resource?.max ?? 10);
    const before = Number(self.maxResource ?? 0);
    self.maxResource = Math.min(before + amount, Math.max(cap, before));
    const gained = self.maxResource - before;
    if (gained > 0) {
      const cur = Number(self.resource ?? 0);
      self.resource = Math.min(cur + gained, self.maxResource);
    }
    return;
  }

  if (op.what === 'pp') {
    const cap = Number(self.maxResource ?? 10);
    self.resource = Math.min(Number(self.resource ?? 0) + amount, Math.max(cap, Number(self.resource ?? 0)));
    return;
  }

  if (op.what === 'ep' || op.what === 'sep') {
    const maxKey = op.what === 'ep' ? 'maxEpRemaining' : 'maxSepRemaining';
    const key = op.what === 'ep' ? 'epRemaining' : 'sepRemaining';
    const start = Number(ruleset?.evolution?.[op.what === 'ep' ? 'epStart' : 'sepStart'] ?? 2);
    // 上限就是 max<Key>（座位不维护时退回起始值）。本引擎尚未建模「进化点上限随回合增长」，
    // 所以装满时「回复1点进化点」按上限原样吃掉——这是上限语义，不是丢失效果。
    const cap = Number(self[maxKey] ?? start);
    self[key] = Math.min(Number(self[key] ?? 0) + amount, Math.max(cap, start));
  }
}


/**
 * 把一组伤害操作真正落到场上，并清掉尸体。
 *
 * @param {object} self       行动方（读 health / board）
 * @param {object} foe        对手（读 health / board）
 * @param {Array} ops         core/effects.js 归一化出来的操作
 * @param {object|null} selfUnit 本卡若为从者，刚入场的那个单位
 *                               （「其他所有随从」必须排除它自己）
 * @param {object} [ruleset]  只有 grant 用得上：关键词→场面标记的翻译表。
 *                            缺省时 grant 静默跳过，其余操作不受影响。
 * @param {object} [opts]     结算上下文：【攻击时】要用的 attackTarget / attackLeader。
 *                            只有它们带得出「这次攻击打的是谁」这一事实。
 * @returns {{foeDeaths: Array, selfDeaths: Array}} 被打死的单位，供调用方记墓地
 */
/**
 * 监听时点的**入场者过滤**：「自己的海洋·随从进入战场时，使其+1/+1」只对海洋随从结算。
 *
 * 条件描述的是入场者（opts.entrant），不是监听者。拿不到入场者时调用方一律不结算——
 * 把条件套到监听者身上是误算，比漏算危险。
 */
export function entrantMatches(when, entrant, ruleset = null) {
  if (!entrant || !when || typeof when !== 'object') return false;
  if (when.tribe) {
    const tribes = Array.isArray(entrant.tribe) ? entrant.tribe : [];
    if (!tribes.includes(when.tribe)) return false;
  }
  if (when.keyword) {
    // 关键词在单位上有两处落点：卡面 keywords（中文名）与运行期 grants（内部标记）。
    // 中文名没法直接跟标记比——【疾驰】落地是 rush + canHitLeader **两个**标记，
    // 只拿到 rush 的是【突进】。所以先借 ruleset.grantsOf 反向翻译，要求标记全中；
    // 翻译不出来（未知关键词）或标记不齐时，再退回中文直接比对。
    const kws = Array.isArray(entrant.keywords) ? entrant.keywords : [];
    const grants = Array.isArray(entrant.grants) ? entrant.grants : [];
    const marks = typeof ruleset?.grantsOf === 'function' ? ruleset.grantsOf(when.keyword) : [];
    const byMark = marks.length > 0 && marks.every((m) => grants.includes(m) || kws.includes(m));
    if (!byMark && !kws.includes(when.keyword)) return false;
  }
  if (when.name && String(entrant.name ?? '') !== String(when.name)) return false;
  // 入场者的**卡牌类型**（「自己【融合】护符时，…」，11072110 人灭富豪）：
  // 融合材料只有「卡牌类型」这一个可判的属性，手牌条目带 type，
  // 场地单位带 cardType。两处都认；都缺失时按不匹配处理（漏算，不误算）。
  if (when.type) {
    const t = String(entrant.type ?? entrant.cardType ?? '');
    if (t !== String(when.type)) return false;
  }
  // 入场者的**原始费用**（「自己的原始费用为5或以上的随从进入战场时」10673310 /
  // 「自己的原始费用为3的随从超进化时」10441120）：与门槛 ownUnitCost 同一条口径，
  // 只认卡面数字——用当前费用会让减费后的 5 费随从绕过门槛，那是误算。
  // 缺 originalCost 时退回 cost（手牌条目自带 cost，场面单位由 makeUnit 补齐原值）。
  if (when.minCost != null) {
    const need = Number(when.minCost);
    if (!Number.isFinite(need)) return false;
    if ((Number(entrant.originalCost ?? entrant.cost) || 0) < need) return false;
  }
  if (when.costEq != null) {
    const need = Number(when.costEq);
    if (!Number.isFinite(need)) return false;
    if ((Number(entrant.originalCost ?? entrant.cost) || 0) !== need) return false;
  }
  // 「自己的**超进化后**的随从攻击随从时」这类限定问的是**入场者自己**有没有超进化过，
  // 与 gate.evolved==='super'（判全场有没有超进化随从）不是一回事，所以挂在 when 上。
  // 进化过的单位同时带 evolved，只判 superEvolved 就够了：普通进化不会误命中。
  if (when.superEvolved && entrant.superEvolved !== true) return false;
  return true;
}

/**
 * 单位是否「受伤」：当前血量**严格低于**生命上限。
 *
 * 判据只认 maxHealth，不拿卡面原始生命值来猜：
 *   - 被 +0/+1 加过血的随从，血量高于原生命值却没超上限，那不是受伤；
 *   - 上限被降过（「使随从的生命值上限-2」）时，血量等于新上限同样不算受伤。
 * 两个数缺一个就返回 false——判不出受伤就当没受伤，宁可漏算。
 */
function isInjuredUnit(u) {
  if (!u) return false;
  const hp = Number(u.health);
  const max = Number(u.maxHealth);
  if (!Number.isFinite(hp) || !Number.isFinite(max)) return false;
  return hp > 0 && hp < max;
}

export function applyDamageOps(self, foe, ops, selfUnit, ruleset, opts = {}) {
  const foeDeaths = [];
  const selfDeaths = [];
  // 「自己的随从受到伤害且没被破坏时」这类时点的原料：扣血后**仍然存活**的单位。
  // 屏障完全抵消的那一次不算「受到伤害」，所以判据是血量真的变少了，而不是收到 op。
  // core 不认识「监听器」，这里只收集，广播交给调用方。
  const damaged = [];
  const strike = (u, amt) => {
    const before = Number(u?.health) || 0;
    const dead = damageUnit(u, amt);
    if (!dead && u && (Number(u.health) || 0) < before) damaged.push(u);
    return dead;
  };
  if (!ops || ops.length === 0) return { foeDeaths, selfDeaths, damaged };
  // 「发动N次「…」」（【攻击时】「发动3次「对交战对手造成3点伤害」」）：
  // 同一条 op 重复 N 次。展开成 N 份副本，而不是让下面每个分支自己循环 N 遍——
  // 每条 op 都可能带消耗型门槛与串线（prevDestroyed），共用同一遍循环才与
  // 「卡面上写了 N 次」的结算一致：【唤灵】只该扣一次账，而第二遍的破坏
  // 要依赖第一遍真的破坏到了。副本是浅拷贝，amount/delta 的物化逐 op 写在
  // 副本上，不会写回调用方的原数组（同一批 ops 可能被两侧引擎复用）。
  const flat = [];
  for (const op of ops) {
    const n = Number(op?.repeat);
    if (Number.isFinite(n) && n > 1 && n <= 10) {
      for (let i = 0; i < n; i++) flat.push({ ...op });
    } else {
      flat.push(op);
    }
  }
  // 卡面明文规定了先后时（`seq`，见 effects.js 的同名注释）：展开期的固有顺序是
  // 「伤害→破坏→增益」，而 10371110「破坏的肯定者」要求「先按其他卡牌的张数 +X/+X，
  // 再破坏其他所有卡牌」。反过来的话 X 会数到 0，一组身材凭空消失。
  // 只在这个批次真的带 seq 时才重排：没有 seq 的批次顺序与以前逐字相同。
  const ordered = flat.some((op) => Number.isFinite(Number(op?.seq)))
    ? flat
        .map((op, i) => ({ op, i }))
        .sort((a, b) => (Number(a.op?.seq) || 0) - (Number(b.op?.seq) || 0) || a.i - b.i)
        .map((x) => x.op)
    : flat;
  // 消耗型门槛（唤灵 / 土之秘术）的记账本。一次调用就是一个结算批次；
  // 调用方传 ctx 进来时复用，让「同一张卡的多段效果」共用同一本账。
  const ctx = opts.ctx ?? { spent: new Set() };
  // 「跨方手牌费用合计」类门槛（10502120）要读**双方**手牌正文，而 side 对象只带
  // handCount，且 core 不知道谁是 me/opponent：由 adapter 以 opts.handCards = { own, foe }
  // 挂进来，与 piles 走同一条 opts 通道。缺失时 gate 一律不成立（漏算优于误算）。
  if (opts.handCards && !ctx.handCards) ctx.handCards = opts.handCards;
  if (opts.card && !ctx.card) ctx.card = opts.card;
  // 本批次里「上一条破坏 op 真的破坏了几个」。初值 0：批首的串线 op 一律不发动。
  let prevDestroyed = 0;
  // 本批次里「到目前为止因舍弃丢掉的张数」（ref:'lastDiscard' 的来源）。
  // 11044110 天噬三恶·莱特欧芙：「舍弃自己的手牌中的所有证据·护符，发动X次8点伤害，
  // X为因本能力舍弃的张数」——X 是同一段能力前半句的执行结果，与 prevDestroyed 同构，
  // 只有这里看得见 applyDiscardOp 的返回值，所以同样按局部变量累加再递进 extras。
  let discardedSoFar = 0;
  // 「若选择了自己的护符，则…」的批首预判（见 selfAmuletFirstHit 的注释）：
  // 破坏段在本数组里排在伤害段之后，返回值传不过来，只能在开批时按同一个 helper 判一次。
  // 只认 op 形态完全确定的那一种（destroy + selfAmuletFirst）；带 gate 或多条时
  // 任一可能分叉的情形一律按 false 处理，方向是漏算。
  const willBreakSelfAmulet = flat.some(
    (op) =>
      op.op === 'destroy' &&
      op.to === 'boardCardChosen' &&
      !op.gate &&
      !op.requiresPrevDestroy &&
      selfAmuletFirstHit(op, self, selfUnit),
  );

  for (const op of ordered) {
    // 门槛（【奥义_N】【协作_N】【连击_N】【觉醒】…）与条件句（「若本随从为进化后，
    // 则…」）同构：条件不成立时整条 op 不发生。必须排在所有求值与副作用之前。
    // selfUnit / foe 是条件句的判据来源（「本随从」「自己的战场上」），
    // 缺失时 gatePasses 一律按不成立处理——漏算优于误算。
    // 消耗型门槛在本批里已经付过时算成立（gateSatisfied）：否则前半段扣完，
    // 后半截就会因为「场上已经不够了」被整段吃掉。
    if (!gateSatisfied(op.gate, self, selfUnit, foe, ruleset, ctx)) continue;
    // 【唤灵_N】【土之秘术_N】是**消耗型**门槛：判定通过只是第一步，还得真扣资源。
    // 扣款必须恰好一次——同一个门槛管辖着同一段里的多条 op 时（「发动【亡者召还_2】
    // 和【亡者召还_1】」共用一个【唤灵_6】），逐 op 扣会把 6 点墓地扣成 12 点。
    // 所以按「门槛内容」在本批结算内记账，ctx 在函数入口建一次。
    if (op.gate?.consume && !payConsumeGate(op.gate, self, ruleset, ctx)) continue;

    // 【攻击时】的条件前缀：条件是否成立在结算期就知道，不成立就整条跳过。
    // 这两条必须在求值之前——否则「若攻击随从」的伤害会先落一次再被判断。
    const liveTarget = opts.attackTarget && opts.attackTarget.health > 0 ? opts.attackTarget : null;
    if (op.requiresUnitTarget === true && !liveTarget) continue;
    if (op.requiresLeaderTarget === true && (liveTarget || !opts.attackLeader)) continue;
    // 「若攻击受伤的随从，则…」：在「是随从」之上再叠一道「它已经受伤」。
    // 独立判一次而不折进 requiresUnitTarget——两者漏一个都是误算：
    // 只判受伤不判随从，打脸时会把 attackTarget=null 当成「没受伤」以外的情形。
    // requiresDamagedTarget 的 op 必然同时带 requiresUnitTarget（提取器成对写），
    // 所以顺序无关，但这里仍显式写明依赖，改动其一不会静默失效。
    if (op.requiresDamagedTarget === true && !isInjuredUnit(liveTarget)) continue;

    // 监听时点的入场者过滤（tribe / keyword / name）。不在监听时点就拿不到入场者，
    // 这时整条不结算——条件句绝不能被套到监听者自己身上。
    if (op.when && !entrantMatches(op.when, opts.entrant, ruleset)) continue;

    // 「则破坏自己的战场上的随机1张拥有【谢幕曲】的卡牌和对手的战场上的随机1个随从」
    // ——后半句的发动条件是**前半句真的破坏到了**（裁决口径：自己那半无条件试、
    // 没有就当没发生；对手那半要靠自己那半成了才发动）。所以破坏 op 之间要串一条线。
    // 串线只能在结算期做：池子空不空、免疫破坏会不会挡，都只有到这一刻才知道。
    if (op.requiresPrevDestroy === true && prevDestroyed === 0) continue;
    // 「若选择了自己的护符，则…」：预判为假就整条不结算——宁可少打这段伤害，
    // 也不能在没拆自己护符的局面下白打对手全体 3 点。
    if (op.requiresPrevSelfAmulet === true && !willBreakSelfAmulet) continue;

    // 动态数值在这里物化。提取期只记录来源（amountSpec / delta*Spec），
    // 因为求值需要「谁在结算」这个上下文；物化之后下面一律读 op.amount，
    // 不必再区分静态数值与动态数值。
    // 「X 为因本能力破坏的张数」（ref:'prevDestroyed'）要读**本批前半句**的执行结果：
    // prevDestroyed 是本函数的局部变量（上面那条串线用的同一个数），调用方拿不到，
    // 所以物化时把它并进 extras。opts.extras 原样保留（deckVanished 那类调用方结果）。
    // 没有动态字段时不分派对象，热路径零开销。
    const dynExtras =
      op.amountSpec || op.deltaAttackSpec || op.deltaHealthSpec || op.countSpec
        ? { ...(opts.extras ?? {}), prevDestroyed, discarded: discardedSoFar }
        : null;
    if (op.amountSpec) op.amount = evalAmount(op.amountSpec, self, selfUnit, foe, opts.card, dynExtras);
    if (op.deltaAttackSpec) op.deltaAttack = evalAmount(op.deltaAttackSpec, self, selfUnit, foe, opts.card, dynExtras);
    if (op.deltaHealthSpec) op.deltaHealth = evalAmount(op.deltaHealthSpec, self, selfUnit, foe, opts.card, dynExtras);
    if (op.countSpec) op.count = evalAmount(op.countSpec, self, selfUnit, foe, opts.card, dynExtras);

    // 破坏不是伤害：无视血量、无视屏障，直接把单位移出场面。
    // 但**清场收尸仍然复用本文件末尾那一段**——两处各写一遍清场，
    // 迟早会出现「浅模拟清干净了、真实对局漏掉」的分叉。
    // 「使其失去所有能力，对其造成N点伤害」（10433110 / 10474120）：沉默先于伤害落地，
    // 见 applySilenceOp 的注释。本分支排在各类型分支最前，与展开期的 push 顺序一致。
    if (op.op === 'silence') {
      applySilenceOp(self, foe, op, selfUnit);
      continue;
    }

    // 「使对手的主战者获得『受到的伤害+1』」（10474120）：给主战者贴一个单调累加的
    // 数字标记，真正的加伤发生在每次扣血的 hurtLeader 里——**不要**在这里预先把
    // 未来的伤害算出来。标记本身不改任何血量，所以本 op 与伤害 op 的先后
    // 只影响「同一批里后面的伤害算不算这次加伤」，由数据里的 seq 决定。
    if (op.op === 'leaderDamageUp') {
      applyLeaderDamageUpOp(self, foe, op);
      continue;
    }

    if (op.op === 'destroy') {
      prevDestroyed = applyDestroyOp(self, foe, op, selfUnit, opts, ruleset);
      continue;
    }

    // 返回手牌：**离场但没死**——不进墓地、不触发【谢幕曲】、不算被破坏。
    // 与 destroy 并列而不是复用它，差别正是上面那三件副作用。
    // 「把卡还给谁」由调用方给的 opts.bounced 收集器决定：core 不认识卡库，
    // 造不出标准的手牌条目；没有收集器时就只离场（浅模拟走这条）。
    if (op.op === 'bounce') {
      applyBounceOp(self, foe, op, selfUnit, opts);
      continue;
    }

    // 「将对手的手牌中的随机1张卡牌的复制卡牌加入自己的手牌」：core 既读不到对手手牌
    // 内容，也不认识卡库（造不出新手牌条目），所以这里只把意图交给 opts.copied 收集器，
    // 由 adapter 落地——与 bounce 同一个通道。没有收集器时是一条空操作（浅模拟走这条），
    // 方向是漏算：模拟不会凭空多出一张手牌。
    if (op.op === 'copyCard') {
      if (Array.isArray(opts.copied)) {
        opts.copied.push({ from: op.from, to: op.to, count: op.count ?? 1 });
      }
      continue;
    }

    // 计数器加值：「使自己的所有手牌发动N次魔力增幅」→ spellboost +N。
    // 这类 op 不带目标、也不是伤害，但会随【入场曲】【谢幕曲】【攻击时】【交战时】
    // 等任意时点下发。统一下沉到本函数结算：调用方各自兜一层时，每新增一个时点
    // 就会漏一次账（交战时最初就是这么丢的）。
    if (op.op === 'counter') {
      // to:'hand' = 「使自己的所有手牌发动N次魔力增幅」：给手牌里每张带该计数器的卡
      // 各自 +N，而不是给玩家一个全局数（【魔力增幅】是每张卡各自的账）。
      if (op.to === 'hand') bumpHandCounters(self, op.name, op.amount ?? 0);
      else if (op.to === 'handOne') {
        // 「选择自己的手牌中的1张拥有【魔力增幅时】的卡牌，使其发动N次魔力增幅」（钥灵）：
        // 只能加给**一张**带该计数器的卡，不是全部。手牌有多张时按当前计数升序取最小
        // 那张——保守方向（不把 N 次叠在已经涨了很多次的卡上，凭空抬高斩杀线）。
        const pool = (self?.hand ?? []).filter((h) => {
          if (!h) return false;
          const names = cardCounterNames(h);
          return names && names.has(op.name);
        });
        if (pool.length > 0) {
          pool.sort((a, b) => ((a.counters?.[op.name] ?? 0) - (b.counters?.[op.name] ?? 0)));
          const t = pool[0];
          t.counters ??= {};
          t.counters[op.name] = (t.counters[op.name] ?? 0) + (op.amount ?? 0);
        }
      }
      else addCounter(self, op.name, op.amount ?? 0);
      continue;
    }

    // 「使自己的战场上的土之印+N」：加到已有的土之印护符上（加 stack，不额外占场地）；
    // 场上没有载体时**生成一张土之印护符**（用户裁定，模板见 ruleset.counters.earthRite.sigil）。
    // ruleset 必须传下去——生成护符要用它的 sigil 模板与场地格上限。
    if (op.op === 'earthSigil') {
      addEarthSigil(self, op.delta ?? 1, earthSigilKeyword(ruleset), ruleset);
      continue;
    }

    if (op.op === 'buff') {
      if (opts.skipAfterUndeadReturn === true && op.afterUndeadReturn === true) continue;
      applyBuffOp(self, foe, op, selfUnit, opts.entrant ?? null);
      continue;
    }

    // 「使对手的战场上的所有随从的攻击力变为4」：绝对值赋值，与 buff 的增减分开走。
    if (op.op === 'setAttack') {
      applySetAttackOp(self, foe, op, selfUnit);
      continue;
    }

    // 「使其生命值变为1」（莉莉）：同样是绝对值赋值，目标是玩家选的那一只。
    if (op.op === 'setHealth') {
      applySetHealthOp(self, foe, op, selfUnit);
      continue;
    }

    // 「选择自己的手牌中的1张随从，使其+N/+M」：改的是手牌**投影**的 attack/health，
    // 出牌时 makeUnit 照这份投影生成单位（见 mock-game.js），所以写回投影字段就是
    // 正确的传播路径。手牌多张合格时按攻击力降序取前 count 张——玩家的最优选择；
    // 只改 count 张，绝不把增益贴满整手。
    if (op.op === 'handBuff') {
      const pool = (self?.hand ?? []).filter((h) => {
        if (!h) return false;
        if (op.type && h.type !== op.type) return false;
        if (typeof op.tribe === 'string' && op.tribe) {
          if (!(Array.isArray(h.tribe) && h.tribe.includes(op.tribe))) return false;
        }
        return true;
      });
      if (pool.length > 0) {
        pool.sort((a, b) => (Number(b.attack) || 0) - (Number(a.attack) || 0));
        const n = Math.max(1, Math.trunc(Number(op.count) || 1));
        for (const h of pool.slice(0, n)) {
          h.attack = (Number(h.attack) || 0) + (Number(op.deltaAttack) || 0);
          h.health = (Number(h.health) || 0) + (Number(op.deltaHealth) || 0);
        }
      }
      continue;
    }

    // 「本随从失去【守护】」（约束的《正义》·伊兰翠）：去掉关键词中文字面 + 它带来的
    // 全部场面标记。标记由 ruleset.grantsOf(keyword) 翻出；只支持 selfUnit（卡面就写
    // 「本随从」），其他目标词暂不实现——静默漏算，好过把关键词错贴/错摘到别人身上。
    if (op.op === 'removeKeyword') {
      const u = op.to === 'selfUnit' ? selfUnit : null;
      if (u && op.keyword) {
        if (Array.isArray(u.keywords)) u.keywords = u.keywords.filter((k) => k !== op.keyword);
        const marks = new Set(ruleset?.grantsOf?.(op.keyword) ?? []);
        if (Array.isArray(u.grants) && marks.size > 0) {
          u.grants = u.grants.filter((g) => !marks.has(g));
        }
      }
      continue;
    }

    // 「使其获得『【谢幕曲】召唤1个与本随从同名的随从』」（纹章：理想国之神·列加尔）。
    // 挂的是**授予时**的快照（名字/身材/关键词），不是卡库指针：这台引擎的浅模拟
    // 没有卡库，按 cardId 反查会在 legality 里断掉。快照也让「同名随从」的字面意思
    // 成立——召回来的就是当时那一只，而不是被 buff 过的后来者。
    // 召出来的同名随从并不继承这条授予（授予挂在原单位实例上），所以不会自我复制。
    if (op.op === 'grantDeathSummon') {
      let u = null;
      if (op.to === 'entrant') u = opts.entrant ?? null;
      else if (op.to === 'selfUnit') u = selfUnit;
      else if (op.to === 'selfFollowerChosen') {
        const pinned = chosenUnit(self, foe, op);
        u =
          pinned ??
          [...self.board].sort(
            (x, y) => (Number(y.attack) || 0) - (Number(x.attack) || 0) || (Number(y.health) || 0) - (Number(x.health) || 0),
          )[0] ??
          null;
      }
      if (u && Number(u.health) > 0 && u.name) {
        u.deathSummonSelf = {
          cardId: u.cardId == null ? undefined : String(u.cardId),
          name: String(u.name),
          attack: Number(u.attack) || 0,
          health: Number(u.health) || 0,
          keywords: Array.isArray(u.keywords) ? [...u.keywords] : [],
        };
      }
      continue;
    }

    if (op.op === 'grant') {
      applyGrantOp(self, foe, op, selfUnit, ruleset, opts.entrant ?? null, opts.attackTarget ?? null);
      continue;
    }

    // 「自己的回合结束时，使本随从消失」：只挂到期标记，不当场结算。
    if (op.op === 'expire') {
      applyExpireOp(self, foe, op, selfUnit, opts.entrant ?? null, opts.attackTarget ?? null);
      continue;
    }

    // 「回合结束时，对自己的主战者造成N点，对本随从造成M点」：同样只挂债，
    // 兑现方是持有者自己的回合结束（resolveTurnEnd 的 a0 段）。
    if (op.op === 'grantTurnEnd') {
      applyGrantTurnEndOp(self, foe, op, selfUnit);
      continue;
    }

    if (op.op === 'heal') {
      applyHealOp(self, op, selfUnit, ruleset);
      continue;
    }

    if (op.op === 'transform') {
      applyTransformOp(self, foe, op, ruleset, selfUnit);
      continue;
    }

    // 「变身为（某一方）牌组中的随机1张…的复制」：来源在结算期才定，所以单独一条。
    if (op.op === 'transformRandom') {
      applyTransformRandomOp(self, foe, op, ruleset, selfUnit, opts);
      continue;
    }

    if (op.op === 'restore') {
      applyRestoreOp(self, op, ruleset);
      continue;
    }

    // 「本随从进化」：只作用于打出/召唤出来的那一张，不涉及任何目标选择。
    if (op.op === 'selfEvolve') {
      // 「使其进化」：监听器形态下 selfUnit 是纹章/护符，被进化的对象是入场者。
      // 拿不到入场者时退化成「监听者自己进化」会是算错的副作用，所以宁可不动。
      // to:'selfFollowerChosen' = 「选择自己的战场上的1个随从，使其进化」：
      // 选择权在玩家，缺省时在**已按限定词筛过的**候选池里挑攻击力最高的。
      // 池子空了就整条不结算——绝不退回本随从（那是误算，不是少算）。
      let evoTarget = op.to === 'entrant' ? opts.entrant ?? null : selfUnit;
      if (op.to === 'selfFollowerChosen') {
        const pool = selfEvolveChosenPool(self, selfUnit, op);
        const pinned = chosenUnit(self, foe, op);
        evoTarget = pinned && pool.includes(pinned) ? pinned : pool[0] ?? null;
      }
      applySelfEvolveOp(self, op, evoTarget, ruleset);
      continue;
    }

    // 「使自己的战场上的进化前的随从进化」/「改为超进化」：对象是场面上的一批，
    // 展开期只知道范围，所以挑人在结算期做（连同「本随从也进化」的口径）。
    if (op.op === 'evolveBoard') {
      applyEvolveBoardOp(self, op, selfUnit, ruleset);
      continue;
    }

    // 舍弃手牌。手牌对 AI 是**部分可见**的（自己的看得到内容，对手的只看得到张数），
    // 所以这里不按「最有价值」挑，而是从末尾丢——末尾是最新抽到的，
    // 减少「因为弃牌而意外丢掉核心卡」这种只有全知者才会做出的判断。
    // 真正的选牌权在决策层，这里只负责把张数扣对。
    if (op.op === 'discard') {
      discardedSoFar += applyDiscardOp(self, op);
      continue;
    }

    // 「获得本纹章」/「获得『XX』纹章」：写进纹章区（玩家级持久区，不占场地格）。
    // op 上内联整个纹章定义，而不是在这里查库——本文件是纯结算，不该碰文件 IO。
    // 严格说纹章不是「伤害」，但纹章授予挂在【入场曲】【进化时】【谢幕曲】等任意时点上，
    // 与 counter / grant / heal 同类：下沉到这里，调用方就不必各自补一次时点。
    if (op.op === 'emblemGain') {
      if (op.emblem) {
        // to 缺省 = 自己。官方有「使对手获得『纹章：X』」（4 张）与
        // 「使自己和对手获得『纹章：X』」（堕落），目标必须按 op.to 分派，
        // 否则会把对手的纹章白送给自己。
        const targets = op.to === 'both' ? [self, foe] : op.to === 'foe' ? [foe] : [self];
        for (const t of targets) {
          const r = gainEmblem(t, op.emblem, ruleset);
          // 把「没获得」也报出去：纹章区已满 / 同名已存在都是需要可观测的事实。
          if (Array.isArray(opts.emblemLog)) opts.emblemLog.push({ who: opts.who ?? null, ...r });
        }
      }
      continue;
    }

    // 「破坏自己的『纹章：X』」：主动把纹章移出纹章区（不是倒计数到期）。
    if (op.op === 'emblemRemove') {
      applyEmblemRemoveOp(self, op, opts);
      continue;
    }

    // 「回合结束前，使其获得『1回合可以攻击2次』」（纹章：贝尔迪俪亚&卡诗黛儿）。
    // 它不是关键词（ruleset 翻不出来），所以改 attacksPerTurn 而不是走 grant。
    if (op.op === 'attackTimes') {
      applyAttackTimesOp(self, foe, op, selfUnit, opts.entrant ?? null);
      continue;
    }

    // 「回合结束前，使自己的所有手牌的费用±N」（纹章：转动的《命运之轮》·斯洛士）。
    // 手牌在本文件里只看得到「自己这一方的手牌对象」，改的是投影的费用本身；
    // 原始值另记一笔（hc.tempCostBase），由 revertTempBuffs 在持有者自己的回合结束时还原。
    if (op.op === 'handCost') {
      applyHandCostOp(self, op);
      continue;
    }

    // 「使自己的墓场+2」（纹章：末日变换·格莫瑞）。墓场在本引擎里是一个**数字**
    // （side.cemetery），被破坏的卡只把计数加上去，没有可搬的卡牌实体。所以这条
    // 只改计数；下限钉在 0，免得负 delta 把墓场做成负数。
    // 不进 selfDeaths/foeDeaths——墓场变多不是"有卡离场"，不能触发任何离场反应。
    if (op.op === 'cemetery') {
      const delta = Number(op.delta) || 0;
      if (delta === 0) continue;
      const side = op.to === 'enemy' ? foe : self;
      if (!side) continue;
      side.cemetery = Math.max(0, Number(side.cemetery ?? 0) + delta);
      continue;
    }

    // 「使对手的主战者的生命值的最大值-2」（纹章：漫步的《愚者》·琳库露）。
    // 与伤害不同：改的是上限本身，当前血量跟着被压到新上限之下，
    // 且从此回血也回不到旧上限——所以这里不能复用 switch(op.to) 里的扣血分支。
    //
    // 三种写法共用同一段（卡面只会写一种，优先级 ratio > set > delta）：
    //   delta —— 「最大值-2」这种带符号增量（旧口径，行为不变）；
    //   ratio —— 「变为一半」（11074110 人灭三恶·兰佩吉）：上限×比例，**向下取整**
    //            （卡面写的是"变为一半"，15 血的上限减半记 7 而非 8：不多扣）；
    //   set   —— 「变为1」（90004310 阿斯塔罗特的宣判）：直接改成绝对值。
    if (op.op === 'leaderMaxHealth') {
      const ratio = Number(op.ratio);
      const absolute = Number(op.set);
      const hasRatio = op.ratio != null && Number.isFinite(ratio) && ratio > 0 && ratio < 1;
      const hasSet = op.set != null && Number.isFinite(absolute) && absolute > 0;
      // 目标词与 effects.js 的 LEADER_MAX_TARGETS 对齐：selfLeader / enemyLeader / allLeader。
      // `bothLeader` 是历史误写，留着兼容（老数据里可能存过），但新卡不要用。
      const both = op.to === 'allLeader' || op.to === 'bothLeader';
      const sides = both ? [self, foe] : [op.to === 'selfLeader' ? self : foe];
      for (const side of sides) {
        if (!side) continue;
        const base = Number(side.maxHealth ?? ruleset?.leaderHealth ?? 20);
        let next;
        if (hasRatio) next = Math.max(1, Math.floor(base * ratio));
        else if (hasSet) next = Math.max(1, Math.trunc(absolute));
        else {
          const amount = Number(op.delta) || 0;
          if (amount === 0) continue;
          // SVWB 官方规则（漫步的《愚者》·琳库露）：生命值最大值被 delta 削减至 0 时，
          // 同步压低 health 至 0 并立刻触发败北判负，绝不可错误锁血在 1。
          next = Math.max(0, base + amount);
        }
        side.maxHealth = next;
        side.health = Math.min(Number(side.health) || 0, next);
      }
      continue;
    }

    // 「本纹章的倒计数-1」（纹章：空绝的显现·奥克托丽丝）。
    // 改的是**纹章自己的倒计数**：不是伤害，也不进 selfDeaths——纹章归零是"时间到"，
    // 不是被破坏，所以不记墓地、不触发谢幕以外的任何死亡反应（它的谢幕曲在
    // tickEmblems 那条路径上早已结算）。减到 0 就在这里立刻离场：
    // 拖到回合末的 tickEmblems 会让它多留一整个回合，是白拿的收益。
    if (op.op === 'emblemCountdown') {
      const delta = Number(op.delta) || 0;
      if (delta === 0) continue;
      const zone = Array.isArray(self?.emblems) ? self.emblems : null;
      if (!zone) continue;
      // 具名纹章优先：卡面「使自己的『纹章：X』的倒计数-1」的承载者是纹章区里
      // 名字完全相等的那个纹章，此时 selfUnit 是**随从**（超进化时/启动时点），
      // 拿它当纹章会一格都改不到。名字用完全相等，纹章名是长的专名，
      // 前缀匹配会在『纹章：霸道之金龙』/『纹章：霸道之金龙姬』这类上误伤。
      const named = typeof op.name === 'string' && op.name ? op.name : '';
      const targets = named
        ? zone.filter((e) => e?.name === named)
        : op.scope === 'all'
          ? [...zone]
          : zone.includes(selfUnit)
            ? [selfUnit]
            : [];
      for (const e of targets) {
        // 永久纹章（countdown 为 null）不吃倒计数增减。这里必须先判 null：
        // Number(null) === 0 会被当成"倒计数已经为 0"，一减就直接误删了。
        if (e?.countdown == null) continue;
        const cur = Number(e.countdown);
        if (!Number.isFinite(cur)) continue;
        e.countdown = cur + delta;
        if (e.countdown <= 0) {
          const i = zone.indexOf(e);
          if (i >= 0) zone.splice(i, 1);
          e.expired = true;
        }
      }
      continue;
    }

    // 「本护符的倒计数-1」（启动类吟唱护符）。与上面的纹章那条**刻意分开**：
    // 纹章归零只是「时间到」，不进 selfDeaths；护符归零是**被破坏**，要触发
    // 【谢幕曲】、要给对手记破坏数，所以必须把这张护符交回调用方的收尸路径。
    // 倍数走 countSpec（「倒计数-X，X为自己的纹章数」），物化结果在 op.count 上；
    // 卡面写的是固定值时没有 count，按 1 次算。
    if (op.op === 'amuletCountdown') {
      const delta = Number(op.delta) || 0;
      if (delta === 0) continue;
      const zone = Array.isArray(self?.amulets) ? self.amulets : null;
      // 具名目标（「使自己的战场上的随机1张『月影指环』的倒计数+1」10764110）：
      // 承载者是护符区里名字对得上的那几张，而不是当前结算单位。名字完全相等匹配；
      // 无倒计数的永久护符不吃这条。随机 N 张按倒计数升序取前 N——倒计数最小
      // （最快爆）的那张先延后，是保守方向（不把收益放大到别的护符上）。
      if (op.name) {
        if (!zone) continue;
        const want = String(op.name).trim();
        const pool = zone.filter((a) => a && !a.expired && String(a.name ?? '') === want && a.countdown != null);
        if (pool.length === 0) continue;
        const n = Math.max(1, Math.trunc(Number(op.count) || 1));
        pool.sort((x, y) => (Number(x.countdown) || 0) - (Number(y.countdown) || 0));
        for (const t of pool.slice(0, n)) {
          t.countdown = (Number(t.countdown) || 0) + delta;
          if (t.countdown <= 0) {
            const i = zone.indexOf(t);
            if (i >= 0) zone.splice(i, 1);
            selfDeaths.push(t);
          }
        }
        continue;
      }
      const mult = Number.isFinite(Number(op.count)) ? Number(op.count) : 1;
      const amount = delta * mult;
      if (amount === 0) continue;
      // 只认本护符自己。拿不到承载者（或在随从上结算）就整条不发生：
      // 随便挑一张护符减倒计数，会让另一张吟唱护符提前爆掉。
      if (!zone || !zone.includes(selfUnit)) continue;
      // 无倒计数的永久护符不吃这条（Number(undefined) 是 NaN，先挡掉更直白）。
      if (selfUnit.countdown == null) continue;
      const cur = Number(selfUnit.countdown);
      if (!Number.isFinite(cur)) continue;
      selfUnit.countdown = cur + amount;
      if (selfUnit.countdown <= 0) {
        const i = zone.indexOf(selfUnit);
        if (i >= 0) zone.splice(i, 1);
        selfDeaths.push(selfUnit);
      }
      continue;
    }

    switch (op.to) {
      case 'enemyLeader':
        hurtLeader(foe, op.amount);
        break;
      case 'selfLeader':
        hurtLeader(self, op.amount);
        break;
      case 'bothLeader':
        hurtLeader(self, op.amount);
        hurtLeader(foe, op.amount);
        break;
      // 「对生命值最小的所有主战者造成N点伤害」：两边的当前生命值里取最小的那些。
      // 并列最小就两边都吃——卡面写的是「所有主战者」，条件只是筛选。
      // 注意先算 `lo` 再扣血：两边的加伤各自独立，先扣的一边会把 lo 改掉。
      case 'lowestLeader': {
        const lo = Math.min(Number(self.health) || 0, Number(foe.health) || 0);
        if ((Number(self.health) || 0) <= lo) hurtLeader(self, op.amount);
        if ((Number(foe.health) || 0) <= lo) hurtLeader(foe, op.amount);
        break;
      }
      case 'enemyAll':
        if (op.distribute) {
          distributeDamage(foe.board, op.amount, foe, (u) => damaged.push(u));
          break;
        }
        hurtLeader(foe, op.amount);
        for (const u of foe.board) strike(u, op.amount);
        break;
      case 'enemyFollowerAll':
        if (op.distribute) {
          distributeDamage(foe.board, op.amount, null, (u) => damaged.push(u));
          break;
        }
        for (const u of foe.board) strike(u, op.amount);
        break;
      case 'allFollower':
        for (const u of [...poolForCls(self.board, op), ...poolForCls(foe.board, op)]) strike(u, op.amount);
        break;
      case 'otherFollowerAll':
        for (const u of [...self.board, ...foe.board]) {
          // 按对象引用排除自己，不用 uid 判等：浅模拟与引擎的 uid 命名规则不同，
          // 一旦两边撞名就会漏打对手的随从——而且不会报错。
          if (selfUnit && u === selfUnit) continue;
          strike(u, op.amount);
        }
        break;
      case 'enemyAnyChosen': {
        if (op.chosenZone === 'foeLeader') {
          hurtLeader(foe, op.amount);
          break;
        }
        const pinnedAny = chosenUnit(self, foe, op);
        if (pinnedAny) {
          strike(pinnedAny, op.amount);
          break;
        }
        const aliveFoe = foe.board.filter((u) => u.health > 0);
        if (aliveFoe.length > 0) {
          for (const t of pickTargets(aliveFoe, op.count)) strike(t, op.amount);
        } else {
          hurtLeader(foe, op.amount);
        }
        break;
      }
      case 'enemyFollowerChosen':
      case 'boardCardChosen': {
        // 玩家指定了目标就用玩家的选择。索引直接取自该区原数组，
        // 不走 pickTargets 的过滤副本——枚举动作时用的也是原数组索引，两边必须对齐，
        // 否则选中第 2 个却打中第 3 个，而且不会报错。
        const pinned = chosenUnit(self, foe, op);
        if (pinned) {
          strike(pinned, op.amount);
          // 「选择对手的战场上的2个随从，对这些随从…造成6点伤害」（90004130 边狱的邪祟）：
          // 目标**数量**是卡面写死的硬规则，但动作协议只给得出一个索引（chosenTarget）。
          // 只打这一只就是硬性少算一只，所以剩下 count-1 只按同一套确定性挑法补齐。
          // 补的是「谁挨打」，不是「玩家本来想选谁」——方向仍是保守的：挑法取
          // pickTargets 的低血优先，不会凭空多造伤害，也不会漏掉卡面承诺的次数。
          const want = Number.isFinite(op.count) && op.count > 0 ? op.count : 1;
          const rest = want - 1;
          if (rest > 0) {
            const pool = foe.board.filter((u) => u.health > 0 && u !== pinned);
            for (const t of pickTargets(pool, rest)) strike(t, op.amount);
          }
          break;
        }
        // 未指定（或指定的已经不在了）：退回自动降级
        for (const t of pickTargets(foe.board.filter((u) => u.health > 0), op.count)) {
          strike(t, op.amount);
        }
        break;
      }
      case 'attackTarget': {
        // 交战对手：目标由调用方给出（这次攻击打在谁身上），不是猜的。
        if (liveTarget) {
          strike(liveTarget, op.amount);
          break;
        }
        if (!opts.attackTarget && opts.attackLeader) {
          hurtLeader(foe, op.amount); // 攻击主战者时，「交战对手」就是对方主战者
          break;
        }
        // 目标已在别的 op 里被打死：退回随机，保持「不报错、不空转」。
        for (const t of pickTargets(foe.board.filter((u) => u.health > 0), op.count)) {
          strike(t, op.amount);
        }
        break;
      }
      case 'enemyFollowerRandom':
        for (const t of pickTargets(foe.board.filter((u) => u.health > 0), op.count)) {
          strike(t, op.amount);
        }
        break;
      case 'enemyTargetRandom': {
        // 「随机对 1 个随从或主战者造成 X 点伤害」：候选池是敌方随从 **加上** 主战者。
        // 真实规则里随从与主战者各算一个候选，本引擎按同一降级取向（血量升序）取，
        // 随从普遍比主战者血少，所以有随从时优先打随从、取不满才落到主战者——
        // 方向是**低估**脸伤，不会让评分算出虚高的斩杀线。
        const alive = foe.board.filter((u) => u.health > 0);
        const want = Math.max(0, Math.trunc(Number(op.count) || 0));
        const picked = pickTargets(alive, want);
        for (const t of picked) strike(t, op.amount);
        const rest = want - picked.length;
        // 落到主战者的每一份都是**独立的伤害实例**（「随机对2个目标各3点」，两份都落脸
        // 就是两次受到伤害），所以逐份走 hurtLeader，让加伤各算一次；
        // 一次性乘以 rest 会把 N 只加一次，少算。
        for (let i = 0; i < rest; i += 1) hurtLeader(foe, op.amount);
        break;
      }
      default:
        break; // 词表外的 target 由 effects.js 过滤，这里兜底不结算
    }
  }

  // 全部 op 打完再清场：同一次效果里多个 op 可能打同一个单位，
  // 中途清场会让后面的 op 找不到目标。
  for (const u of foe.board) if (u.health <= 0) foeDeaths.push(u);
  for (const u of self.board) if (u.health <= 0) selfDeaths.push(u);
  foe.board = foe.board.filter((u) => u.health > 0);
  self.board = self.board.filter((u) => u.health > 0);

  // 护符与纹章不在 board 里，是独立数组，所以必须单独清一遍——否则被破坏的护符
  // 会留在场上，继续被算进「战场上的护符数」、继续触发监听。
  // 它们同样要进 selfDeaths/foeDeaths：护符的【谢幕曲】与护符名册都挂在收尸口上，
  // 少走这一步会让「破坏自己的护符」这类卡面白拆。
  // 判据只能是显式的 destroyed 标记，**不能看血量**：护符在卡库里 life 恒为 0
  // （58 张全部如此），拿 health<=0 当破坏会让场上所有护符在第一次结算后集体消失。
  // 排除 expired：纹章/护符的「到期」不是被破坏，已由各自的倒计时路径收过尸。
  const sweepZone = (owner, key, deaths) => {
    const zone = Array.isArray(owner?.[key]) ? owner[key] : null;
    if (!zone) return;
    const gone = zone.filter((a) => a && a.destroyed === true);
    if (gone.length === 0) return;
    for (const a of gone) deaths.push(a);
    owner[key] = zone.filter((a) => !(a && a.destroyed === true));
  };
  sweepZone(foe, 'amulets', foeDeaths);
  sweepZone(self, 'amulets', selfDeaths);

  return { foeDeaths, selfDeaths, damaged };
}
