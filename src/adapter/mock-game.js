
// 有状态离线对局（mock 的第二步）。
//
// 与 mock.js 的分工：
//   mock.js    固定的单局面，doAction 不改任何状态 —— 用来测决策链路本身
//   本文件     多回合真对局，状态会被真实改写、能跑到分出胜负 —— 用来积累原始对战日志
//
// ─────────────── 诚实边界（改这个文件前务必先读） ───────────────
// 1. 本文件是「身材 + 伤害的模拟」，仍不是完整规则引擎。单位的 grants 一律经
//    ruleset.grantsOf() 从关键词翻译，而 grantsOf 只认 keywords.legality，
//    对 decisionOnly 关键词一律返回 []。
//
//    【已经会结算】
//      · 数值（走 core/dynamic.js）：
//          - 入场曲的攻防修正（卡库 effects.onPlay.atk/hp，经 projectUnit 落成终值）
//          - 有效费用（effects.cost，例如【魔力增幅时】降费）
//          - 计数器累加：连击 / 魔力增幅 / 协作 / 进化次数 / 墓地
//            （计数器名与累加时机由 ruleset.counters 的 inc 声明，core 不硬编码）
//      · 伤害（走 core/effects.js 归一化 + core/damage.js 落血）：
//          - 9 类目标：双方主战者 / 敌方主战者 / 己方主战者 / 敌方随从全体 /
//            随机 / 选择 / 双方随从全体 / 排除自己 / 敌方全体
//          - 屏障（barrier）免伤一次；随从血量归零即退场并计 UNIT_DEATH
//          - 本文件、core/legality.js 的浅模拟、测试共用同一实现
//    【仍然完全不结算】：
//      · 伤害以外的效果——召唤、抽卡、赋予关键词、破坏、回复、弹回手牌
//      · 光环（effects.aura 已能提取，但 makeUnit 不查场上的光环源）
//      · 任务门槛达成后的额外效果（【土之秘术】【奥义】等的后半句是自由文本，解析不了）
//      · 伤害里的「选择 N 个」被降级为「打血最少的 N 个」——拿不到真实选择，
//        但这个降级只会让 AI 偏弱、不会偏强，不会凭空造出斩杀线
//    ⇒ 产出的日志在「资源节奏 / 交换 / 斩杀线」上可信，
//      但仍有大量卡的效果是空的，「单卡效果」层面依旧不可信，
//      不得据此评价任何具体单卡的强弱。
// 2. ruleset.extraPp（后攻方额外 PP 透支）core 尚未实现，本文件同样不实现，
//    后攻方前期的实际可用资源因此比真实对局少。
// 3. 双方的牌库顺序与手牌内容都放在闭包 ctx 里，绝不写进 GameState：
//    对手 hand 恒为 null，牌库只暴露张数，对手当前资源按「可观察花费」反推。
// 4. 本文件【不使用】applyActionLocally。那个函数是给候选写净效果摘要用的浅模拟
//    （不填 grants、uid 会撞、不处理疲劳、不校验合法性），拿来当真对局结算会出错。
//    规则解释必须与它保持一致，但代码是两套 —— 改其中一套时要对照另一套。
//    唯一的例外是伤害数值本身：两边都走 core/damage.js 与 core/effects.js，
//    血量怎么扣、屏障怎么挡只有一份实现。所以「谁吃多少伤害」不会两套打架，
//    真正可能走偏的是「哪些效果被触发」——本文件只认入场曲，进化/启动等仍无效果。

import { cloneState } from '../core/types.js';
import { playCost, usesEnhance, activeEnhanceCost, effectiveCost, projectUnit, resetTurnCounters, bumpCounters, addCounter, fusionMaterialOk, initEarthSigil, evolveByEffect, playModesOf, playAsCard, summonHandCopyPool, clsNameMatches, gateSatisfied, unitGrantsFor } from '../core/dynamic.js';
import { expandEffects, evolutionPhases, rememberEffects, effectsFor, effectsOf } from '../core/effects.js';
import { damageUnit, applyDamageOps, revertTempBuffs, entrantMatches, expireMarkedDeaths, hurtLeader } from '../core/damage.js';
import { applySummonOps } from '../core/summon.js';
import { applyToHandOps } from '../core/tohand.js';
import { applyDrawOps, handMaxOf } from '../core/draw.js';
import { applyDeckOps } from '../core/deck.js';
import { tickEmblems, gainEmblem, emblemStatics } from '../core/emblem.js';
import { resolveUnfiredOps } from '../core/unfired.js';
import { resolveRandomPickOps, drawBranchIndexes } from '../core/randompick.js';
import { pickTranscend, transcendSpec } from '../core/transcend.js';
import { loadEmblems, emblemDef } from '../knowledge/emblems.js';
import { attackPolicyOf, cannotAttackAtAll, hasLastWords, turnEndHurtOf, SUPER_EVOLVE_IMMUNE, SUPER_EVOLVE_ATTACK_DAMAGE } from '../core/states.js';

// 纹章区要结算纹章自身的倒计数与效果，而 core 层不许读 data/ —— 卡面文字到
// 完整定义的翻译留在 knowledge 层，这里在模块加载时把查询函数注册给 core/effects.js。
// 注册之后 expandEffects 就能把 extractor 写的 emblemName 补成完整定义；补不上时
// 那一条 emblemGain 会被 damage.js 跳过（漏算一个纹章，而不是把没定义的当成已结算）。
// 读不到 data/emblems.json 时知识层注册的是恒返回 undefined 的查询，同样安全。
loadEmblems();

// ---------------------------------------------------------------- 小工具

/** 可复现的线性同余随机数。对局要能重放，所以不用 Math.random。 */
function makeRng(seed = 1) {
  let s = (seed >>> 0) || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };}function shuffle(arr, rng) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;}const other = (side) => (side === 'me' ? 'opponent' : 'me');
/**
 * 把牌组实体交给 core 的「own/foe」口径。
 *
 * core（damage.js / tohand.js）里出现的「变身为某一方牌组中的随机1张…」只认识
 * 相对的 own/foe，因为两份 core 都同时服务双方、也同时服务浅模拟。谁是 me
 * 只有 adapter 知道，所以在这里翻译一次，别在 core 里塞 'me'/'opponent' 字面量。
 */
const deckPiles = (ctx, side) => ({
  own: ctx.piles?.[side],
  foe: ctx.piles?.[other(side)],});
/**
 * 双方手牌的 own/foe 投影，给「跨方手牌比较」类门槛用（10502120 的
 * handTopCostSumGtFoe）。与 deckPiles 同一个理由、同一条 opts 通道：
 * core 同时服务双方、也同时服务浅模拟，谁是 me 只有 adapter 知道。
 *
 * 与 snapshots/readState() 的区别要说清：readState() 里对手的 hand 永远是 null
 * （那是**决策层**的信息集），这里是**结算期**的规则判定——capability 本就知道
 * 双方手牌，「对手手牌原始费用合计」是规则事实，不是被隐藏的信息。
 */
const handCards = (ctx, side) => ({
  own: ctx.hands?.[side],
  foe: ctx.hands?.[other(side)],});
// grants 与 tempGrants 一视同仁：后者是带时限的授予（「对手的回合结束前，使其获得…」），// 到期由 revertTempBuffs 清空，判定时刻只看它还在不在。
const hasGrant = (u, g) =>  (Array.isArray(u?.grants) && u.grants.includes(g)) ||  (Array.isArray(u?.tempGrants) && u.tempGrants.includes(g));
/**
 * 突进类（rush 但无 canHitLeader）只能打单位；攻击限制状态再封住主战者这一维。
 * 两个判据都读同一份 state（core/states.js），与 legality.js 不抄两遍。
 */
const canHitLeader = (u) =>
  attackPolicyOf(u).leader && !(u.summonedThisTurn !== false && hasGrant(u, 'rush') && !hasGrant(u, 'canHitLeader'));

// ---------------------------------------------------------------- 卡牌翻译

/** 卡库条目 → 决策层看的 HandCard。type 取自 ruleset.cardTypes，不硬编码。 */
function toHandCard(card, ruleset) {
  return {
    cardId: String(card.id),
    name: card.name,
    cost: card.cost ?? 0,
    // 原始费用：牌库被「费用变为一半」（10244120）改写过之后，cost 已经是半价，
    // 卡面数字只剩 originalCost 记着。不带上它，抽上来的卡一进手牌就把
    // 「原始费用为N」的门槛读成半价，白丢一整条效果（见 core/dynamic.js:345）。
    originalCost: Number(card.originalCost ?? card.cost) || 0,
    type: ruleset.typeById.get(card.typeId) ?? 'spell',
    attack: card.atk ?? 0,
    health: card.life ?? 0,
    text: card.text ?? '',
    keywords: card.keywords ?? [],
    // 「1回合可以攻击N次」：卡库顶层 attackTimes。**必须在手牌化时带上**——
    // 上场单位由 makeUnit(toHandCard(entry)) 从 HandCard 造出来，而 makeUnit 与
    // core/legality.js 的 buildUnit 都读 card.attackTimes。漏了这一句，牌库里本来是 3 的
    // 贝尔铁佐(10924120)一进手牌就变成每回合只打 1 次，扣的是整整 2/3 的攻击输出，
    // 且不报任何错（smoke 测试直接拿卡库条目喂 makeUnit，绕过手牌化，所以测不出来）。
    attackTimes: Math.max(1, Number(card.attackTimes) || 1),
    // 【融合】的材料合格性要靠这两项判定：「精灵·卡牌」看职业，「财宝/创造物·卡牌」看种族。
    // 卡库里它们分别叫 cls 与 tribe，投影到手牌时不能丢——丢了就只剩「任意卡牌」能融。
    cls: card.cls ?? '',
    tribe: [].concat(card.tribe ?? []),
  };
}

/**
 * 关键词 → 场面标记。decisionOnly 关键词在这里自然落空（grantsOf 返回 []），
 * 这正是「未实现的效果不得假装实现了」这条纪律的落点。
 */
function grantsFor(card, ruleset, player = null) {
  // 走 core/dynamic.js 的共用实现：带 gate 的关键词（例如细剑的
  // 「【连击_3】获得【疾驰】」）不再被当成无条件关键词。
  return unitGrantsFor(card, ruleset, player);
}

const isFollower = (card, ruleset) => ruleset.typeById.get(card.typeId) === 'follower';

/** 卡组文件里的卡名 → 卡库条目。同名多印次时用费用挑选，选不中记为诊断。 */
function buildPile(deck, cards, ruleset, diag) {
  const out = [];
  for (const entry of deck?.cards ?? []) {
    const hits = cards.byName(entry.name) ?? [];
    const hit =      (entry.cost == null ? null : hits.find((c) => c.cost === entry.cost)) ?? hits[0] ?? null;
    if (!hit) {
      diag.push(`卡组「${deck?.name ?? '?'}」的「${entry.name}」在卡库中找不到，已跳过 ${entry.count} 张`);
      continue;
    }
    for (let i = 0; i < (entry.count ?? 1);
 i += 1) out.push(hit);
  }
  return out;}
// ---------------------------------------------------------------- 结算/** * 从一张 HandCard 造出场面单位实例。 * * 注意字段名：HandCard 用的是 attack / health / cardId，卡库条目用的是 atk / life / id。 * 这里收的是 HandCard —— 早期版本按卡库字段名取值，结果每个从者都变成 0/1， * 谁也打不死谁，对局必然僵持到牌库抽干。 */
function makeUnit(card, ruleset, uid, canActNow, player) {
  // 动态数值：入场曲类修正（破魔虫 +X/+0，X=打出前的连击）在这里一次性结算，
  // 与 core/legality.js 的浅模拟同源——同一个 projectUnit。两处若各写一套，
  // 候选评分依据的模拟就会和真实对局算得不一样，而且不会报错。
  const body = projectUnit(card, player);
  const atk = body.attack;
  const hp = body.health || 1;
  // 「1回合可以攻击N次」由提取器写进卡库顶层 attackTimes，缺省 1。
  const perTurn = Math.max(1, Number(card.attackTimes) || 1);
  // 卡面自带的**时点声明**（`effects.selfTiming`）。
  //
  // 为什么在这里一次性抄到单位上，而不让各条召唤路径传参：这些声明属于 token 卡本身
  // （『悬丝傀儡』「对手的回合结束时，破坏本卡牌。」『怨灵』「自己的回合结束时，使本随从
  // 消失。」），而它们的宿主有十几张（悬丝傀儡 5 张宿主、改良型 9 张、怨灵 12 张）。
  // 逐处补参数必然漏掉后来新增的宿主，而漏掉的后果不是「少算一点伤害」，是这张 token
  // **永久驻场**——场面交换、斩杀线、攻击次数全被歪曲，且不会有任何报错。
  // makeUnit 是每一张上场单位的唯一收口，所以判据放在这里最省也最不会漏。
  //
  // 用 effectsOf(card) 而不是读 card.effects：手牌卡/场面单位按设计**不携带** effects
  // 树（理由见 core/effects.js 顶部），只带 cardId，登记表按 id 查得到。
  // 被沉默的单位 effectsOf 返回 undefined，这里也就自然不挂标记——与「沉默后任何时点
  // 能力都不发动」一致。
  const timing = effectsOf(card)?.selfTiming ?? null;
  return {
    uid,
    cardId: String(card.cardId),
    name: card.name,
    // 职业（卡库的 cls）：「自己的其他梦魇·随从进入战场时」这类监听句要按职业过滤。
    // 缺了它，那些卡就只能整条不结算——漏算，但不会给错随从贴关键词。
    cls: card.cls,
    // 种族（卡库的 tribe）：死亡名册按「创造物·随从」这类限定过滤时要用。
    // 同样只读不改，数组克隆一次防止调用方误改污染卡库。
    tribe: Array.isArray(card.tribe) ? [...card.tribe] : [],
    // 原始费用：卡面写的那个数字，不随减费变化。「若战场上有原始费用为N的卡牌」
    // 这类门槛判的是它而不是当前费用。牌库被「费用变为一半」改写过之后
    // （core/deck.js 的 halfCostPile），手牌实体带着 originalCost，必须优先取它；
    // 只读 cost 会让减半后打出的卡把原始费用报成半价（门槛被顺带放宽 = 误算）。
    originalCost: Number(card.originalCost ?? card.cost) || 0,
    // 打出时的**实际费用**：减费/加费之后手牌实体上的那个数字。
    // 「若本卡牌的费用不为N」（真理的肯定者 / 真理的团结者）判的是它——
    // 用 originalCost 会把减费打出的卡误判成「费用为N」，白丢一整条效果。
    cost: Number(card.cost) || 0,
    attack: atk,
    health: hp,
    maxHealth: hp,
    // 卡面变量 X 的定值（见 core/dynamic.js 的 cardXValue）。入场时定格一次：
    // 打出以后卡就不在手牌里了，「X为这张卡的【魔力增幅】数」必须此时取。
    x: body.x ?? 0,
    canAttack: canActNow,
    summonedThisTurn: true,
    hasAttackedThisTurn: false,
    attacksPerTurn: perTurn,
    attacksLeft: perTurn,
    grants: grantsFor(card, ruleset),
    keywords: card.keywords ?? [],
    evolved: false,
    // 【启动】每卡每回合一次。beginTurn 统一清零。
    hasActivatedThisTurn: false,
    // 到期离场标记：由 resolveTurnEnd 兑现——'ownTurnEnd' 在持有者自己的回合结束（(e) 段），
    // 'opponentTurnEnd' 在对手的回合结束（(a1b) 段）。mode 缺省 vanish（消失），
    // 只有卡面明写「破坏」时才是 destroy。两个值刻意都写成显式字段，
    // 不写 `expire: undefined`——带 undefined 的键会让快照/回放里出现幽灵字段。
    ...(timing?.expire
      ? {
          expire: {
            at: timing.expire.at ?? 'ownTurnEnd',
            mode: timing.expire.mode === 'destroy' ? 'destroy' : 'vanish',
          },
        }
      : {}),
    // 「离场时，使本随从消失」：替代式规则，落点见 settleDeaths 的 broken() 之前。
    ...(timing?.vanishOnLeave === true ? { vanishOnLeave: true } : {}),
  };
}

/**
 * 消耗一次攻击机会。
 *
 * 「本回合已攻击过」与「还能不能再攻击」是两件事：前者是语义标记（监听句、评分
 * 都要用，一次攻击即成立），后者取决于 attacksLeft（「1回合可以攻击N次」的卡
 * 才有 N>1）。混成一个 canAttack=false 会把这 4 张卡的斩杀算少。
 */
function spendAttack(unit) {
  const left = Math.max(0, (unit.attacksLeft ?? 1) - 1);
  unit.attacksLeft = left;
  unit.hasAttackedThisTurn = true;
  unit.canAttack = left > 0;
}

function checkOver(g) {
  if (g.over) return;
  // 沙袋模式（sandbag.hp 传了值）：把「死亡」改成「回满」，这样测的是削上限
  // 的速度，而不是「谁先被打死」。上限被愚者削到 10 时血量会被钳回去，
  // 于是双方都可能在半路死掉、对局提前终止，测出来的回合数全是假的。
  // 不传 sandbag 时 g.sandbagHp 是 undefined，这里整段跳过。
  if (g.sandbagHp > 0) {
    for (const side of ['me', 'opponent']) {
      if (g.sides[side].health <= 0) g.sides[side].health = g.sandbagHp;
    }
    return;
  }
  const me = g.sides.me.health <= 0;
  const op = g.sides.opponent.health <= 0;
  if (me && op) g.over = { winner: 'draw', reason: 'both_leader_dead' };
  else if (me) g.over = { winner: 'opponent', reason: 'leader_dead' };
  else if (op) g.over = { winner: 'me', reason: 'leader_dead' };
}

/**
 * 展开一张卡某个时点的 op 列表，并按「随机发动N个」的择签过滤（core/randompick.js）。
 *
 * 必须走这个入口而不是直接 expandEffects：同一份声明会被伤害段、召唤段、检索段各自
 * 展开一次，各段各抽一次签就等于把三个分支全发动了。抽签结果记在 ctx.pickBook 上，
 * 一次打出内共用（PLAY_CARD 入口换新 Map），下一次打出才重新随机。

 */
function playOps(card, opts, ctx) {
  return resolveRandomPickOps(expandEffects(effectsOf(card), opts), ctx);
}

/**
 * 同一次打出内共用的门槛记账本（core/dynamic.js 的 payConsumeGate 去重）。
 *
 * 一次打出的效果被切成伤害段/召唤段/…各自结算，而【土之秘术】这类**消耗型**门槛
 * 整张牌只该扣一次：各段各建一本账，2 层土之印会被扣成 4 层。PLAY_CARD 入口每次
 * 换新，所以「一回合打两张牌各扣一次」不受影响。
 */
function batchSpent(ctx) {
  if (!(ctx.pickSpent instanceof Set)) ctx.pickSpent = new Set();
  return ctx.pickSpent;
}

/**
 * 把动作里的【模式】选择收敛成一个可直接展开进 `expandEffects` opts 的片段。
 *
 * 单选是 `{ modeIndex }`，多选（「选择2个能力发动」）是 `{ modeIndexes }`。
 * 统一走这一处，是因为**同一次打出**的效果被切成伤害段/召唤段/检索段…各自展开一次：
 * 任一段漏传选择，那一段就会退回「第 0 个分支」，玩家选的组合被静默篡改一半。
 * 展开期 `modeIndexes` 优先于 `modeIndex`（见 core/effects.js 的 modeIndicesPicked），
 * 所以这里只需原样搬运，不必自己判优先级。
 */
function modeSelOf(action) {
  const sel = Array.isArray(action?.modeIndexes) ? action.modeIndexes : null;
  if (sel && sel.length > 0) return { modeIndexes: sel };
  return { modeIndex: action?.modeIndex };
}
/**
 * 结算一张卡打出时的伤害类入场曲。
 *
 * 分工：core/effects.js 只把声明归一化成 {op,to,amount,count}（纯语义，
 * 不含引擎细节）；本函数负责真的落到人头上——谁挨打、血怎么减、尸体怎么清、
 * 墓地怎么记。和「dynamic.js 算数字 / 本文件改状态」是同一条分界线。
 *
 * 调用位置在 `bumpCounters` **之后**（PLAY_CARD 分支里 bumpCounters 见 L1861 附近，
 * `playOps` 系列直到 L1962/1989/1995 才执行）：因此效果里的【连击】门槛读到的是
 * **含本卡**的值。这与真实规则一致——【连击】把打出的这张牌自己算作第 1 张，
 * 所以打出第 3 张时连击就是 3，`gate:{min:3}` 当场成立。
 * （此处曾长期注释成「必须在 bumpCounters 之前，否则连击会把自己也算进去」，
 *  方向写反了，是 combo 相关实验多轮误判的源头。）
 *
 * @param {object|null} selfUnit 本卡刚入场的那个实例：从者是其单位实例，**护符**是其
 *   护符实例（护符分支里有 `selfUnit = aug`，因为入场曲的条件句要能认出这张护符本身）；
 *   法术没有实例，为 null。
 * @param {number} [chosenTarget] 玩家指定的场面索引（「选择 1 个随从」类效果）
 * @param {string} [chosenZone] `chosenTarget` 指哪个区：'foe'（缺省）或 'own'
 * @param {number} [modeIndex] 这张牌带【模式】时玩家选了第几个分支
 * @param {boolean} [enhance] 是否触发了【爆能强化_N】（PP 够时强制触发）
 */
/**
 * 「返回手牌」的落地：把 core 收集到的离场随从还原成**库里那张卡**塞回手牌。
 *
 * 为什么不在 core 里直接塞：手牌条目的形状（cost/keywords/type/grants）必须由
 * toHandCard 统一生产，否则回手的卡会带着场上的临时加持（比如本回合的 +2/+2、
 * 由纹章给的关键词）回到手里，等于白送一份永久增益。用库条目重建就是「清场上的
 * 一切，回到卡面原样」，与真实规则一致。
 *
 * 三种**不回手**的情形，都是规则本身如此，不是省事：
 *   1. 衍生物/令牌没有库条目——回手时直接消失；
 *   2. 手牌已满 9 张——回手的那张被挤掉；
 *   3. 拿不到这一方的手牌数组——调用点确实没有手牌上下文（监听器路径）。
 * 离场本身在 core 里已经完成，所以这三种情形下卡就是消失了，与规则方向一致。
 */
function settleBounced(g, side, ruleset, ctx, bounced) {
  if (!Array.isArray(bounced) || bounced.length === 0) return 0;
  let landed = 0;
  for (const b of bounced) {
    const ownerSide = b.owner === 'self' ? side : other(side);
    const hand = ctx.hands?.[ownerSide];
    if (!Array.isArray(hand)) continue;
    if (hand.length >= handMaxOf(ruleset)) continue;
    const entry = cardEntry(ctx.cards, b.cardId, b.name);
    if (!entry) continue;
    hand.push(toHandCard(entry, ruleset));
    landed += 1;
    g.events.push({ kind: 'BOUNCE', by: side, card: entry.name, to: ownerSide });
  }
  // 清空收集器：一次结算结束，残留条目会在下一次结算时被当成「新的回手」重复落地。
  bounced.length = 0;
  return landed;}
/**
 * 把「复制对手手牌中的卡」真的落地。
 *
 * core 只登记意图（`{ op: 'copyCard', from: 'foeHand', count }`），因为对手手牌内容
 * 不在 core 视野里，卡库也不在。这里做三件事：
 *   1. 从**对手**的 ctx.hands 里用 ctx.rng 随机挑 count 张（同 seed 可复现）；
 *   2. 按卡库条目重建一张**新手牌**（`toHandCard`），原卡留在对手手里不动——
 *      卡面写「复制」，不是「夺取」；
 *   3. 自己手牌满 9 张时不再加入（与回手同口径：多出来的那张直接不产生）。
 *
 * 「以非公开形式」不需要额外处理：手牌本来就对对手不可见（readState 对 opponent 返回
 * hand: null），复制品与正常抽到的牌在信息层面完全一样。
 *
 * 落地不了的情形一律**静默不加**（少算方向）：拿不到任一方的手牌数组、对手手牌为空、
 * 挑中的那张本身是没有库条目的衍生物。
 */
function settleCopied(g, side, ruleset, ctx, copied) {
  if (!Array.isArray(copied) || copied.length === 0) return 0;
  let landed = 0;
  for (const c of copied) {
    const srcSide = c.from === 'foeHand' ? other(side) : side;
    const pool = ctx.hands?.[srcSide];
    const hand = ctx.hands?.[side];
    if (!Array.isArray(pool) || !Array.isArray(hand)) continue;
    const want = Math.trunc(Number(c.count) || 0);
    if (want <= 0 || pool.length === 0) continue;
    // 切片再洗：pool 本身是真实手牌，乱序会改掉对手手牌顺序（信息泄漏到日志层）。
    const picked = shuffle(pool.slice(), ctx.rng).slice(0, Math.min(want, pool.length));
    for (const src of picked) {
      if (hand.length >= handMaxOf(ruleset)) break;
      const entry = cardEntry(ctx.cards, src.cardId, src.name);
      if (!entry) continue;
      hand.push(toHandCard(entry, ruleset));
      landed += 1;
      g.events.push({ kind: 'TO_HAND', by: side, card: entry.name, cost: entry.cost, copied: true, from: srcSide });
    }
  }
  // 清空收集器，理由同 settleBounced。
  copied.length = 0;
  return landed;}function resolveDamageOps(g, side, card, ruleset, ctx, selfUnit, chosenTarget, modeSel, enhance, chosenZone) {
  const ops = playOps(card, { chosenTarget, chosenZone, ...modeSel, enhance }, ctx);
  if (ops.length === 0) return;
  const self = g.sides[side];
  const foe = g.sides[other(side)];
  // 「若…，则本随从进化」也由 applyDamageOps 里那条统一分派结算（core/damage.js）。
  // core 不认识 g，没法自己记事件，所以这里用前后快照补一条：日志层要能看出
  // 「这次进化是卡牌效果送的，不是花点进化」，否则斩杀回合的复盘会算错资源。
  const evolvedBefore = new Set(self.board.filter((u) => u.evolved));
  // 伤害落地与清尸由 core/damage.js 完成——与 core/legality.js 的浅模拟同源。
  // 两处若各写一套，候选评分依据的模拟就会和真实对局算得不一样，而且不会报错。
  const bounced = [];
  const copied = [];
  const deaths = applyDamageOps(self, foe, ops, selfUnit, ruleset, {
    card,
    ctx: { spent: batchSpent(ctx) },
    bounced,
    copied,
    // 「变身为某一方牌组中的随机1张…的复制」需要牌组实体，core 拿不到 ctx，
    // 所以只有这里能提供。own/foe 的对应关系也只在这里成立（core 不知道谁是 me）。
    piles: { own: ctx.piles?.[side], foe: ctx.piles?.[other(side)] },
    rng: ctx.rng,  });
  for (const u of self.board) {
    if (u.evolved && !evolvedBefore.has(u)) {
      g.events.push({
        kind: 'EVOLVE',
        by: side,
        unit: u.name,
        mode: u.superEvolved ? 'super' : 'normal',
        source: 'effect',      });
    }
  }
  // 墓地与【谢幕曲】统一交给 settleDeaths：尸体此刻已从 board 里清掉，
  // 只有 deaths 返回的引用还能查到卡面（谢幕曲按 cardId 反查 effects）。
  settleDeaths(g, side, deaths, ruleset, ctx);
  // 回手落地排在收尸之后：两者互不相干（回手的卡不在 deaths 里），
  // 但收尸可能触发【谢幕曲】再弹走别的东西，先收尸才不会漏掉那一批。
  settleBounced(g, side, ruleset, ctx, bounced);
  // 复制对手手牌同样排在这里：它要读 ctx.hands（收尸可能已经改过手牌张数投影），
  // 而且不影响场面，放在最后不会打乱「先伤害、后召唤」的既有顺序。
  settleCopied(g, side, ruleset, ctx, copied);

  checkOver(g);
}

/**
 * 结算一张卡打出时的召唤类入场曲。
 *
 * 与 resolveDamageOps 同一条分界线：ops 已由 core/effects.js 归一化（含内联身材），
 * 真正放上场面由 core/summon.js 完成——与 core/legality.js 的浅模拟同源。
 * 两处若各写一套，「候选评分看到的场面」和「真对局的场面」会悄悄分叉。
 *
 * 调用位置同样必须在 bumpCounters 之前、且在 resolveDamageOps 之后：
 * 顺序理由见 core/summon.js 头部（先伤害后召唤，属有意为之的低估）。
 */
function resolveSummonOps(g, side, card, ruleset, ctx, modeSel, enhance, selfUnit) {
  // 模式选择必须透传：expandEffects 默认只展开第 0 个分支，
  // 漏传会把「（1）召唤…」无条件结算一次——玩家明明选了回血分支却白得一个随从。
  const ops = playOps(card, { ...modeSel, enhance }, ctx);
  if (ops.length === 0) return;

  const self = g.sides[side];
  // 门槛判据：结算方状态 + 对手状态。本卡刚入场的单位由调用方传入时才有（入场曲的
  // 「其他」不能算自己），解析函数拿不到它，于是带该条件的召唤按不成立处理（漏算）。
  // selfUnit 还负责「该随从和本随从进化」里的「本随从」（spec: alsoSelf）。
  const added = applySummonOps(self, ops, ruleset, () => `${side}-${ctx.uidSeq++}`, {
    self,
    selfUnit: selfUnit ?? null,
    card,
    foe: g.sides[other(side)],
    spent: batchSpent(ctx),
    handArr: ctx.hands[side],
    rng: ctx.rng,
  });
  if (added.length === 0) return;

  for (const u of added) {
    g.events.push({ kind: 'SUMMON', by: side, card: u.name, attack: u.attack, health: u.health });
  }
  // 召唤出来的随从同样「进入战场」，通知监听器（入场曲不发动，但监听器会）。
  // 护符不是随从：「其他随从进入战场时」这类监听句不该被衍生物护符触发。
  for (const u of added) {
    if (u.cardType === 'amulet') continue;
    fireUnitEnter(g, ctx, ruleset, side, u);
  }
  checkOver(g);
}

/**
 * 结算「从自己的牌组随机召唤N个/种费用≤X的随从」。
 *
 * 与 resolveSummonOps 的分野：目标不是具名卡，只有筛选条件，构建期内联不了身材，
 * 所以只能由**持有牌库**的这里抽取。core/summon.js 只认已内联的具名召唤；
 * core/legality.js 的浅模拟没有牌库内容，直接忽略 summonDeck op —— 漏算，安全方向。
 *
 * 抽取顺序就是 pile 的当前顺序：pile 开局已 shuffle，所以「取前 N 个合格者」
 * 等价于「随机 N 个」，且同一 seed 可复现（对局要能重放，见 makeRng）。
 *
 * 已知偏差：【召唤】入场的随从**不发动入场曲**，所以这里给 makeUnit 传 player=null，
 * 让 projectUnit 读不到计数器（resolveValue 对 null 一律返回 0）——
 * 固定值的入场曲身材修正同样归零，方向是低估。
 */
/**

 * 职业名比对。实现搬到 core/dynamic.js 的 clsNameMatches——浅模拟（core/legality.js）
 * 也要用同一份判定，两处各写一套会出现「候选认为合格、引擎认为不合格」的静默分叉。
 * 这里只保留本地的名字，调用点不必改。
 */
const clsMatches = clsNameMatches;function resolveSummonDeckOps(g, side, card, ruleset, ctx, modeSel, enhance) {
  const ops = playOps(card, { ...modeSel, enhance }, ctx);
  const picks = ops.filter((op) => op?.op === 'summonDeck');
  if (picks.length === 0) return;
  const self = g.sides[side];
  const pile = ctx.piles[side];
  if (!Array.isArray(pile) || !Array.isArray(self.board)) return;
  const cap = Number(ruleset?.boardMax ?? 5);
  const added = [];
  for (const op of picks) {
    // 场面放不下就不再抽：真实规则是「登场失败，牌留在牌组」，不是抽完丢弃。
    const space = cap - self.board.length;
    if (space <= 0) break;
    const want = Math.min(Number(op.count) || 0, space);
    if (want <= 0) continue;
    const idx = [];
    const usedNames = new Set();
    for (let i = 0; i < pile.length && idx.length < want; i += 1) {
      const entry = pile[i];
      if (!entry || !isFollower(entry, ruleset)) continue;
      if ((Number(entry.cost) || 0) > op.maxCost) continue;
      // 职业限定（「主教·随从」）：卡库的 cls 是中文职业名，与卡面写法同源。
      if (op.cls && !clsMatches(entry.cls, op.cls)) continue;
      // 「N种」= 同名只取一次；「N个」= 允许重复。
      if (op.distinct && usedNames.has(entry.name)) continue;
      usedNames.add(entry.name);
      idx.push(i);
    }
    if (idx.length === 0) continue;
    // 从后往前删，下标才不会被前面的 splice 打乱。
    const taken = [];
    for (let k = idx.length - 1; k >= 0; k -= 1) {
      const [entry] = pile.splice(idx[k], 1);
      if (entry) taken.push(entry);
    }
    taken.reverse();
    for (const entry of taken) {
      const u = makeUnit(toHandCard(entry, ruleset), ruleset, `${side}-${ctx.uidSeq++}`, false, null);
      // 突进/疾驰：召唤当回合就能动。与 core/summon.js 同一判定，漏了会把
      // 「召唤+疾驰」的斩杀当召唤失调。
      u.canAttack = u.attack > 0 && (u.grants.includes('rush') || u.grants.includes('canHitLeader'));
      // 「召唤…，使其（超）进化」：与 core/summon.js 走同一份 evolveByEffect，
      // 不再手抄一遍数值与关键词授予（两份实现迟早漂移）。
      if (op.evolve) evolveByEffect(u, op.evolve === 'super' ? 'super' : 'normal', ruleset);
      self.board.push(u);
      added.push(u);
    }
  }
  if (added.length === 0) return;
  for (const u of added) {
    g.events.push({ kind: 'SUMMON', by: side, card: u.name, attack: u.attack, health: u.health });
  }
  // 「召唤并使其超进化」是**效果造成的**超进化：ruleset.byEffect 明写
  // triggersAbilities:false，【超进化时】不发动，只改数值与状态。
  // 召唤同样「进入战场」，监听器（森林陷阱那类）要反应；入场曲不发动。
  for (const u of added) fireUnitEnter(g, ctx, ruleset, side, u);
  checkOver(g);}
/**
 * 结算「选择自己的手牌中的1张…，召唤对应数量的复制随从」。
 *
 * 与 summonDeck 的分野：卡不在牌库、在手牌。手牌在 mock 里是 ctx.hands[side]，
 * core/summon.js 拿不到（它的 ops 只带内联字段），所以同样只能由这里结算；
 * 浅模拟仍未支持 → 漏算。
 *
 * 三条纪律：
 *   1.
 **手牌不消耗**：卡面写「召唤复制随从」，原卡留在手牌。当成打出去会让
 *      这张牌凭空变成两张的收益（手牌数与场面同时算），是最典型的算多。
 *   2.
 **「挑哪一张」是决策维度**：动作可带 `targetHandIndex` 指定手牌下标；
 *      没指定时才回落到「挑费用最高的一张」——确定性规则（同 seed 可复现），
 *      方向对玩家有利。绝不定成「随机」：那会让评分器对同一局面给出不同结论。
 *   3. 【召唤】不发动入场曲：makeUnit 传 player=null，与 resolveSummonDeckOps 同。
 *
 * 判定一律**回查卡库**（cardEntry），不用手牌上的快照字段：手牌卡有两种来历——
 * 抽/检索自牌库的（带 typeId，tribe/cost 完整）和【入场曲】内联 entry 造出来的
 * （只有 cardId/name/cost/type/attack/health/keywords）。只认手牌快照的话，
 * `isFollower` 读 typeId 永远 undefined、`where.tribe` 永远读不到 tribe，
 * 于是「费用 5 以下的创造物·随从」会被筛成空池而**静默不召唤**。
 */
function resolveSummonHandCopyOps(g, side, unit, ruleset, ctx, phase, chosenHandIndex) {
  const ops = expandEffects(effectsFor(unit.cardId), { phase });
  const picks = ops.filter((op) => op?.op === 'summonHandCopy');
  if (picks.length === 0) return;
  const self = g.sides[side];
  const hand = ctx.hands?.[side];
  if (!Array.isArray(hand) || !Array.isArray(self.board)) return;
  const cap = Number(ruleset?.boardMax ?? 5);
  const added = [];
  // 玩家从手牌列表里挑的那一张（**打出前**的手牌下标，调用方已换算）。
  // 没挑过（undefined）时保持原口径：费用最高的一张。
  const chosen = Number.isInteger(chosenHandIndex) ? chosenHandIndex : -1;
  for (const op of picks) {
    const want = Math.max(1, Number(op.count) || 1);
    // 池的过滤与排序走 core/dynamic.js 的 summonHandCopyPool：浅模拟
    // （core/legality.js）也调同一份口径来枚举「挑哪一张」。两处各写一套的话，
    // 候选里出现的「选这张」在这里会静默变成「选那张」，而且谁都不报错。
    // 这里只负责把手牌归一化成条目——两种来历的手牌字段完整度不同（见上方注释）。
    const entries = hand.map((c, handIndex) => {
      // 库卡按 typeId 判随从；内联 entry 没有 typeId，退到手牌快照的 type 字符串。
      const meta = cardEntry(ctx.cards, c?.cardId) ?? c ?? {};
      return {
        handIndex,
        card: c,
        meta,
        cost: Number(c?.cost ?? meta.cost ?? 0),
        tribe: c?.tribe ?? meta.tribe,
        cls: c?.cls ?? meta.cls,
        follower: isFollower(meta, ruleset) || meta.type === 'minion' || meta.type === 'follower',      };
    });
    const pool = summonHandCopyPool(entries, op.where);
    // 指定了「手牌里的哪一张」就把它排到最前；下标越界或已不合格时静默退回
    // 默认顺序——选择权是**加分项**，不能变成新的失败点。
    // 注意：`count` 只决定召唤几个，仍是「池前 want 张各 1 个复制」这一既有口径
    // （「该随从的 N 个复制」是另一处已知偏差，不在本次范围内）。
    if (chosen >= 0) {
      const at = pool.findIndex((e) => e.handIndex === chosen);
      if (at > 0) pool.unshift(pool.splice(at, 1)[0]);
    }
    for (let i = 0; i < want; i += 1) {
      // 场面放不下就不再召唤：真实规则是「登场失败」，不是抽完丢弃。
      if (self.board.length + (self.amulets?.length ?? 0) >= cap) break;
      const { meta, card: handCard } = pool[i] ?? {};
      if (!meta) break;
      const baseCard = meta.typeId != null ? toHandCard(meta, ruleset) : { ...meta };
      // 召唤手牌复制体必须继承手牌当前的身材、费用、词条等实时改动状态，而非退回卡库白板。
      const unitCard = {
        ...baseCard,
        ...(handCard?.cost != null ? { cost: handCard.cost } : {}),
        ...(handCard?.originalCost != null ? { originalCost: handCard.originalCost } : {}),
        ...(handCard?.attack != null ? { attack: handCard.attack } : {}),
        ...(handCard?.health != null ? { health: handCard.health } : {}),
        ...(Array.isArray(handCard?.keywords) ? { keywords: [...new Set([...(baseCard.keywords ?? []), ...handCard.keywords])] } : {}),
        ...(handCard?.attackTimes != null ? { attackTimes: handCard.attackTimes } : {}),
      };
      const u = makeUnit(unitCard, ruleset, `${side}-${ctx.uidSeq++}`, false, null);
      if (Array.isArray(handCard?.grants) && handCard.grants.length > 0) {
        u.grants = [...new Set([...(u.grants ?? []), ...handCard.grants])];
      }
      if (handCard?.evolved === true) u.evolved = true;
      if (handCard?.superEvolved === true) { u.evolved = true; u.superEvolved = true; }
      // 突进/疾驰：召唤当回合就能动，与 core/summon.js 同一判定。
      u.canAttack = u.attack > 0 && (u.grants.includes('rush') || u.grants.includes('canHitLeader'));
      self.board.push(u);
      bumpCounters(self, 'UNIT_ENTER', u, ruleset);
      added.push(u);
    }
  }
  if (added.length === 0) return;
  for (const u of added) {
    g.events.push({ kind: 'SUMMON', by: side, card: u.name, attack: u.attack, health: u.health });
  }
  // 召唤同样「进入战场」，监听器要反应；入场曲不发动。
  for (const u of added) fireUnitEnter(g, ctx, ruleset, side, u);
  checkOver(g);}
/**
 * 结算检索类入场曲（「将 N 张『X』加入手牌」）。
 *
 * 与 resolveSummonOps 对称：ops 已由 core/effects.js 归一化（含内联费用/类型/身材），
 * 真正进手牌由 core/tohand.js 完成——与 core/legality.js 的浅模拟同源。
 *
 * 位置：必须在 bumpCounters 之后。检索进来的卡是**下一回合**的资源，
 * 不能计入本回合的连击/增幅次数，否则一张检索牌会自己给自己凑数。
 */
function resolveToHandOps(g, side, card, ruleset, ctx, modeSel, enhance, selfUnit, chosenHandIndex) {
  const ops = playOps(card, { ...modeSel, enhance }, ctx);
  if (ops.length === 0) return;
  // 手牌在 mock-game 里存在 ctx.hands[side]，不在 g.sides[side] 上。
  const transformed = [];
  const added = applyToHandOps(ctx.hands[side], ops, ruleset, {
    self: g.sides[side],
    foe: g.sides[other(side)],
    // 门槛里以「本卡」为参照的判据（cardX：【魔力增幅】次数）读的是**入场者本身**，
    // 不传 selfUnit 就一律按「不成立」跳过——不报错，只是检索永远不发生。
    selfUnit: selfUnit ?? null,
    card,
    // 与伤害/召唤段共用同一本门槛账：消耗型门槛整张牌只该扣一次。
    spent: batchSpent(ctx),
    // 「随机 N 张手牌变身」要可复现的 rng；缺了会退化成按手牌顺序挑，不会报错。
    rng: ctx.rng,
    // 「选择自己的手牌中的 1 张…变身」由动作字段指定，缺省由 tohand 自己挑。
    chosenHandIndex: Number.isInteger(chosenHandIndex) ? chosenHandIndex : undefined,
    transformed,  });
  for (const c of added) {
    g.events.push({ kind: 'TO_HAND', by: side, card: c.name, cost: c.cost });
  }
  settleTransformed(g, side, transformed);}
/**
 * 手牌变身的事件落地。
 *
 * 变身既不改变手牌张数也不是「加入」，所以不能借 TO_HAND：日志里必须能看出
 * 「那张『悬丝傀儡』变成了『屠戮人偶』」，否则变身这类效果整段都是隐形的。
 */
function settleTransformed(g, side, transformed) {
  for (const t of transformed ?? []) {
    g.events.push({ kind: 'TRANSFORM_HAND', by: side, from: t.from?.name, to: t.to?.name, cost: t.to?.cost });
  }}
/**
 * 疲劳：第 k 次失败抽牌造成 k 点主战者伤害，k 按本局累计（不按回合重置）。
 * 回合开始抽牌与效果抽牌共用这一份，否则两种抽牌会在牌库将尽时给出不同血量。
 */
function applyFatigue(g, side, times) {
  const s = g.sides[side];
  for (let i = 0; i < times; i += 1) {
    s.fatigue = (s.fatigue ?? 0) + 1;
    s.health -= s.fatigue;
    g.events.push({ kind: 'FATIGUE', by: side, damage: s.fatigue });
  }
}

/**
 * 卡库条目查找。loadCards() 的 byId 是普通对象且键是数字，字符串 id 查不到，
 * 所以统一走数组线性查找（卡库 ~900 条，只在这几个结算点用，不值得预先建索引）。
 */
function cardEntry(cards, cardId, name) {
  const list = Array.isArray(cards) ? cards : (cards?.cards ?? []);
  if (cardId != null) {
    const hit = list.find((c) => String(c.id) === String(cardId));
    if (hit) return hit;
  }
  return name ? (list.find((c) => c.name === name) ?? null) : null;
}

/**
 * 结算「将 N 张『X』加入牌组」（effects.deckAdd）。
 *
 * 与检索入手牌的唯一差别是落点：这里塞回 ctx.piles[side]，牌库张数因此**变多**——
 * 会推后疲劳、也会稀释抽到关键牌的概率。牌库只暴露张数（project 纪律），
 * 所以塞在哪个位置不影响决策层能看到的信息，直接追加到尾部即可。
 */
function resolveDeckAddOps(g, side, card, ruleset, ctx, modeSel, enhance, phase = 'onPlay') {
  const ops = playOps(card, { ...modeSel, enhance, phase }, ctx);
  const adds = ops.filter((o) => o?.op === 'deckAdd');
  if (adds.length === 0) return;
  const pile = ctx.piles[side];
  const sideObj = g.sides[side];
  for (const o of adds) {
    const entry = cardEntry(ctx.cards, o.cardId, o.name);
    if (!entry) continue;
    for (let i = 0; i < o.count; i += 1) {
      // SVWB 规则「将 N 张牌加入牌组」是随机洗入牌组中，而不是堆在牌库最底端；
      // 此前直接 pile.push 导致从头部 shift 抽牌时必须抽光原牌库才能摸到琳库露。
      const pos = typeof ctx.rng === 'function' ? Math.floor(ctx.rng() * (pile.length + 1)) : pile.length;
      pile.splice(pos, 0, entry);
    }
    if (sideObj) sideObj.deckAddedCount = (Number(sideObj.deckAddedCount) || 0) + o.count;
    g.events.push({ kind: 'DECK_ADD', by: side, card: o.name, count: o.count });
  }}
/**
 * 结算「将随机N张与本次对战中被破坏的自己的随从同名的卡牌加入手牌」
 * （effects.fromDestroyed）。
 *
 * 姓名不在卡面上，只能从本局死亡名册里抽。三条纪律：
 *   1. 名册按**死者一方**记录（settleDeaths 里分流），借用对手的死亡名册就是作弊。
 *   2. 名册为空时什么都不发生（漏算，安全方向）——不能拿卡组里的一张顶替。
 *   3. 同名多次死亡只算一条候选：卡面写的是「同名的卡牌」，不是「每死一次抽一次」。
 */
function resolveFromDestroyedOps(g, side, card, ruleset, ctx, modeSel, enhance, phase = 'onPlay') {
  const ops = playOps(card, { ...modeSel, enhance, phase }, ctx);
  const picks = ops.filter((o) => o?.op === 'fromDestroyed');
  if (picks.length === 0) return;

  const roster = ctx.destroyed?.[side] ?? [];
  const hand = ctx.hands[side];

  for (const o of picks) {
    const pool = o.tribe
      ? roster.filter((r) => [].concat(r.tribe ?? []).includes(o.tribe))
      : roster;
    const names = [...new Set(pool.map((r) => r.name))];
    if (names.length === 0) {
      g.events.push({ kind: 'FROM_DESTROYED', by: side, count: 0, missed: true });
      continue;
    }
    for (let i = 0; i < o.count; i += 1) {
      const name = names[Math.floor(ctx.rng() * names.length)];
      const entry = cardEntry(ctx.cards, null, name);
      if (!entry) continue;
      // 复用 core/tohand.js：手牌上限与弃牌规则只该有一份实现。
      applyToHandOps(hand, [{
        op: 'toHand',
        cardId: String(entry.id),
        name: entry.name,
        type: entry.type,
        cost: Number(entry.cost) || 0,
        attack: Number(entry.atk) || 0,
        health: Number(entry.life) || 0,
        keywords: Array.isArray(entry.keywords) ? entry.keywords : [],
        count: 1,
      }], ruleset, { self: g.sides[side], foe: g.sides[other(side)] });
    }
    g.events.push({ kind: 'FROM_DESTROYED', by: side, count: o.count, names });
  }
}

/**
 * 结算【亡者召还_N】：从自己的墓地召唤 1 个费用为 N 的随从（effects.undeadReturn）。
 *
 * 与 fromDestroyed 共用死亡名册，但落点不同：那边进手牌，这边进战场，

 * 所以候选能不能用取决于**卡库**里有没有这张卡（名册只存 cardId/name/cost/tribe）——
 * 卡库查不到的衍生物只能跳过，方向是漏召唤。
 *
 * 三条与 fromDestroyed 一致的纪律：
 *   1. 只读**死者一方**的名册（ctx.destroyed[side]），借用对手的墓地就是作弊。
 *   2. 名册为空什么都不发生。
 *   3. 名册按名去重过，所以「同名死过两次」只贡献一个候选——概率略有偏差，
 *      但召唤集合不变；为了不改动 fromDestroyed 的既有语义，不去动那份去重。
 *
 * 【召唤】不发动入场曲，因此 makeUnit 传 player=null（与 resolveSummonDeckOps 同）。
 */
function resolveUndeadReturnOps(g, side, card, ruleset, ctx, modeSel, enhance, phase = 'onPlay') {
  const ops = playOps(card, { ...modeSel, enhance, phase }, ctx);
  const picks = ops.filter((o) => o?.op === 'undeadReturn');
  if (picks.length === 0) return;
  const self = g.sides[side];
  if (!Array.isArray(self.board)) return;
  const roster = ctx.destroyed?.[side] ?? [];
  const cap = Number(ruleset?.boardMax ?? 5);
  const added = [];
  for (const o of picks) {
    // 「X 费或以下」（规则口径，不是卡面的「费用为N」），且**优先取费用最高**的：
    // 候选按费用降序排队逐个取，取完即停——不再随机，随机会让「优先高费」落空。
    const pool = roster.filter((r) => Number(r.cost) <= Number(o.cost));
    const byName = new Map(pool.map((r) => [r.name, Number(r.cost)]));
    const names = [...byName.keys()].sort((x, y) => byName.get(y) - byName.get(x));
    if (names.length === 0) {
      g.events.push({ kind: 'UNDEAD_RETURN', by: side, cost: o.cost, count: 0, missed: true });
      continue;
    }
    let got = 0;
    for (let i = 0; i < o.count; i += 1) {
      // 场面放不下就停：真实规则是登场失败，不是「挤掉一个」。
      if (self.board.length >= cap) break;
      // 按费用降序依次取，取完即停：候选不足 count 时宁可不召唤，也不重复召唤同一个。
      if (got >= names.length) break;
      const name = names[got];
      const entry = cardEntry(ctx.cards, null, name);
      if (!entry || !isFollower(entry, ruleset)) continue;
      const u = makeUnit(toHandCard(entry, ruleset), ruleset, `${side}-${ctx.uidSeq++}`, false, null);
      // 突进/疾驰：召唤当回合就能动（与 resolveSummonDeckOps 同一判定）。
      u.canAttack = u.attack > 0 && (u.grants.includes('rush') || u.grants.includes('canHitLeader'));
      self.board.push(u);
      added.push(u);
      got += 1;
    }
    g.events.push({ kind: 'UNDEAD_RETURN', by: side, cost: o.cost, count: got, names });
  }
  if (added.length === 0) return;
  for (const u of added) {
    g.events.push({ kind: 'SUMMON', by: side, card: u.name, attack: u.attack, health: u.health });
  }
  // 召唤同样「进入战场」，监听器要反应；入场曲不发动。
  for (const u of added) fireUnitEnter(g, ctx, ruleset, side, u);
  checkOver(g);}
/**
 * 结算「召唤随机N种与本次对战中被破坏的『费用为X以下的拥有【X】的自己的护符』
 * 同名的护符各M张」（崇高的憎恶·康蒂玛，effects.summonAmuletByRoster）。
 *
 * 四条与【亡者召还】不同、容易照抄错的地方：
 *   1. 名册不同：读 ctx.destroyedAmulets（护符），不是 ctx.destroyed（随从）。
 *   2. 落点不同：进 amulets 区。护符不能被攻击、不能被选成随从目标，
 *      混进 board 会让所有「第 N 个随从」的索引语义被护符污染。
 *   3. 取法不同：「随机 N
 **种**」——先按名去重，再随机挑 N 种（drawBranchIndexes），
 *      不是按费用优先排队。护符没有身材，费用高低排不出优劣，替它择优就是改卡面。
 *   4. 场地格是随从与护符**共享**的：放不下就停，不是「挤掉一个」。
 *
 * 【召唤】不发动入场曲（与 resolveUndeadReturnOps / applySummonOps 同口径）：
 * makeUnit 的 player 传 null。护符的【吟唱_N】与土之印初始化照打出时的规矩补上，
 * 否则召唤出来的吟唱护符永远不倒计数。
 */
function resolveSummonAmuletByRosterOps(g, side, card, ruleset, ctx, modeSel, enhance) {
  const ops = playOps(card, { ...modeSel, enhance }, ctx);
  const picks = ops.filter((o) => o?.op === 'summonAmuletByRoster');
  if (picks.length === 0) return;
  const self = g.sides[side];
  if (!Array.isArray(self.amulets)) self.amulets = [];
  const roster = ctx.destroyedAmulets?.[side] ?? [];
  if (roster.length === 0) return;

  const cap = Number(ruleset?.boardMax ?? 5);
  const added = [];

  // 「拥有【X】」的过滤：谢幕曲读记录期钉下的 lastWords，其余关键词反查卡库。
  const hasKeyword = (r, kw) => {
    if (!kw) return true;
    if (kw === '谢幕曲') return r.lastWords === true;
    const entry = cardEntry(ctx.cards, null, r.name);
    return Array.isArray(entry?.keywords) && entry.keywords.includes(kw);
  };

  for (const o of picks) {
    let pool = roster.filter(
      (r) => (o.costMax === undefined || Number(r.cost) <= Number(o.costMax)) && hasKeyword(r, o.keyword),
    );
    // 「原始费用最大的自己的护符」（米维）：先取费用最高的那一档，再在档内随机。
    // 不能用「不给 costMax」近似——缺省是不限费用，等于随机到任意护符。
    if (o.pickMode === 'maxCost' && pool.length > 0) {
      const top = Math.max(...pool.map((r) => Number(r.cost) || 0));
      pool = pool.filter((r) => (Number(r.cost) || 0) === top);
    }
    if (pool.length === 0) {
      g.events.push({ kind: 'AMULET_ROSTER_SUMMON', by: side, pickCount: o.pickCount, count: 0, missed: true });
      continue;
    }
    // 按名去重：同名死过两次只算「一种」（卡面说的是「N 种」）。
    const byName = new Map();
    for (const r of pool) if (!byName.has(r.name)) byName.set(r.name, r);
    const kinds = [...byName.values()];
    const picked = drawBranchIndexes(
      kinds.map((_, i) => i),
      Number(o.pickCount ?? 1),
      ctx.rng,
    );

    let got = 0;
    const names = [];
    for (const idx of picked) {
      const r = kinds[idx];
      const entry = cardEntry(ctx.cards, null, r.name);
      // 卡库查不到（衍生物/已删卡）就跳过：方向是漏召唤，不凭空造卡。
      if (!entry || entry.type !== 'amulet') continue;
      for (let i = 0; i < Math.max(1, Number(o.count) || 1); i += 1) {
        // 场地放不下就停：真实规则是登场失败，不是「挤掉一个」。
        if (self.board.length + self.amulets.length >= cap) break;
        const aug = makeUnit(toHandCard(entry, ruleset), ruleset, `${side}-${ctx.uidSeq++}`, false, null);
        aug.cardType = 'amulet';
        aug.canAttack = false;
        const cdv = Number(effectsOf(entry)?.countdown);
        if (Number.isFinite(cdv) && cdv > 0) aug.countdown = cdv;
        initEarthSigil(aug, ruleset);
        self.amulets.push(aug);
        added.push(aug);
        got += 1;
      }
      names.push(r.name);
    }
    g.events.push({ kind: 'AMULET_ROSTER_SUMMON', by: side, pickCount: o.pickCount, count: got, names });
  }
  for (const a of added) {
    g.events.push({ kind: 'SUMMON', by: side, card: a.name, attack: a.attack, health: a.health, amulet: true });
  }
  // 护符不是随从：不广播 fireUnitEnter（卡面监听句写的是「随从进入战场时」），
  // 而且【召唤】本身就不发动入场曲。
  checkOver(g);}
/**
 * 结算抽牌类入场曲（「抽取 N 张卡牌」）。
 *
 * 与 resolveToHandOps 对称：真正的摸牌规则在 core/draw.js，与 core/legality.js
 * 的浅模拟共用同一份疲劳/上限/弃牌判定。
 *
 * 位置：必须在 bumpCounters 与 resolveToHandOps 之后。抽到的卡是下一回合的资源，
 * 不能计入本回合的连击/增幅次数。疲劳伤害会改主战者血量，所以要 checkOver。
 */
function resolveDrawOps(g, side, card, ruleset, ctx, modeSel, enhance) {
  const ops = playOps(card, { ...modeSel, enhance }, ctx);
  if (ops.length === 0) return;

  const self = g.sides[side];
  const foe = g.sides[other(side)];
  // opts 必须带 self/foe：带门槛的抽牌（「【解放奥义】抽取1张」）在 core/draw.js
  // 里判门槛，上下文缺失时一律按门槛不成立处理——整段抽牌会被静默吃掉。
  // spent 与伤害/召唤段共用：消耗型门槛整张牌只扣一次（core/dynamic.js 的 gateSatisfied）。
  const r = applyDrawOps(ctx.piles[side], ctx.hands[side], ops, ruleset, (c) => toHandCard(c, ruleset), {
    self,
    foe,
    spent: batchSpent(ctx),
  });

  if (r.drawn > 0) g.events.push({ kind: 'DRAW', by: side, count: r.drawn });
  if (r.discarded > 0) {
    g.events.push({ kind: 'DISCARD', by: side, count: r.discarded, reason: 'hand_full' });
  }
  if (r.fatigue > 0) {
    applyFatigue(g, side, r.fatigue);
    checkOver(g);
  }
}

/**
 * 结算改牌库身材的入场曲（「使自己的牌组中的所有随从+1/+1」）。
 *
 * 与上面几个分段结算器同构：整条 op 序列每个函数都过一遍，各认各的 op 类型，
 * 所以这里只吃 op:'deckBuff'，不会重复结算伤害/召唤/抽牌。
 *
 * 位置：排在抽牌之后。本张入场曲自己抽上来的卡已经离开牌库，
 * 不该再吃这一次加成（与「抽到的卡是下一回合的资源」同一原则）。
 */
function resolveDeckOps(g, side, card, ruleset, ctx, modeSel, enhance) {
  const ops = playOps(card, { ...modeSel, enhance }, ctx);
  if (ops.length === 0) return;

  const self = g.sides[side];
  const foe = g.sides[side === 'me' ? 'opponent' : 'me'];
  applyDeckOps(ctx.piles[side], ops, ruleset, { self, foe, spent: batchSpent(ctx) });
}

/**
 * 结算「使自己的所有手牌返回牌组。抽取X张卡牌。X为因本能力返回牌组的张数」
 * （高洁哲学家 / 奥夜花·释藤）。
 *
 * 为什么整段只能在 adapter 里算：返回要动 ctx.hands（手牌内容不挂在 side 上，
 * 见 withOwnHand 的隐藏信息说明），洗牌要动 ctx.piles，抽牌还带疲劳——三样都只有这里能碰。

 *
 * 为什么返回与抽取必须是**一条** op（见 core/effects.js 的同名注释）：
 * X 只有返回之后才知道，而入场曲的通道顺序是固定分段（伤害→召唤→…→检索→抽牌→牌库），
 * 跨通道传不出一个"刚算出来的数"；合段之后「发动N次」的 repeat 才能按序展开成
 * 返回→抽→返回→抽，而不是 返回→返回→抽→抽（第二次返回时手牌已经空了，X 变 0）。
 *
 * 位置：入场曲的最前段（先于伤害段）。卡面文字就是「先返回并抽牌，之后再按手牌判伤害」，
 * 而伤害段的条件句读的是 self 上的手牌投影（syncHandProjection），所以结算完必须
 * 重新同步一次——否则「若自己的手牌中有4张或以上费用相同的卡牌」判的还是返回前的手牌。
 */
/**
 * 手牌投影上的改造 → 回库的牌库条目。
 *
 * 「返回牌组」**不重置**这张牌已经获得的改造：手牌里的身材（handBuff）、关键词
 * （抽牌附带的 handKeyword）、费用都搬回条目上，下次抽上来 toHandCard 仍读得到——
 * 一张被 +2/+2 过的牌洗回牌库、再抽出来还是 +2/+2，而不是还原成卡面数字。
 *
 * 唯一例外是**带时限的费用改造**（handCost 且记了 tempCostBase）：那是「回合结束前」
 * 的临时账，由 revertTempBuffs 按 tempCostBase 还原；这张牌已经离开手牌，那笔账本来
 * 也就随之作废。所以回库写 tempCostBase（改造前的费用），免得把「本回合半价」永久
 * 钉进牌库。
 *
 * 库条目是卡库的**共享对象**，就地写会污染这张卡之后的所有抽牌（连对手的同名牌一起），
 * 所以复制一份再覆盖。没被改造过就原样返回同一个引用，既有三张卡的路径行为不变。
 */
function withHandUpgrades(entry, hc) {
  if (!entry || !hc || typeof hc !== 'object') return entry;
  const next = {};
  const atk = Number(hc.attack);
  if (Number.isFinite(atk) && atk !== Number(entry.atk)) next.atk = atk;
  const life = Number(hc.health);
  if (Number.isFinite(life) && life !== Number(entry.life)) next.life = life;
  const cost = hc.tempCostBase != null ? Number(hc.tempCostBase) : Number(hc.cost);
  if (Number.isFinite(cost) && cost !== Number(entry.cost)) next.cost = cost;
  // keywords 必须复制：手牌投影的 keywords 在多处直接引用卡库数组（见 core/draw.js 的同名注释）。
  if (Array.isArray(hc.keywords)) {
    const base = Array.isArray(entry.keywords) ? entry.keywords : [];
    const extra = hc.keywords.filter((k) => !base.includes(k));
    if (extra.length > 0) next.keywords = [...base, ...extra];
  }
  return Object.keys(next).length > 0 ? { ...entry, ...next } : entry;
}

function resolveReturnHandOps(g, side, card, ruleset, ctx, modeSel, enhance, chosenHandIndex) {
  const ops = playOps(card, { ...modeSel, enhance }, ctx);
  const list = ops.filter((o) => o?.op === 'returnHand');
  if (list.length === 0) return;
  const self = g.sides[side];
  const foe = g.sides[other(side)];
  const hand = ctx.hands[side];
  // spent 与伤害/召唤段共用：消耗型门槛整张牌只扣一次（core/dynamic.js 的 gateSatisfied）。
  const gateCtx = { spent: batchSpent(ctx) };
  let touched = false;
  for (const raw of list) {
    // 消耗型门槛（【唤灵_N】【土之秘术_N】）要真扣资源，这条通道没有扣款实现——
    // 整条跳过。返回手牌这种句式目前也不会挂消耗型门槛，这里只是不放它偷偷通过。
    if (raw?.gate?.consume) continue;
    // 「发动N次「…」」：与 core/damage.js 的摊平同一口径（2..10 才展开）。
    const n = Number(raw?.repeat);
    const times = Number.isFinite(n) && n > 1 && n <= 10 ? n : 1;
    for (let i = 0; i < times; i += 1) {
      if (!gateSatisfied(raw?.gate, self, null, foe, ruleset, gateCtx)) break;
      // 手牌里装的是 HandCard（决策层形状），牌库里装的是卡库条目。原样塞回去，
      // 下一次抽牌就会拿 HandCard 去喂 toHandCard，读不到 id / typeId。
      // 查不到卡库条目的手牌（衍生物 / 已删卡）不放回：方向是少一张，不凭空造卡。
      //
      // 「选择自己的1张手牌，使其返回牌组」（懒惰女仆）与「使自己的所有手牌返回牌组」
      // 共用这条通道：count 缺省 = 全部（既有语义），写了有限正整数才是「只返回 N 张」。
      //
      // 选哪几张现在是**决策层的动作参数**（`targetHandIndex`，候选由
      // `core/legality.js` 的 returnHandChoicesOf 枚举）：在这套卡组里「塞哪张」是
      // 真实决策——用户口径是「莫埃尔优先塞疾驰，吸血回去」「天枪有吸血，不该卖，
      // 应该塞回牌库找安娜」。没传目标时才回落到 `ctx.rng` 随机，那条路径服务于
      // 「使自己的所有手牌返回牌组」这类本来就没有选择余地的效果。
      const rawWant = Number(raw?.count);
      const want = Number.isFinite(rawWant) && rawWant > 0 ? Math.trunc(rawWant) : Infinity;
      const pool = hand.splice(0, hand.length);
      // 动作指定了目标手牌就照它来（候选由 core/legality.js 的
      // returnHandChoicesOf 枚举）。没指定时才回落到随机——那条路径服务于
      // 「使自己的所有手牌返回牌组」这类本来就没有选择余地的效果。
      const canChoose = want === 1
        && Number.isInteger(chosenHandIndex)
        && chosenHandIndex >= 0
        && chosenHandIndex < pool.length;
      const picked = canChoose
        ? [pool[chosenHandIndex]]
        : (want >= pool.length ? pool : shuffle(pool.slice(), ctx.rng).slice(0, want));
      const pickedSet = new Set(picked);
      const back = [];
      for (const hc of picked) {
        const entry = cardEntry(ctx.cards, hc?.cardId, hc?.name);
        // 改造（身材/关键词/费用）跟着这张牌一起回库，见 withHandUpgrades。
        if (entry) back.push(withHandUpgrades(entry, hc));
      }
      for (const hc of pool) {
        if (!pickedSet.has(hc)) hand.push(hc);
      }
      const returned = back.length;
      if (returned === 0) break;
      // 「返回牌组」在规则上就是洗入。牌库顺序对决策层是隐藏信息（project 只给张数），
      // 但它决定接下来抽到什么，所以必须真的打乱——不洗的话返回的牌还在原处，
      // 等于「把刚打出的那几张原封不动抽回来」，X 张白抽。
      ctx.piles[side] = shuffle([...ctx.piles[side], ...back], ctx.rng);
      g.events.push({ kind: 'RETURN_HAND', by: side, count: returned });
      touched = true;
      if (raw.drawSame !== true) continue;
      // 「抽取X张」走与普通抽牌完全相同的规则（疲劳、手牌上限、弃牌），
      // 所以复用 core/draw.js，而不是在这里手写 splice。
      const r = applyDrawOps(        ctx.piles[side],
        hand,
        [{ op: 'draw', count: returned }],
        ruleset,
        (c) => toHandCard(c, ruleset),
        { self, foe, spent: gateCtx.spent },      );
      if (r.drawn > 0) g.events.push({ kind: 'DRAW', by: side, count: r.drawn });
      if (r.discarded > 0) {
        g.events.push({ kind: 'DISCARD', by: side, count: r.discarded, reason: 'hand_full' });
      }
      if (r.fatigue > 0) {
        applyFatigue(g, side, r.fatigue);
        checkOver(g);
      }
    }
  }

  // 手牌与牌库都被动过，投影必须重算：后面的条件句（「手牌中有4张以上费用相同的卡牌」）
  // 与「若自己的牌组中没有重复卡牌」读的都是这两个数字。
  if (touched) {
    syncHandProjection(self, hand);
    syncDeckProjection(self, ctx.piles[side]);
  }
}

/**
 * 结算【谢幕曲】——离场时触发一次。
 *
 * 触发者是已经离开场面的那个单位实例（调用点在收尸之后），所以这里只读它的
 * cardId / name，绝不能再让它参与目标选择：一个刚死的随从既不是「自己的随从」
 * 也不是可选目标。selfUnit 传 null 就是这个原因。
 *
 * 结算顺序与入场曲一致：伤害 → 召唤 → 加入手牌 → 抽牌。差别只在于取
 * effects.lastWords 而非 onPlay。
 *
 * 递归：谢幕曲打死的人自己也可能带【谢幕曲】（渊底上校破坏对手随从，
 * 对方若也是谢幕曲随从就该连锁）。深度上限 2 —— 幽冥中尉的谢幕曲召唤自己，
 * 自己不设限就会无限循环；限制深度比检测「同一张卡反复触发」更简单，

 * 也让极端局面（三连谢幕曲互相清场）有个可预期的终点。
 */
const LW_MAX_DEPTH = 2;function resolveLastWords(g, side, deadUnits, ruleset, ctx) {
  if (!Array.isArray(deadUnits) || deadUnits.length === 0) return;
  if ((g.lwDepth ?? 0) >= LW_MAX_DEPTH) return;
  const self = g.sides[side];
  const foeName = other(side);
  const foe = g.sides[foeName];
  const hand = ctx.hands[side];
  g.lwDepth = (g.lwDepth ?? 0) + 1;
  try {
    for (const u of deadUnits) {
      // 死者的效果按 cardId 查注册表：单位实例上没有 effects 字段。
      const ops = expandEffects(effectsOf(u), { phase: 'onDeath' });
      // 「获得『【谢幕曲】召唤1个与本随从同名的随从』」是在授予时挂到单位上的，
      // 卡库里没有这条正文可查。补成一条普通 summon，让它和真正的谢幕曲走同一条
      // 结算路（收尸、入场时点、深度上限都不用另写一份）。
      if (u.deathSummonSelf) ops.push({ op: 'summon', count: 1, ...u.deathSummonSelf });
      if (ops.length === 0) continue;
      g.events.push({ kind: 'LAST_WORDS', by: side, card: u.name });
      const lwSpent = new Set();
      const deaths = applyDamageOps(self, foe, ops, null, ruleset, {
        rng: ctx.rng,
        piles: deckPiles(ctx, side), handCards: handCards(ctx, side),
        ctx: { spent: lwSpent },
      });
      // 谢幕曲自己处理收尸，不走 settleDeaths，所以受伤时点要在这里补一次。
      settleDamagedWatchers(g, ctx, ruleset, side, deaths.damaged);
      // 同理，「主战者回复时」也在这条旁路上补一次（谢幕曲回血是最常见的一种）。
      settleLeaderHealWatchers(g, ctx, ruleset, side);
      settleLeaderHealWatchers(g, ctx, ruleset, foeName);
      const added = applySummonOps(self, ops, ruleset, () => `${side}-${ctx.uidSeq++}`, {
        selfUnit: u,
        foe,
        spent: lwSpent,
      });
      for (const a of added) {
        g.events.push({ kind: 'SUMMON', by: side, card: a.name, attack: a.attack, health: a.health });
      }
      const morphed = [];
      applyToHandOps(hand, ops, ruleset, { self, selfUnit: u, foe, rng: ctx.rng, transformed: morphed, piles: deckPiles(ctx, side), handCards: handCards(ctx, side), spent: lwSpent });
      settleTransformed(g, side, morphed);
      // 谢幕曲同样可能检索（「加入牌组」/「亡者同名加入手牌」），与入场曲同源。
      resolveDeckAddOps(g, side, u, ruleset, ctx, undefined, undefined, 'onDeath');
      resolveFromDestroyedOps(g, side, u, ruleset, ctx, undefined, undefined, 'onDeath');
      resolveUndeadReturnOps(g, side, u, ruleset, ctx, undefined, undefined, 'onDeath');
      // opts 同上：谢幕曲里的带门槛抽牌也要拿到 self/foe 才能判 gate。
      const dr = applyDrawOps(ctx.piles[side], hand, ops, ruleset, (c) => toHandCard(c, ruleset), { self, selfUnit: u, foe, spent: lwSpent });
      if (dr.drawn > 0) g.events.push({ kind: 'DRAW', by: side, count: dr.drawn });
      if (dr.discarded > 0) {
        g.events.push({ kind: 'DISCARD', by: side, count: dr.discarded, reason: 'hand_full' });
      }
      if (dr.fatigue > 0) applyFatigue(g, side, dr.fatigue);
      applyDeckOps(ctx.piles[side], ops, ruleset, { self, selfUnit: u, foe });

      // 连锁：本次谢幕曲造成的死亡各自再触发（受深度上限约束）。
      for (const x of deaths.foeDeaths) bumpCounters(foe, 'UNIT_DEATH', x, ruleset);
      for (const x of deaths.selfDeaths) bumpCounters(self, 'UNIT_DEATH', x, ruleset);
      resolveLastWords(g, foeName, deaths.foeDeaths, ruleset, ctx);
      resolveLastWords(g, side, deaths.selfDeaths, ruleset, ctx);

      checkOver(g);
      if (g.over) return;
    }
  } finally {
    g.lwDepth -= 1;
  }
}

/**
 * 死亡名册：记录本局「被破坏的自己的随从」，供「与本次对战中被破坏的随从同名的卡牌」
 * 这类效果在结算期抽取。
 *
 * 只记随从（护符不是「随从」），并且按**死者一方**记录——名册读错方等于偷看对手墓地的
 * 同时把自己的卡塞进对手手里。上限 40 条：真实对局远达不到，纯粹是防御坏输入。
 */
const DESTROYED_CAP = 40;

function recordDestroyed(ctx, side, unit) {
  if (!ctx.destroyed) ctx.destroyed = { me: [], opponent: [] };
  const list = ctx.destroyed[side] ?? (ctx.destroyed[side] = []);
  if (list.length >= DESTROYED_CAP) return;
  list.push({
    cardId: String(unit.cardId ?? ''),
    name: unit.name,
    tribe: Array.isArray(unit.tribe) ? [...unit.tribe] : [],
    // 【亡者召还_N】按费用筛选，所以要留下**原始**费用（减去后的费用会让召还选错卡）。
    cost: Number(unit.originalCost ?? unit.cost ?? 0),
    // 场面身材：浅模拟（core/legality.js）要把召还物**真正摆进战场**，光有名字只会
    // 让它退化成「广播一次入场、不占场面」——那样「多一只随从站场」的收益永远算不进
    // 终局评分，决策层就会低估召还类效果。按死亡**瞬间**的攻/血取近似：被 buff 过的
    // 随从会让召还物偏胖，但方向比"凭空造一个 1/1"或"当作没召唤"都小。
    attack: Number(unit.attack ?? 0),
    maxHealth: Number(unit.maxHealth ?? unit.health ?? 0),
    // 突进/疾驰：真实引擎判「召唤当回合能否行动」读的是 grants（mock-game.js 的
    // resolveUndeadReturnOps），这里照抄同一判据，免得浅模拟把一只本该能撞的随从
    // 当成召唤失调。死亡瞬间 grants 已被清掉时退化为 false——漏算，方向安全。
    rush: (Array.isArray(unit.grants) ? unit.grants : []).some(
      (k) => k === 'rush' || k === 'canHitLeader',
    ),
  });
}

/**
 * 护符死亡名册：记录本局「被破坏的自己的护符」，供「召唤与本次对战中被破坏的护符
 * 同名的护符」这类效果在结算期抽取（崇高的憎恶·康蒂玛）。
 *
 * 为什么是**独立**的一份而不是往 ctx.destroyed 里塞：随从名册被【亡者召还_N】和
 * 「加入与本次对战中破坏的随从同名的卡牌」读，两处都假定条目是随从。护符混进去会
 * 让它们召唤/检索出护符（方向是凭空造出卡面没有的东西），所以两个名册分开记。
 *
 * 条目里额外留 lastWords：卡面限定「拥有【谢幕曲】的护符」，而护符被破坏时它自己的
 * 谢幕曲已经结算完毕——结算期反查卡库也能查到，但卡库查不到的衍生物会静默漏掉。
 * 在记录的那一刻就把判定结果钉下来，结算期不再需要卡库。
 */
function recordDestroyedAmulet(ctx, side, amulet) {
  if (!ctx.destroyedAmulets) ctx.destroyedAmulets = { me: [], opponent: [] };
  const list = ctx.destroyedAmulets[side] ?? (ctx.destroyedAmulets[side] = []);
  if (list.length >= DESTROYED_CAP) return;
  list.push({
    cardId: String(amulet.cardId ?? ''),
    name: amulet.name,
    cost: Number(amulet.originalCost ?? amulet.cost ?? 0),
    lastWords: hasLastWords(amulet),
  });
}

/**
 * 收尸的唯一入口：记墓地 + 触发谢幕曲。
 *
 * deaths 是 core/damage.js 的返回结构（{ foeDeaths, selfDeaths }），side 是
 * **行动方**而非死者一方——谢幕曲的受益方是死者自己的阵营，所以两个列表要
 * 分别用 foeName / side 反向传回去。这两个参数极易写反，写反不会报错，
 * 只会让对手的谢幕曲给我的主战者回血，因此集中到一处。
 */
function settleDeaths(g, side, deaths, ruleset, ctx) {
  const self = g.sides[side];
  const foeName = other(side);
  const foe = g.sides[foeName];

  // 「消失」不是「被破坏」：不进墓地、不触发谢幕曲、不涨破坏计数。
  // 分流放在唯一入口处，任何走 applyDamageOps 的路径都自动正确。
  // 「离场时，使本随从消失」（90051130 怨灵）是一条**替代式**规则：它怎样离场都算消失，
  // 所以在这里、在 broken() 分流之前把标记补上。放在这个唯一收口而不是每条死亡路径：
  // 怨灵的离场来源有攻击、能力伤害、破坏效果、到期消失四类，逐处判必然漏一处，
  // 而漏掉的那一类会让它按「被破坏」进墓地并发【谢幕曲】——它没有谢幕曲，但墓地/破坏
  // 计数是别的卡的门槛。它仍然算一次「离开战场」，所以下面 settleVanishWatchers 照样广播。
  for (const arr of [deaths?.foeDeaths, deaths?.selfDeaths]) {
    if (!Array.isArray(arr)) continue;
    for (const u of arr) {
      if (u && u.vanishOnLeave === true && u.vanished !== true) u.vanished = true;
    }
  }
  const broken = (arr) => arr.filter((u) => !u.vanished);
  const foeDeaths = broken(deaths.foeDeaths);
  const selfDeaths = broken(deaths.selfDeaths);
  // 「自己的随从受到伤害且没被破坏时，…」：由 core/damage.js 收集受伤存活者，这里统一
  // 广播。放在 settleDeaths 而不是每个 applyDamageOps 调用点——清场是唯一收口，
  // 十几处调用分散在入场曲/攻击/谢幕曲/进化/启动里，逐点复制必然漏。
  settleDamagedWatchers(g, ctx, ruleset, side, deaths?.damaged);
  // 「自己的主战者回复时」：与受伤时点同一个收口理由——applyDamageOps 的十几处调用点
  // 分散在入场曲/攻击/谢幕曲/进化/启动里，逐点复制必然漏。两边都消费：一场结算里
  // 回血的可能是行动方，也可能是被行动方（「双方的主战者各回复N点」）。
  settleLeaderHealWatchers(g, ctx, ruleset, side);
  settleLeaderHealWatchers(g, ctx, ruleset, foeName);
  // 纹章不是单位：被破坏时不涨【破坏/死亡】计数、不进墓地，**只结算【谢幕曲】**。
  // 纹章也不占场地格，所以它根本不该出现在破坏统计里——把它混进 UNIT_DEATH
  // 会让「本局已破坏随从数」类效果凭空多算。
  const isUnit = (u) => u.cardType !== 'emblem';
  for (const u of foeDeaths) {
    if (!isUnit(u)) continue;
    bumpCounters(foe, 'UNIT_DEATH', u, ruleset);
    // 护符进**护符名册**，随从进随从名册。两个名册刻意分开：混记会让
    // 【亡者召还】和「同名随从入手」凭空造出护符（见 recordDestroyedAmulet）。
    if (u.cardType === 'amulet') recordDestroyedAmulet(ctx, foeName, u);
    else recordDestroyed(ctx, foeName, u);
  }
  for (const u of selfDeaths) {
    if (!isUnit(u)) continue;
    bumpCounters(self, 'UNIT_DEATH', u, ruleset);
    if (u.cardType === 'amulet') recordDestroyedAmulet(ctx, side, u);
    else recordDestroyed(ctx, side, u);
  }
  resolveLastWords(g, foeName, foeDeaths, ruleset, ctx);
  resolveLastWords(g, side, selfDeaths, ruleset, ctx);
  // 「自己的卡牌在战场上消失时，若为自己的回合，则…」（11052110 永住守墓人 /
  // 11053110 鬼录护士 / 11054110 残思侦探·诺克坦）。【消失】被上面的 broken()
  // 从谢幕曲/墓地/破坏计数里剔掉了，但它仍是一次「自己的卡牌离开战场」的事件，
  // 监听器必须看得见。广播同样放在这个唯一收口——十几处调用点逐个加必然漏。
  // 收尸之后才广播：此刻场面已经稳定，监听器不会扫到半死的单位。
  settleVanishWatchers(g, ctx, ruleset, foeName, deaths?.foeDeaths);
  settleVanishWatchers(g, ctx, ruleset, side, deaths?.selfDeaths);
  // 「自己的随从离开战场时，使本卡牌的费用-1」（10113130 煌击战士·贝鲁）：手牌被动
  // 在同一个收口处响应，一次离场一张卡各触发一次。护符不算「随从」，所以先筛类型。
  for (const u of selfDeaths) {
    if (u.cardType === 'amulet' || u.cardType === 'emblem') continue;
    applyHandPassives(g, ctx, ruleset, side, 'onAllyLeave', { entrant: u });
  }}
/**
 * 「自己的卡牌在战场上消失时」时点。
 *
 * 只对 `vanished === true` 的卡广播：被**破坏**的卡走【谢幕曲】，两者不是一回事
 * （消失不进墓地、不触发谢幕曲、不涨破坏计数）。消失了哪一边的卡，就由那一边的
 * 监听器响应——「自己的卡牌」说的是监听者持有者的牌。
 *
 * 「若为自己的回合」用 `g.activePlayer` 判，与「若为自己的回合」的既有口径一致
 * （见 ATTACK 分支的同类早退）。这类时点条件是引擎事实，不值得为三张卡在数据里
 * 再造一套条件词表——那条路会让「gate 写法不统一」变成第二套真相。
 *
 * 逐张卡各广播一次：卡面写的是「卡牌消失时」，一次结算消失两张就有两次机会，
 * 而不是合并成一次。
 */
function settleVanishWatchers(g, ctx, ruleset, ownerSide, deaths) {
  if (!Array.isArray(deaths) || deaths.length === 0) return;
  const vanished = deaths.filter((u) => u && u.vanished === true);
  if (vanished.length === 0) return;

  // 自指形态（「本卡牌在战场上消失时」，11003210 理想国·涅格尔赫亚）**没有**
  // 「若为自己的回合」限定，所以必须排在下面的 activePlayer 早退之前结算。
  resolveSelfVanish(g, ctx, ruleset, ownerSide, vanished);

  if (g.activePlayer !== ownerSide) return;
  for (const u of vanished) {
    sweepWatchers(g, ctx, ruleset, ownerSide, 'onVanish', ['ally'], null);
  }
}

/**
 * 自指的「本卡牌在战场上消失时」。
 *
 * 触发者已经离场，所以不走 sweepWatchers（那一份扫的是场上监听者），而是直接
 * 按 cardId 取它自己的 `effects.onVanish` 顶层正文（`who: 'self'`）。结算顺序与
 * 谢幕曲一致：伤害/回复 → 召唤 → 加入手牌 → 抽牌。
 *
 * 这里的死亡**不**回调 settleDeaths（与谢幕曲同规则）：onVanish 的正文当前全是
 * 回复类，而重入收尸会把「消失」时点再广播一轮，容易在一张卡上自激。
 * 与 legacy 行为相比这是纯增量——此分支此前静默展开为空，什么都不结算。
 */
function resolveSelfVanish(g, ctx, ruleset, side, vanished) {
  const self = g.sides[side];
  const foe = g.sides[other(side)];
  const hand = ctx.hands[side];
  for (const u of vanished) {
    const ops = expandEffects(effectsOf(u), { phase: 'onVanish', who: 'self' });
    if (ops.length === 0) continue;
    g.events.push({ kind: 'VANISH_SELF', by: side, card: u.name });
    const voSpent = new Set();
    const deaths = applyDamageOps(self, foe, ops, null, ruleset, {
      rng: ctx.rng,
      piles: deckPiles(ctx, side), handCards: handCards(ctx, side),
      ctx: { spent: voSpent },
    });
    settleDamagedWatchers(g, ctx, ruleset, side, deaths.damaged);
    const added = applySummonOps(self, ops, ruleset, () => `${side}-${ctx.uidSeq++}`, {
      selfUnit: u,
      foe,
      spent: voSpent,
    });
    for (const a of added) {
      g.events.push({ kind: 'SUMMON', by: side, card: a.name, attack: a.attack, health: a.health });
    }
    const morphed = [];
    applyToHandOps(hand, ops, ruleset, { self, selfUnit: u, foe, rng: ctx.rng, transformed: morphed, piles: deckPiles(ctx, side), handCards: handCards(ctx, side), spent: voSpent });
    settleTransformed(g, side, morphed);
    const dr = applyDrawOps(ctx.piles[side], hand, ops, ruleset, (c) => toHandCard(c, ruleset), {
      self,
      selfUnit: u,
      foe,
      spent: voSpent,
    });
    if (dr.drawn > 0) g.events.push({ kind: 'DRAW', by: side, count: dr.drawn });
    // 这条旁路同样不走 settleDeaths，所以「主战者回复时」也在这里补一次。
    settleLeaderHealWatchers(g, ctx, ruleset, side);
    settleLeaderHealWatchers(g, ctx, ruleset, other(side));
  }}
/**
 * 广播事件给场上所有**监听器**（「自己的其他随从进入战场时，…」「自己使用法术时，…」）。
 *
 * 监听器不是打出时结算的文法，所以单独存了一个 phase（effects.onUnitEnter /
 * effects.onSpellCast，按事件对象分桶）。结算在这里统一做，三个纪律：
 *   1. 监听者自己也可能是刚入场的那个单位——「其他」措辞明确排除它，而且它入场
 *      的那一刻还没在场上，扫到了就是重复计一次。
 *   2. 监听者的「本随从」是**监听者自己**（`selfUnit` 传 w），不是入场者。
 *      指向入场者的「使其获得…」在提取期已被丢弃：那个目标词表没建模，
 *      硬套 selfUnit 会给监听者自己加关键词——这是误算，比漏算危险得多。
 *   3. applyDamageOps 可能打死人，每一轮都要重新确认监听者还在场上。
 */
/**
 * 监听器 ops 的统一结算口。
 *
 * 【召唤】不是 core/damage.js 的能力（它只管伤害类 op），所以必须在这里按出现顺序
 * 切段：召唤段交给 core/summon.js，其余段交给 core/damage.js。整段一律丢给
 * applyDamageOps 会把 summon 静默吞掉（目标未知、无副作用）——纹章就白挂了。
 */
function settleWatcherOps(g, ctx, ruleset, ownerSide, w, ops, entrant) {
  const self = g.sides[ownerSide];
  const foe = g.sides[other(ownerSide)];
  const optIn = {
    entrant: entrant ?? null,
    rng: ctx.rng,
    piles: deckPiles(ctx, ownerSide), handCards: handCards(ctx, ownerSide),
  };
  // 「按顺序/随机发动以下1个未发动的能力」在**监听器**时点同样存在
  //（诺茵华薇儿的审讯纹章：自己启动护符时）。择一必须在这里做一次：
  // resolveUnfiredOps 之外的路径不会认 randomUnfired，op 会被当成无目标 op 丢掉，
  // 纹章看上去挂了却永远不生效。记账仍记在承载者 w 上。
  ops = resolveUnfiredOps(ops, w, ctx.rng);
  const summoned = [];
  let seg = [];
  const flush = () => {
    if (seg.length === 0) return;
    const deaths = applyDamageOps(self, foe, seg, w, ruleset, optIn);
    settleDeaths(g, ownerSide, deaths, ruleset, ctx);
    seg = [];
  };
  for (const op of ops) {
    // 【加入手牌】同理不是 damage.js 的能力：纹章「将 1 张『X』加入手牌」就走这里，
    // 混进伤害段会被当成无目标 op 丢掉（嘉尔缪纹章会静默失效）。
    // 手牌挂在 ctx.hands 上，不在 side 上——写 side.hand 会 push 进一个临时数组，
    // 表面上 added=1、实际手牌一张没多，是最难看出来的一种「假成功」。
    // 变身（「使自己的手牌中的…变身为『X』」）与加入手牌同一落点：都只改手牌实体，
    // 混进下面的伤害段会被当成无目标 op 丢掉。op 名不同但落地函数相同。
    if (op.op === 'toHand' || op.op === 'transformHand') {
      flush();
      const hand = ctx.hands?.[ownerSide];
      if (Array.isArray(hand)) {
        const morphed = [];
        applyToHandOps(hand, [op], ruleset, { self, foe, selfUnit: w, rng: ctx.rng, transformed: morphed, piles: deckPiles(ctx, ownerSide), handCards: handCards(ctx, ownerSide) });
        settleTransformed(g, ownerSide, morphed);
      }
      continue;
    }
    if (op.op !== 'summon') {
      seg.push(op);
      continue;
    }
    flush();
    summoned.push(...applySummonOps(self, [op], ruleset, () => `${ownerSide}-${ctx.uidSeq++}`, { foe }));
  }
  flush();
  if (summoned.length === 0) return;
  for (const u of summoned) {
    g.events.push({ kind: 'SUMMON', by: ownerSide, card: u.name, attack: u.attack, health: u.health });
  }
  // 被监听器召唤出来的随从同样「进入战场」（入场曲不发动，监听器会反应）。
  for (const u of summoned) {
    if (u.cardType === 'amulet') continue;
    fireUnitEnter(g, ctx, ruleset, ownerSide, u);
  }
  checkOver(g);}
/**
 * 「自己的随从受到伤害且没被破坏时」时点：受伤单位归哪一边，就由哪一边的监听器响应。
 *
 * 与入场/攻击不同，这个时点的「入场者」是**挨打的那个随从自己**，而且它可能正属于
 * 对手——所以不能像 fireUnitEnter 那样一次扫两边，要按单位归属分派。
 */
function settleDamagedWatchers(g, ctx, ruleset, ownerSide, damaged) {
  if (!Array.isArray(damaged) || damaged.length === 0) return;
  for (const u of damaged) {
    if (!u || (Number(u.health) || 0) <= 0) continue;
    const own = (g.sides[ownerSide]?.board ?? []).includes(u);
    const watchSide = own ? ownerSide : other(ownerSide);
    sweepWatchers(g, ctx, ruleset, watchSide, 'onDamaged', ['allyOther', 'ally'], u);
  }}
/**
 * 「自己的主战者回复时」时点。
 *
 * core/damage.js 的 applyHealOp 只在**真的涨了血**时给那一方记一笔 leaderHealPulse
 * （被生命上限吸收的不算），这里按脉冲消费并广播。一次结算里回了几次就广播几次——
 * 卡面写的是「主战者回复时」，两次回复是两次机会，不该合并成一次。
 *
 * 「若为自己的回合」用 g.activePlayer 判，与 onVanish 同一条口径：这类时点条件是
 * 引擎事实，不值得为一张卡在数据里再造一套条件词表。
 *
 * 幂等：脉冲是累计计数，消费侧记 seen。收尸口与谢幕曲/消失两条旁路都会调它，
 * 重复调用不会让同一次回复触发两遍。
 */
function settleLeaderHealWatchers(g, ctx, ruleset, side) {
  const s = g.sides?.[side];
  if (!s) return;
  const pulse = Number(s.leaderHealPulse) || 0;
  const seen = Number(s.leaderHealSeen) || 0;
  if (pulse <= seen) return;
  s.leaderHealSeen = pulse;
  if (g.activePlayer !== side) return;
  for (let i = seen; i < pulse; i += 1) {
    sweepWatchers(g, ctx, ruleset, side, 'onLeaderHeal', ['ally'], null);
  }
}

function sweepWatchers(g, ctx, ruleset, ownerSide, phaseKey, buckets, entrant, extra = null) {
  const self = g.sides[ownerSide];
  const foe = g.sides[other(ownerSide)];
  // 纹章也在这张快照里：纹章的绝大多数正文是「XX 时，…」的监听器形态
  // （自己的随从进入战场时、攻击时、受到伤害且没被破坏时…），只在回合时点结算
  // 会让它们全部变成白拿的空纹章。纹章不占场地格，但它在监听这件事上和护符同权。
  const snapshot = [...(self.board ?? []), ...(self.amulets ?? []), ...(self.emblems ?? [])];

  // 与 core/legality.js 的 simSweepWatchers 同一条规则：入场前不在纹章区的纹章不参与
  // 本次入场。愚者（10534110）的纹章是在自己的【入场曲】里才授予的，而本函数被调用时
  // 入场曲已结算完；不挡住的话第 1 张愚者会打掉自己授予的纹章 2 点上限，
  // N 张就算成 20-2N，而官方时序是 20-2(N-1)。
  const onlyEmblems = extra?.onlyEmblems instanceof Set ? extra.onlyEmblems : null;
  const emblemZone = self.emblems ?? [];
  for (const w of snapshot) {
    if (w === entrant) continue;
    if (onlyEmblems && emblemZone.includes(w) && !onlyEmblems.has(w)) continue;
    // 「自己的每回合中可触发1次」：计数记在**监听者实例**上，键里带回合标识，
    // 所以下一回合自然复位，不必在回合切换时清场。键里还带 phaseKey——
    // 同一个纹章若同时有「进入战场时」和「攻击时」两条能力，两者各算一次。
    const once = effectsOf(w)?.oncePerTurn === true;
    // 回合标识用「双方回合数之和」：它跨回合单调递增，不需要额外维护回合计数器。
    const onceKey = `${phaseKey}@${(g.turnBySide?.me ?? 0) + (g.turnBySide?.opponent ?? 0)}#${ownerSide}`;
    if (once && w.fired?.[onceKey]) continue;
    for (const who of buckets) {
      const alive =
        (self.board ?? []).includes(w) ||
        (self.amulets ?? []).includes(w) ||
        (self.emblems ?? []).includes(w);
      if (!alive) break;
      // 用 effectsOf 而不是 effectsFor：纹章实例自己带 effects，没有 cardId 可查。
      const ops = expandEffects(effectsOf(w), { phase: phaseKey, who });
      if (ops.length === 0) continue;
      // 入场者过滤先在**这里**做一遍：本批全被 when 挡掉时不算「触发过」，
      // 否则「自己的『沉溺的实验体』进入战场时…每回合1次」会被别的随从白白吃掉
      // 这一回合的机会。damage.js 里仍会再判一次，两处同一套 entrantMatches。
      const usable = ops.filter((o) => {
        if (!o.when) return true;
        if (!entrantMatches(o.when, entrant ?? null, ruleset)) return false;
        // 「攻击主战者时」：when.attackLeader 只有攻击时点能提供判定依据，
        // 其它时点 extra 为空，带这个条件的 op 一律不结算（宁漏不算错）。
        if (o.when.attackLeader != null) return o.when.attackLeader === (extra?.attackLeader === true);
        return true;
      });
      if (usable.length === 0) continue;
      // opts.entrant 只对 to:'entrant' 的 op 有意义（「使其获得【突进】」），
      // 其它 op 完全不受影响；不传时那条 op 自己跳过，不会退回监听者。
      // 召唤不能走 applyDamageOps，所以统一交给 settleWatcherOps 分段结算。
      settleWatcherOps(g, ctx, ruleset, ownerSide, w, usable, entrant);
      if (once) w.fired = { ...(w.fired ?? {}), [onceKey]: true };
      // 监听者可能把自己炸掉（「破坏该随从和本卡牌」）。护符不在 board 里，
      // 收尸只管随从，所以这里补一次摘除——否则 0 血护符留在场上继续触发，
      // 一张陷阱能反复炸掉对面每个入场随从。
      if (Array.isArray(self.amulets) && self.amulets.includes(w) && (Number(w.health) || 0) <= 0) {
        self.amulets = self.amulets.filter((a) => a !== w);
      }
    }
  }}
/**
 * 「在手牌中发动。…」这一类**手牌被动**（effects.handActive）。
 *
 * 与场上监听器（sweepWatchers）的分工：监听者是一张**已经上场**的牌在响应事件，
 * 手牌被动是**还没打出去的牌**在响应事件，它改的是自己那份手牌投影——费用、身材、
 * 关键词。所以两条通道不能合并：手牌卡没有 uid、不在 board 上，sweepWatchers 扫不到。
 *
 * 数据形状（每条相位一条）：
 *   handActive: {
 *     <phase>: {
 *       when: { tribe|keyword|name|type|minCost|costEq|superEvolved },
 *       gate: { src: ... },                 // 【连击_3】、生命值≤12 这类门槛
 *       cost: { delta: -1 } | { set: 1, untilEndOfTurn: true },
 *       swapStats: true, attackBuff: 1, healthBuff: 0,
 *       grant: '毁灭',
 *     },
 *   }
 * 相位由触发点决定（onAllyActivate / onAllyEnter / onAllyLeave / onAllyEvolve /
 * onAllySuperEvolve / onEnemySuperEvolve / onEarthRite / onPlayCard / onTurnEnd）。
 *
 * 三条纪律：
 *   1. `when` 描述的是**事件里的那张卡**（进场者/进化者/离场者），不是手牌卡自己；
 *      拿不到入场者时 entrantMatches 一律判不匹配——漏算优于误算。
 *   2. 门槛走 gateSatisfied（与 op 的 gate 同一份实现），不另造条件词表。
 *   3. 只改手牌投影，不改场面：卡还没上场。
 *
 * @returns {number} 实际响应的手牌张数（供日志/探针核对）
 */
function applyHandPassives(g, ctx, ruleset, side, phase, payload = null) {
  const s = g.sides[side];
  const hand = ctx?.hands?.[side];
  if (!s || !Array.isArray(hand) || hand.length === 0) return 0;
  const entrant = payload?.entrant ?? null;
  const foe = g.sides[other(side)];
  let fired = 0;
  for (const hc of hand) {
    if (!hc || typeof hc !== 'object') continue;
    const ha = effectsOf(hc)?.handActive?.[phase];
    if (!ha || typeof ha !== 'object') continue;
    if (ha.when && !entrantMatches(ha.when, entrant, ruleset)) continue;
    if (ha.gate && !gateSatisfied(ha.gate, s, entrant, foe, ruleset, ctx)) continue;
    applyHandPassiveEffect(hc, ha);
    fired += 1;
  }
  return fired;}
/**
 * 兑现一条手牌被动。字段可叠加（「攻击力与生命值交换。本随从+1/+0」是两个动作）。
 */
function applyHandPassiveEffect(hc, ha) {
  // 「本随从的攻击力与生命值交换」：改的是手牌里这份数值投影，它之后被打出或
  // 召唤成随从时就带着改后的数值（单位靠 makeUnit 从手牌卡抄数值）。
  if (ha.swapStats === true) {
    const atk = Number(hc.attack) || 0;
    const hlt = Number(hc.health) || 0;
    hc.attack = hlt;
    hc.health = atk;
  }
  const ba = Number(ha.attackBuff ?? 0);
  const bh = Number(ha.healthBuff ?? 0);
  if (ba) hc.attack = (Number(hc.attack) || 0) + ba;
  if (bh) hc.health = (Number(hc.health) || 0) + bh;
  // 「使本卡牌的费用-1 / 变为1」。
  // 卡面没有「回合结束前」= **永久**减费，不记临时账；写了「回合结束前」才记基准，
  // 由 revertTempBuffs 在持有者自己的回合结束时还原（与 handCost op 同一条纪律）。
  const c = ha.cost;
  if (c && typeof c === 'object') {
    const now = Number(hc.cost) || 0;
    const permanent = c.untilEndOfTurn !== true;
    const setTo = Number(c.set);
    const delta = Number(c.delta);
    let next = null;
    if (Number.isFinite(setTo)) next = Math.max(0, setTo);
    else if (Number.isFinite(delta) && delta !== 0) next = Math.max(0, now + delta);
    if (next !== null && next !== now) {
      if (permanent) {
        // 手牌上已有临时基准时，永久那部分并进基准——否则回合结束会把永久减费一起退掉。
        if (hc.tempCostBase != null) {
          hc.tempCostBase = Math.max(0, hc.tempCostBase + (next - now));
        }
      } else if (hc.tempCostBase == null) {
        hc.tempCostBase = now;
      }
      hc.cost = next;
    }
  }
  // 「本随从获得【毁灭】/【疾驰】」：关键词落在手牌卡自己的 keywords 上，打出时由
  // grantsFor 翻成场面标记。必须**换成新数组**——手牌条目是卡库条目的浅拷贝，
  // push 进去会改到卡库里那个共享数组，整局所有同名卡跟着变。
  const kw = ha.grant;
  if (typeof kw === 'string' && kw) {
    const kws = Array.isArray(hc.keywords) ? hc.keywords : [];
    if (!kws.includes(kw)) hc.keywords = [...kws, kw];
  }}
/** 某个随从/护符进入战场：通知双方战场上的监听器。
 */
function fireUnitEnter(g, ctx, ruleset, side, entrant, extra = null) {
  // 自己这边：「自己的（其他）随从进入战场时」两种措辞都认。
  sweepWatchers(g, ctx, ruleset, side, 'onUnitEnter', ['allyOther', 'ally'], entrant, extra);
  // 对手那边：对手的监听器关心的是「对手的随从进入战场时」。
  sweepWatchers(g, ctx, ruleset, other(side), 'onUnitEnter', ['enemy'], entrant, extra);
  // 手牌里的被动（「自己的『天晶魔手』进入战场时，使本卡牌的费用-1」10634120 /
  // 「自己的原始费用为5或以上的随从进入战场时，…」10673310）在同一个时点响应。
  applyHandPassives(g, ctx, ruleset, side, 'onAllyEnter', { entrant });}
/**
 * 某个随从被**使用**（从手牌打出）：通知双方「自己使用随从时，…」的监听器。
 *
 * 与 onUnitEnter 的区别就是「使用」这两个字：召唤出来的、以及【瞬念召唤】进场的
 * 都不算，所以两个时点不能合并。只关心随从——法术走 onSpellCast，护符两者都不算。
 */
function firePlayMinion(g, ctx, ruleset, side, entrant) {
  sweepWatchers(g, ctx, ruleset, side, 'onPlayMinion', ['allyOther', 'ally'], entrant);
  sweepWatchers(g, ctx, ruleset, other(side), 'onPlayMinion', ['enemy'], entrant);
}

/**
 * 某个随从宣布攻击：通知双方战场上的监听器（纹章的「…攻击时，…」形态）。
 *
 * 与 onAttack 的自身结算分工：攻击者自己的「攻击时」已在 ATTACK 分支里先结算，
 * 这里只广播给别人——sweepWatchers 的 `w === entrant` 跳过保证了不会算两遍。
 */
function fireAttackWatchers(g, ctx, ruleset, side, attacker, attackLeader = null) {
  const extra = { attackLeader };
  sweepWatchers(g, ctx, ruleset, side, 'onAttack', ['allyOther', 'ally'], attacker, extra);
  // 「对手的拥有【疾驰】的随从攻击主战者时」（光之法则·龙敖）走的就是这一支。
  sweepWatchers(g, ctx, ruleset, other(side), 'onAttack', ['enemy'], attacker, extra);
}

/**
 * 结算【进化时】效果。
 *
 * 与入场曲走同一批底层函数（applyDamageOps + applySummonOps），差别只有两点：
 *   1. 取的是 effects.onEvolve 而不是 onPlay；
 *   2. 触发者是已经变形的场面单位，不是刚打出的卡。
 *
 * EVOLVE 动作通常不带 targetIndex，指向性效果因此走 expandEffects 的自动降级
 * （damage.js 的 pickTargets 挑最优目标）——这是有意的近似：把全部 50 张进化卡的
 * 选目标交给枚举层会乘上敌方场面大小，代价不成比例。
 *
 * 唯一的例外是 **transform 一族**：它没有降级路径（拿不到 chosenUnit 就整条不结算），
 * 所以枚举层会为它带上 targetIndex/targetZone，这里原样透传给 expandEffects。
 * 见 core/legality.js 的 evolveTransformZones。
 */
function resolveEvolveOps(g, side, unit, ruleset, ctx, phase = 'onEvolve', action = null) {
  // 目标由 EVOLVE 动作带进来：只有 transform 一族会带（见 core/legality.js 的
  // evolveTransformZones）。没带就是 null，各 op 按自己的老口径降级。
  const ops = expandEffects(effectsFor(unit.cardId), {
    phase,
    chosenTarget: action && Number.isInteger(action.targetIndex) ? action.targetIndex : null,
    chosenZone: action && typeof action.targetZone === 'string' ? action.targetZone : null,
    // 【进化时】重放入场曲的【模式】选择：虫风花进化可以选「回复自己 2 点能量点」。
    // 与入场曲同源（expandEffects 的 modeIndicesPicked），缺省 undefined 时仍取第 0 支。
    modeIndex: action && Number.isInteger(action.modeIndex) ? action.modeIndex : undefined,
    modeIndexes: action && Array.isArray(action.modeIndexes) ? action.modeIndexes : undefined,
  });
  if (ops.length === 0) return;

  const self = g.sides[side];
  const foe = g.sides[other(side)];

  const evoSpent = new Set();
  const bounced = [];
  const copied = [];
  // 「使自己的牌组中的…卡牌消失。对对手的所有随从分配X点伤害，X为消失的张数」：
  // X 是同一段能力**前半句的产物**，所以消失必须先于伤害结算。而整批牌库 op 排在
  // 本函数末尾（牌库是下一回合的资源，不该抢在召唤/抽牌前面）。折中是只预跑
  // vanishDeck 这一步——`only` 过滤器保证稍后那次不会把 deckBuff 再加一遍。
  const vanished = applyDeckOps(ctx.piles[side], ops, ruleset, {
    self, selfUnit: unit, foe, only: 'vanishDeck', spent: evoSpent,
  }).vanished ?? 0;
  const deaths = applyDamageOps(self, foe, ops, unit, ruleset, {
    bounced,
    copied,
    extras: { deckVanished: vanished },
    rng: ctx.rng,
    piles: deckPiles(ctx, side), handCards: handCards(ctx, side),
    ctx: { spent: evoSpent },
  });
  settleDeaths(g, side, deaths, ruleset, ctx);
  settleBounced(g, side, ruleset, ctx, bounced);
  // 进化时的「复制对手手牌」与入场曲同源：温泉度假猴的 onEvolve 就是
  // replayOnPlay，展开期会直接改读 effects.onPlay，走的就是这条路径。
  settleCopied(g, side, ruleset, ctx, copied);

  const added = applySummonOps(self, ops, ruleset, () => `${side}-${ctx.uidSeq++}`, {
    selfUnit: unit,
    foe,
    spent: evoSpent,
  });
  for (const u of added) {
    g.events.push({ kind: 'SUMMON', by: side, card: u.name, attack: u.attack, health: u.health });
  }
  // 进化/超进化时召唤出的随从同样触发「随从进入战场时」监听（如吉尔达利娅给召出的铁甲骑士赋突进、米乌触发创造物打3）
  for (const u of added) {
    if (u.cardType !== 'amulet') fireUnitEnter(g, ctx, ruleset, side, u);
  }
  // 「从手牌复制召唤」（新时代地理学者）：形态与 summonDeck 同族，都要读手牌/牌库内容，
  // 因此都只能在这里结算。排在内联召唤之后，与「先按卡面内联的召唤、再按条件召唤」一致。
  resolveSummonHandCopyOps(g, side, unit, ruleset, ctx, phase);

  // 进化时的检索与抽牌，理由同入场曲：卡是下一回合的资源，排在召唤之后。
  const morphed = [];
  const gained = applyToHandOps(ctx.hands[side], ops, ruleset, {
    self,
    selfUnit: unit,
    foe,
    rng: ctx.rng,
    transformed: morphed,
    spent: evoSpent,
  });
  for (const c of gained) g.events.push({ kind: 'TO_HAND', by: side, card: c.name, cost: c.cost });
  settleTransformed(g, side, morphed);
  // 进化时的「加入牌组 / 亡者同名加入手牌」：与入场曲同源，共用两个结算函数。
  // phase 必须显式传下去：琳库露的 deckAdd 挂在 onSuperEvolve 上，按默认 onPlay 展开会是空的。
  resolveDeckAddOps(g, side, unit, ruleset, ctx, undefined, undefined, phase);
  resolveFromDestroyedOps(g, side, unit, ruleset, ctx, undefined, undefined, phase);
  resolveUndeadReturnOps(g, side, unit, ruleset, ctx, undefined, undefined, phase);
  const dr = applyDrawOps(ctx.piles[side], ctx.hands[side], ops, ruleset, (c) => toHandCard(c, ruleset), { self, selfUnit: unit, foe, spent: evoSpent });
  if (dr.drawn > 0) g.events.push({ kind: 'DRAW', by: side, count: dr.drawn });
  if (dr.fatigue > 0) applyFatigue(g, side, dr.fatigue);
  applyDeckOps(ctx.piles[side], ops, ruleset, { self, selfUnit: unit, foe, spent: evoSpent });
  g.events.push({
    kind: phase === 'onSuperEvolve' ? 'SUPER_EVOLVE_EFFECT' : 'EVOLVE_EFFECT',
    by: side,
    unit: unit.name,  });
  checkOver(g);}
/**
 * 把一个动作作用到指定一方身上。这是真状态变更，不是摘要。
 *
 * 刻意不做的事：不结算任何 decisionOnly 关键词；不校验「这个动作是否在候选表里」
 * （那是 loop 的职责）；对手当前 PP 只按可观察花费维护。
 *
 * @returns {{ok: boolean, note?: string}}
 */
/**
 * 动作收口的薄包装。
 *
 * 只多做一件事：「自己发动【土之秘术】时，使本卡牌的费用-1」（10731310 召唤仆从 /
 * 10733310 饕餮魔咒）的手牌被动。土之秘术的消耗点在 core（dynamic.js 的
 * consumeEarthSigil），一次动作里可能被多段效果各消耗一次，而结算入口有十几处
 * （入场曲/攻击/谢幕曲/进化/启动…），逐个加必然漏。core 做法只有一条：
 * 把发动次数记在 player.earthRiteFired 上，这里在动作收口比对差值补发被动。
 */
function applyToSide(g, side, action, ruleset, ctx) {
  const beforeMe = Number(g.sides.me?.earthRiteFired) || 0;
  const beforeOp = Number(g.sides.opponent?.earthRiteFired) || 0;
  const r = applyToSideCore(g, side, action, ruleset, ctx);
  const afterMe = Number(g.sides.me?.earthRiteFired) || 0;
  const afterOp = Number(g.sides.opponent?.earthRiteFired) || 0;
  for (let i = 0; i < afterMe - beforeMe; i += 1) {
    applyHandPassives(g, ctx, ruleset, 'me', 'onEarthRite');
  }
  for (let i = 0; i < afterOp - beforeOp; i += 1) {
    applyHandPassives(g, ctx, ruleset, 'opponent', 'onEarthRite');
  }
  return r;}function applyToSideCore(g, side, action, ruleset, ctx) {
  const self = g.sides[side];
  const foe = g.sides[other(side)];
  const hand = ctx.hands[side];
  switch (action?.type) {
    case 'PLAY_CARD': {
      // 一次打出 = 一批：随机择签与门槛记账都在这里换新，之后所有结算段共用。
      // 不换新的话，「随机发动2个」会跨卡片沿用上一次的抽签结果（等于变成固定分支）。
      ctx.pickBook = new Map();
      ctx.pickSpent = new Set();
      const card = hand[action.handIndex];
      if (!card) return { ok: false, note: 'hand_index_out_of_range' };
      // 【激奏_N】/【结晶_N】：这次打出走哪个模式。缺省 normal，旧动作形状不变。
      const playMode = action.playMode ?? 'normal';
      // 折成「这次实际生效的卡」：类型与 effects 都换成该模式的定义。
      // 与 core/legality.js 共用 dynamic.playAsCard——两处各写一套的话，
      // 合法性按激奏算、真实结算按本体算，评分依据与对局结果直接对不上账。
      const asCard = playAsCard(card, playMode);
      if (playMode !== 'normal' && asCard === card) {
        return { ok: false, note: 'invalid_play_mode' };
      }
      // 有效费用：【魔力增幅时】能把费用一路降到 0，卡面数字不可信。
      // 【爆能强化_N】：PP 够时**强制**改付 N，与卡面费用和减费都无关（所以放在
      // 扣费前判定，读到的必须是「此前」的 PP）。付不付得起也按**实付**判：
      // 卡面 12 费、爆能 8 费而手上只有 8 PP 时，这张牌是打得出去的。
      // 「自己的随从的【爆能强化】不会发动」：不发动就不必付 N，按普通费用打出。
      // 只对随从生效——法术的爆能强化不是入场曲。
      // 激奏/结晶是互斥的另一条用法，不是强化，所以它们不与爆能强化叠加。
      const statics = emblemStatics(self);
      const muteFollower = asCard.type === 'follower';
      const noEnhance = muteFollower && statics.has('suppressEnhance');
      const enhanced = playMode === 'normal' && !noEnhance ? (activeEnhanceCost(card, self) || false) : false;
      const pm = playModesOf(card, self, ruleset).find((m) => m.mode === playMode);
      const pay = noEnhance && playMode === 'normal'
        ? effectiveCost(card, self, ruleset)
        : (pm ? pm.cost : playCost(card, self, ruleset));
      if (pay > self.resource) return { ok: false, note: 'not_enough_resource' };
      // 场地格是随从与护符共享的：护符留在场上占格，否则【启动】/倒计数类护符
      // 打完就消失，整类卡牌在引擎里等于不存在。
      // 判的是**这个模式的落场类型**：结晶落的是护符，场地满时它同样打不出去，
      // 而激奏落的是法术，不占格。
      const onField = self.board.length + (self.amulets?.length ?? 0);
      if ((asCard.type === 'follower' || asCard.type === 'amulet') && onField >= ruleset.boardMax) {
        return { ok: false, note: 'board_full' };
      }
      payResource(self, pay, ruleset);
      hand.splice(action.handIndex, 1);
      // 【连击】等 PLAY_CARD 计数器在**建单位之前**累加：本卡自身算 1 张。
      // 卡面是「本回合中已打出的卡牌数量」，打出第 3 张时读到的连击就是 3，
      // 【连击_3】照常触发（用户裁定）。此前把累加排在全部效果结算之后、并在
      // ruleset 里把措辞解释成「此前已打出的数量」，等于要求 payoff 卡排到第 4 张，
      // 与真实规则相反——那是 bug，不是设计。
      //
      // 为什么必须早到**建单位之前**而不仅是「入场曲之前」：
      // 「X 为自己的【连击】」这类形状是在 makeUnit → projectUnit 里**一次算定**的
      // （例：屠戮破魔虫 10113140 的【入场曲】本随从+X/+0）。排在 makeUnit 之后，
      // 单位身材就永远读到打出前的连击，少 1 点。实测（tmp_attack_probe.mjs）：
      // combo 0→1 时攻击力是 0，应为 1。
      //   · 手牌已 splice，spellboost 的 bumpHandCounters 遍历**打完后的手牌**，
      //     本卡不会给自己 +1；
      //   · 入场曲里检索/抽牌进手的新卡仍排在这次累加之后，不会被本卡计入增幅；
      //   · 入场曲被抑制（【入场曲】不会发动）时也照常累加——「使用了一张卡」发生了。
      // 记 asCard：激奏/结晶改变的是**这张卡这一次的类别**（法术/护符），「使用法术时」
      // 这类计数若仍按本体从者记，就与真实规则相反。
      // withOwnHand：inc.to==='hand' 的计数（【魔力增幅】）落在**每张手牌实体各自**的
      // counters 上，而手牌挂在 ctx.hands、不在 side 上。不挂上去，bumpHandCounters 会
      // 遍历到 undefined 而**静默不累加**，「本卡的增幅次数」永远为 0——不报错，只是 X 恒为 0。
      withOwnHand(self, ctx.hands[side], () =>
        bumpCounters(self, 'PLAY_CARD', asCard, ruleset),
      );
      let selfUnit = null;
      if (asCard.type === 'follower') {
        // 传 self：细剑的「【入场曲】【连击_3】本随从获得【疾驰】」要按此刻的
        // 连击数现算（bumpCounters 已在上面执行，combo 含本张牌）。
        const grants = grantsFor(card, ruleset, self);
        // 召唤失调：只有当回合就有突进标记的才立刻能动
        selfUnit = makeUnit(card, ruleset, `${side}-${ctx.uidSeq++}`, grants.includes('rush'), self);
        // makeUnit 内部又以无 player 上下文重算了一次 grants（按「漏算优于误算」
        // 保守处理，条件关键词一律不授），这里用带上下文的版本覆盖回来，
        // 否则单位上场后 grants 里缺 rush，后面的监听句/评分都读不到。
        selfUnit.grants = grants;
        // 「若本随从已与卡牌【融合】」（超进化时的条件句）：融合次数记在手牌卡上
        // （legality 的 FUSION 分支），入场时抄成单位实例的 fusedCount，
        // so 门槛 gate src:'sourceFused' 只读场面即可，不必反查手牌。
        if (Number(card.fused) > 0) selfUnit.fusedCount = Number(card.fused);
        // 融合**种类**数：X 的一种来源（「X为与本卡牌【融合】的种类」）。
        // 与 fusedCount 是两件事——同一种财宝融两张是 2 张、1 种。
        if (Array.isArray(card.fusedKinds) && card.fusedKinds.length > 0) {
          selfUnit.fusedKindCount = card.fusedKinds.length;
        }
        self.board.push(selfUnit);
        // 【协作】= 随从登场的次数，打出的当然算。召唤/亡者召还/瞬念召唤的落点在
        // core/summon.js 里，同一个 UNIT_ENTER 事件；漏一处就会低估协作。
        bumpCounters(self, 'UNIT_ENTER', selfUnit, ruleset);
      } else if (asCard.type === 'amulet') {
        // 护符单独放一个区：不能被攻击、不能被选为随从效果的目标，也不参与进化。
        // 混进 board 会让所有「攻击第 N 个随从」的索引语义被护符污染。
        const aug = makeUnit(card, ruleset, `${side}-${ctx.uidSeq++}`, false, self);
        aug.cardType = 'amulet';
        aug.canAttack = false;
        // 结晶护符是**由随从卡变来的**，makeUnit 会把本体攻击力/血量抄过来，
        // 而护符没有攻击力。不清零，评分里的场面攻击力就会凭空多出本体的数值。
        if (playMode !== 'normal') {
          aug.attack = 0;
          aug.health = 1;
          aug.maxHealth = 1;
          // 结晶护符的效果是它自己的一份定义（吟唱/谢幕曲/启动），与本体随从无关。
          // 直接挂在单位上：effectsOf 优先读 .effects，比登记 cardId 表更安全
          // ——cardId 仍是本体的随从 id，登记进去会污染之后对同一 id 的查询。
          aug.effects = effectsOf(asCard);
        }
        // 【吟唱_N】：倒计数在**自己回合开始时**递减（见 tickCountdowns），不是结束时。
        // 归零即破坏。N 由卡库给出，引擎不认识「吟唱」这个词。
        // 没有这个字段的护符是永久的，不受影响。
        // 结晶的吟唱写在 crystallize.amulet.countdown 里，所以读 asCard。
        const cdv = Number(effectsOf(asCard)?.countdown);
        if (Number.isFinite(cdv) && cdv > 0) aug.countdown = cdv;
        // 【土之印】护符自带 1 个堆叠（stack=1）。只占一格场地，
        // 「土之印+N」把 N 加到这张护符上而不是再铺 N 张（见 core/dynamic.js）。
        initEarthSigil(aug, ruleset);
        if (!self.amulets) self.amulets = [];
        self.amulets.push(aug);
        // 护符也是「入场者」：它的入场曲里凡是以「自己 / 其他卡牌」为参照的句式
        // （破坏的荒野「1张**其他**卡牌」、崇高的天书「自己的1张其他护符」）都必须
        // 能认出这张护符本身，否则「其他」会退化成「包括自己」，卡一打出就自毁。
        // selfUnit 只在这段结算里有意义，之后随从专属的分支都另有 type 判定。
        selfUnit = aug;
      }

      // 手牌投影在此刻同步一次：打出本卡后手牌已经变了，而入场曲里的条件句
      // （「若自己的手牌中的法术的张数为2张或以上」）读的是**打完之后**的手牌。
      // 只同步投影数字，卡名与身份仍留在 ctx.hands——与 settleTimingPhase 同一口径。
      syncHandProjection(self, hand);
      // 牌库同理：「若自己的牌组中没有重复卡牌」读的是**打完之后**的牌库（抽牌已发生）。
      syncDeckProjection(self, ctx.piles[side]);

      // 入场曲的伤害类效果。计数器已在上一段累加完毕，所以这里读到的是**含本卡**的值。
      // 「自己的随从的【入场曲】不会发动」时整段跳过：入场曲是**一组**结算点
      // （伤害/召唤/检索/抽牌…），只堵其中一个等于没堵，所以用同一个开关包住。
      const noOnPlay = muteFollower && statics.has('suppressOnPlay');
      // 入场曲结算前的纹章快照：愚者（10534110）的纹章由**本卡入场曲**授予，而
      // fireUnitEnter 在入场曲之后才广播。不把入场前的集合传下去，第 1 张愚者就会
      // 打掉自己刚授予的纹章那 2 点上限（20-2N），与官方时序 20-2(N-1) 相反。
      const emblemsBeforeOnPlay = new Set(self.emblems ?? []);
      // 【连击】等 PLAY_CARD 计数器已在**建单位之前**累加（见上面 hand.splice 之后的块），
      // 所以入场曲这里读到的已经是**含本卡**的值。
      if (!noOnPlay) {
        // 「使自己的所有手牌返回牌组。抽取X张…」：入场曲里唯一会整手重写的一段，
        // 必须排在伤害段之前——卡面顺序就是「先返回并抽牌，之后再按手牌判伤害」，
        // 后面几段的门槛读的是**新**手牌（该函数在末尾自己重算手牌/牌库投影）。
        withOwnHand(self, ctx.hands[side], () =>
          resolveReturnHandOps(
            g, side, asCard, ruleset, ctx, modeSelOf(action), enhanced,
            // 与 extractAndCallSummonHandCopy 同一条偏移规则：`targetHandIndex` 记的是
            // **打出前**的手牌下标，而打出的那张已在上面 splice 掉，
            // 比它大的下标都要往前挪一格。少了这一步会静默指错一张牌。
            Number.isInteger(action.targetHandIndex)
              ? (action.targetHandIndex > action.handIndex
                ? action.targetHandIndex - 1
                : action.targetHandIndex)
              : undefined,
          ),
        );

        // 手牌只在**这一瞬间**挂到 self 上：同一条通道还负责「使自己的手牌中的
        // 所有梦魇·卡牌的费用-2」（op=handCost），而 side 上刻意不挂手牌
        // （见 withOwnHand 的隐藏信息说明）。挂-结算-立刻删，别留到后面几个
        // resolve* 里——那会让本回合后续结算误把手牌当成可读信息。
        withOwnHand(self, ctx.hands[side], () =>
          resolveDamageOps(
            g,
            side,
            asCard,
            ruleset,
            ctx,
            selfUnit,
            action.targetIndex,
            modeSelOf(action),
            enhanced,
            action.targetZone,
          ),
        );

        // 入场曲的召唤类效果。同源：core/summon.js。顺序固定「先伤害后召唤」。
        resolveSummonOps(g, side, asCard, ruleset, ctx, modeSelOf(action), enhanced, selfUnit);
        // 「从牌组随机召唤」需要牌库内容，只能在 adapter 里结算。
        resolveSummonDeckOps(g, side, asCard, ruleset, ctx, modeSelOf(action), enhanced);
        // 【亡者召还_N】需要死亡名册，同样只有 adapter 有；与召唤同阶段。
        resolveUndeadReturnOps(g, side, asCard, ruleset, ctx, modeSelOf(action), enhanced);
        // 「召唤随机N种与被破坏的护符同名的护符」：同样读名册，但落点是护符区。
        resolveSummonAmuletByRosterOps(g, side, asCard, ruleset, ctx, modeSelOf(action), enhanced);
        // 「选择自己的手牌中的1张…，召唤对应数量的复制随从」（精神武艺·迦尔拉）：
        // 与上面几条同族，都要读手牌内容，因此只能在 adapter 结算。此前只在
        // resolveEvolveOps 里接过这条 op，入场曲上写了就是**静默的哑弹**
        // （expandEffects 会照常给出 op，但没人消费它）。
        resolveSummonHandCopyOps(
          g, side, selfUnit ?? asCard, ruleset, ctx, 'onPlay',
          // 挑哪一张手牌是动作携带的选择，但 `targetHandIndex` 记的是**打出前**的
          // 手牌下标，而打出的那张已在上面 splice 掉——比它大的下标都要往前挪一格。
          // 少了这一步，「挑手牌右边那张」会静默指向左边那张，而且不报错。
          Number.isInteger(action.targetHandIndex)
            ? (action.targetHandIndex > action.handIndex
              ? action.targetHandIndex - 1
              : action.targetHandIndex)
            : undefined,
        );
      }

      // 注：PLAY_CARD 计数器已在入场曲之前累加（见上），这里不再重复累加。
      // 检索/抽牌仍排在它之后：进手牌的卡是下一回合的资源，不能回头给本回合的连击/增幅凑数。
      if (!noOnPlay) {
        resolveToHandOps(g, side, asCard, ruleset, ctx, modeSelOf(action), enhanced, selfUnit);
        resolveDeckAddOps(g, side, asCard, ruleset, ctx, modeSelOf(action), enhanced);
        resolveFromDestroyedOps(g, side, asCard, ruleset, ctx, modeSelOf(action), enhanced);

        // 抽牌同样排在计数器之后（同一条理由），且放在检索之后：卡面文字里
        // 「抽取N张」通常写在「加入手牌」之后，结算顺序照抄。
        resolveDrawOps(g, side, asCard, ruleset, ctx, modeSelOf(action), enhanced);
        // 改牌库身材同样排在抽牌之后（同一条理由）。
        resolveDeckOps(g, side, asCard, ruleset, ctx, modeSelOf(action), enhanced);
      }

      // 监听器广播放在最后：本卡自己的入场曲先结算完，其他卡的「进入战场时」再反应。
      // 入场曲已经把本卡打死（自毁代价）时就不再广播——它没能真正站上场。
      // 只认**随从**：卡面写的是「随从进入战场时」，护符不在此列。
      // 判 asCard：激奏是当法术用的，本体根本没有「进入战场」这回事。
      if (asCard.type === 'follower' && selfUnit && selfUnit.health > 0) {
        fireUnitEnter(g, ctx, ruleset, side, selfUnit, { onlyEmblems: emblemsBeforeOnPlay });
        // 「自己使用随从时」是另一个时点：召唤与【瞬念召唤】都不算「使用」。
        firePlayMinion(g, ctx, ruleset, side, selfUnit);
      }
      // 「自己使用法术时」：只有法术卡算，随从/护符不算。
      // 把这张卡本身当作入场者传下去，监听器才有东西可判（如「玛纳利亚·法术」）。
      // 激奏正是「作为法术使用」，所以它同样会触发——用 asCard 判才判得对。
      if (asCard.type === 'spell') {
        sweepWatchers(g, ctx, ruleset, side, 'onSpellCast', ['ally'], card);
      }
      // 「自己通过【爆能强化】使用卡牌时，…」：条件只取决于**这一手有没有走爆能强化**，
      // 与用了随从还是法术无关，所以单列一个时点。
      if (enhanced) {
        sweepWatchers(g, ctx, ruleset, side, 'onEnhanceUse', ['ally'], card);
      }

      // 事件里记**实付**费用：爆能强化时它才是这一手真正花掉的 PP，
      // 记成卡面费用会让存档回放和日志对不上账。
      // playMode 只在走激奏/结晶时出现，日志里一眼能看出这一手是哪种用法。
      g.events.push({
        kind: 'PLAY_CARD',
        by: side,
        card: card.name,
        cost: pay,
        enhanced,
        ...(playMode === 'normal' ? {} : { playMode }),
      });
      if (side === 'opponent') g.playedByOpponent.push(card.name);
      // 手牌被动：「自己使用卡牌时，使本卡牌的费用-1（回合结束前）」（10914120
      // 香风的变貌·飞燕）。放在本卡**已经离手**之后，所以它改的是剩下那些手牌；
      // 「自己使用卡牌时」不排除本卡自己，但本卡此刻已不在手上，自然不会响应自己。
      applyHandPassives(g, ctx, ruleset, side, 'onPlayCard', { entrant: selfUnit });
      // 「自己使用其他卡牌时，若战场上有原始费用为X的其他卡牌，则本护符的倒计数-1」
      // （10503210 大遊戯世界）。在本卡**入场之后**扫场，这样才能看到它带进来的场面变化，
      // 同时把刚入场的它自己（selfUnit）显式排除——卡面第二句的「其他卡牌」不含
      // 「使用的卡牌」本身，否则打出一张同费随从就等于自匹配、等于白送一次减计数。
      applyOwnCardPlayedCountdown(g, ctx, ruleset, side, card, selfUnit);
      return { ok: true };
    }
    case 'ATTACK': {
      const a = self.board[action.attackerIndex];
      if (!a) return { ok: false, note: 'attacker_missing' };
      if (!a.canAttack || a.attack <= 0) return { ok: false, note: 'cannot_attack' };
      // 攻击限制状态两维皆封时任何目标都不合法（与 legality.attackableIndices 同一条）。
      // 只封一维的情况不在这里拦：随从目标由下面 LEADER 之外的分支判「不能攻击随从」，
      // 主战者目标由 canHitLeader 里的 leader 维判。
      if (cannotAttackAtAll(a)) return { ok: false, note: 'cannot_attack_by_effect' };
      if (action.targetKind === 'LEADER') {
        // 【无视守护】必须在这里也豁免：legality.leaderIsOpen 已经放过，
        // 结算层再挡一次就是两个引擎的合法集分叉——枚举给得出、结算拒掉，
        // 表现为「合法动作被执行层拒绝」，在自对弈里会被算成一次无谓的失败。
        if (!hasGrant(a, 'ignoreGuard') && foe.board.some((u) => hasGrant(u, 'guard') && !hasGrant(u, 'stealth'))) {
          return { ok: false, note: 'guard_blocks_leader' };
        }
        if (!canHitLeader(a)) return { ok: false, note: 'rush_cannot_hit_leader' };
        // 【攻击时】先于战斗伤害结算。打主战者时「交战对手」就是对方主战者。
        const atkOps = expandEffects(effectsFor(a.cardId), { phase: 'onAttack' });
        if (atkOps.length > 0) {
          const deaths = applyDamageOps(self, foe, atkOps, a, ruleset, { attackTarget: null, attackLeader: true });
          settleDeaths(g, side, deaths, ruleset, ctx);
        }
        // 监听器（纹章）的「…攻击时，…」在这里反应，同样先于战斗伤害。
        fireAttackWatchers(g, ctx, ruleset, side, a, true);
        // 战斗伤害也走 hurtLeader：主战者身上可能挂着「受到的伤害+N」
        // （10474120），只让效果伤害吃加伤、普通攻击不吃，就是算错斩杀线。
        const dealt = hurtLeader(foe, a.attack);
        // 【虹吸】：造成攻击伤害时我方主战者回等量生命（打主战者同样有效）。
        // 回的是**实际造成的伤害**，不是面板攻击力：加了伤就多回那一点。
        if (hasGrant(a, 'drain')) {
          // 主战者回血封顶（与 damage.js 的 applyHealOp 同口径）。
          const cap = Math.max(Number(self.maxHealth ?? ruleset?.leaderHealth ?? 20), self.health);
          self.health = Math.min(self.health + dealt, cap);
        }
        // 「自己的随从在自己的上一回合中攻击过主战者」这类门槛判的是**上一回合**的
        // 进攻记录。这里只记本回合（语义标记，一次即成立）；回合切换时由 END_TURN
        // 把它物化成 attackedLeaderLastTurn 供下一回合的结算读。
        self.attackedLeaderThisTurn = true;
        // 与上面那条的区别：这一条是「本回合有随从进行过攻击」，随从互殴也算。
        // 纹章的「若本回合中自己的随从没有进行过攻击」判的是后者。
        self.attackedThisTurn = true;
        g.events.push({ kind: 'ATTACK', by: side, attacker: a.name, target: 'LEADER', damage: dealt });
      } else {
        // 攻击限制状态封住「随从」这一维（「无法攻击随从」）：随从目标整体不合法。
        if (!attackPolicyOf(a).followers) return { ok: false, note: 'cannot_attack_follower_by_effect' };
        const d = foe.board[action.targetIndex];
        if (!d) return { ok: false, note: 'target_missing' };
        // 同 LEADER 分支：带【无视守护】的攻击者不受「必须先打守卫」约束，
        // 威慑/潜行仍不可主动指定（与 legality.attackableIndices 第二条同口径）。
        const guards = hasGrant(a, 'ignoreGuard')
          ? []
          : foe.board.filter((u) => hasGrant(u, 'guard') && !hasGrant(u, 'stealth'));
        if (guards.length > 0 && !hasGrant(d, 'guard')) return { ok: false, note: 'must_attack_guard' };
        if (hasGrant(d, 'ward') || hasGrant(d, 'stealth')) return { ok: false, note: 'target_untargetable' };
        const atkOps = expandEffects(effectsFor(a.cardId), { phase: 'onAttack' });
        if (atkOps.length > 0) {
          const deaths = applyDamageOps(self, foe, atkOps, a, ruleset, { attackTarget: d, attackLeader: false });
          settleDeaths(g, side, deaths, ruleset, ctx);
        }
        // 监听器（纹章）的「…攻击时，…」：打随从同样广播，与攻击目标无关——
        // 卡面写的是「攻击时」，不是「攻击随从时」。
        fireAttackWatchers(g, ctx, ruleset, side, a, false);
        // 【交战时】：独立时点，只在随从对随从的战斗中发动（打主战者不发动）。
        // 双方各自的能力都发动，攻击方先结算，attackTarget 指向持有者的交战对手。
        const clashSelfOps = expandEffects(effectsFor(a.cardId), { phase: 'onClash' });
        const clashFoeOps = expandEffects(effectsFor(d.cardId), { phase: 'onClash' });
        if (clashSelfOps.length > 0) {
          const deaths = applyDamageOps(self, foe, clashSelfOps, a, ruleset, { attackTarget: d, attackLeader: false });
          settleDeaths(g, side, deaths, ruleset, ctx);
        }
        // 攻击方已离场时战斗不复存在，守方的交战时能力不再发动。
        if (clashFoeOps.length > 0 && foe.board.includes(d) && d.health > 0 && a.health > 0) {
          const deaths = applyDamageOps(foe, self, clashFoeOps, d, ruleset, { attackTarget: a, attackLeader: false });
          settleDeaths(g, other(side), deaths, ruleset, ctx);
        }
        // 攻击时/交战时能力可能先把某一方打死：战斗伤害整笔不发生。
        // 攻击者照样算「本回合已攻击过」——这是规则，不是遗漏。
        // 所以标记放在早退判断之前：这个分支也会 return，但打得过招就是打得过招。
        self.attackedThisTurn = true;
        if (!foe.board.includes(d) || d.health <= 0 || !self.board.includes(a) || a.health <= 0) {
          const still0 = self.board.find((u) => u.uid === a.uid);
          if (still0) {
            spendAttack(still0);
            if (hasGrant(still0, 'stealth')) still0.grants = still0.grants.filter((x) => x !== 'stealth');
          }
          checkOver(g);
          return { ok: true };
        }
        const dmgToDefender = a.attack;
        const dmgToAttacker = d.attack;
        // 屏障有没有挡下这一击必须在结算前取：damageUnit 会把 barrier 从 grants 里摘掉。
        const barrierBlocked = hasGrant(d, 'barrier');
        const attackerBarrier = hasGrant(a, 'barrier');
        let defenderDied = damageUnit(d, dmgToDefender);
        damageUnit(a, dmgToAttacker);
        // 普通攻击不走 applyDamageOps，所以「受到伤害」的原料要在这里补：
        // 被屏障全免的那一边不算受伤（与 core 的判据一致）。
        const clashDamaged = [];
        if (!barrierBlocked && dmgToDefender > 0) clashDamaged.push(d);
        if (!attackerBarrier && dmgToAttacker > 0) clashDamaged.push(a);
        // 【虹吸】：按攻击力全额回血（过量伤害也算）。屏障抵消=没造成伤害，不回。
        if (hasGrant(a, 'drain') && !barrierBlocked) {
          const cap = Math.max(Number(self.maxHealth ?? ruleset?.leaderHealth ?? 20), self.health);
          self.health = Math.min(self.health + a.attack, cap);
        }
        // 【毁灭】：交战中造成攻击伤害后无视数值直接破坏对方随从；攻击者已阵亡也结算。
        // 必须在收集尸体之前判定，且此时 d 仍在数组里。
        if (!defenderDied && (hasGrant(a, 'destroy') || hasGrant(a, 'bane')) && !hasGrant(d, 'immuneDestroy')) {
          d.health = 0;
          defenderDied = true;
        }
        // 守方反击触发【毁灭/必杀】同样直接破坏攻击方随从（被屏障或免破坏挡住时例外）
        if (a.health > 0 && dmgToAttacker > 0 && !attackerBarrier && (hasGrant(d, 'destroy') || hasGrant(d, 'bane')) && !hasGrant(a, 'immuneDestroy')) {
          a.health = 0;
        }
        // 【超进化】攻击敌方随从而**将其破坏**时，给予敌方主战者 1 点伤害。
        // 判据是「这一击真的破坏了守方」——屏障全免、守方没死都不算；
        // 必杀（【毁灭】）造成的破坏同样算，因为卡面说的是「破坏时」。
        // 走 hurtLeader 而不是直接减血：主战者侧加伤要一并算进去。
        if (SUPER_EVOLVE_ATTACK_DAMAGE && defenderDied && a.superEvolved) hurtLeader(foe, 1);
        g.events.push({
          kind: 'ATTACK', by: side, attacker: a.name, target: d.name,
          damage: dmgToDefender, retaliation: dmgToAttacker, defenderDied,        });
        // 先把尸体从场面摘掉，再统一记墓地 + 触发【谢幕曲】：谢幕曲结算时
        // 「自己的随从」不该再包含刚死的那一个，否则它的召唤/增益会作用到自己身上。
        const deadFoe = foe.board.filter((u) => u.health <= 0);
        const deadSelf = self.board.filter((u) => u.health <= 0);
        foe.board = foe.board.filter((u) => u.health > 0);
        self.board = self.board.filter((u) => u.health > 0);
        settleDeaths(g, side, { foeDeaths: deadFoe, selfDeaths: deadSelf, damaged: clashDamaged }, ruleset, ctx);
      }
      // 攻击后的状态：无论死没死都要落到「本回合已攻击过」
      const still = self.board.find((u) => u.uid === a.uid);
      if (still) {
        spendAttack(still);
        if (hasGrant(still, 'stealth')) {
          still.grants = still.grants.filter((x) => x !== 'stealth');
 // 攻击后解除潜行
        }
      }
      checkOver(g);
      return { ok: true };
    }

    case 'EVOLVE': {
      const u = self.board[action.attackerIndex];
      if (!u) return { ok: false, note: 'unit_missing' };
      if (u.evolved) return { ok: false, note: 'already_evolved' };
      if (self.evolvedThisTurn) return { ok: false, note: 'already_evolved_this_turn' };
      const evo = ruleset.evolution;
      if (!evo) return { ok: false, note: 'ruleset_has_no_evolution' };
      const seat = g.seat[side];
      const turnNo = g.turnBySide[side];
      const superMode = action.mode === 'super';
      const spec = superMode ? evo.superEvolve : evo.evolve;
      if (!spec) return { ok: false, note: 'mode_not_in_ruleset' };
      if (turnNo < (spec.fromTurn?.[seat] ?? Infinity)) return { ok: false, note: 'evolution_not_open' };
      const pool = superMode ? 'sepRemaining' : 'epRemaining';
      if ((self[pool] ?? 0) <= 0) return { ok: false, note: 'no_evolution_point' };

      self[pool] -= 1;
      u.attack += spec.atk ?? 0;
      u.maxHealth += spec.life ?? 0;
      u.health += spec.life ?? 0;
      u.evolved = true;
      // 超进化要留独立标记：「为超进化后的随从」「超进化后的随从」这类条件句
      // 与普通进化不是一回事，只靠 evolved 无法区分。
      if (superMode) {
        u.superEvolved = true;
        // 【超进化当回合免伤 + 免破坏】：规则上超进化随从在自己这回合**不会受伤、也不会
        // 被破坏**。两个标记一起挂 tempGrants，由 resolveTurnEnd 的 revertTempBuffs 在
        // 持有者回合结束时统一清空（时限只有「回合结束前」这一种粒度）：
        //   - immuneDamage  ← 伤害；判定收口在 core/damage.js 的 damageUnit；
        //   - immuneDestroy ← 破坏（含必杀/【毁灭】）；判定收口在 applyDestroyOp 与攻击结算。
        u.tempGrants = SUPER_EVOLVE_IMMUNE
          ? [...(u.tempGrants ?? []), 'immuneDamage', 'immuneDestroy']
          : (u.tempGrants ?? []);
      }
      self.evolvedThisTurn = true;
      // ruleset 里写的是关键词名，经 grantsOf 翻成场面标记再落到单位上
      const marks = (spec.grants ?? []).flatMap((n) => ruleset.grantsOf(n) ?? [n]);
      // 【突进】是**当回合**的时限授予：进化这一回合能行动但打不了主战者，到自己回合
      // 结束时失效，下回合恢复正常（可以打脸）。
      // 不能写进永久的 `grants`——canHitLeader 的判据是 hasGrant(u,'rush')，
      // 写进 grants 会让主动进化过的随从**永久**打不了脸。而且它还会与
      // core/damage.js evolveByEffect（走 tempGrants）口径不一致：
      // 同样是进化，效果进化出来的能打脸、手动进化的永远不能。
      // 到期由本函数末尾（resolveTurnEnd）的 revertTempBuffs 统一回收。
      // 已回退到 grants：现行 V 表（data/phi-learned-d130-pw.json）是在「永久 rush」
      // 的旧语义下训练的，改成 tempGrants 虽符合真实规则，却使 V 表与引擎失配，
      // 实测 r12mixAT0 75.43 → 52.77（heur 臂 44.60 → 44.33 不变，见 tmp_heur_temp.log）。
      // 要修这条 fidelity bug，必须同时重训 V 表。
      u.grants = [...new Set([...u.grants, ...marks])];
      if (marks.includes('rush')) u.canAttack = !u.hasAttackedThisTurn;
      // 【进化时】效果：与入场曲同源（core/damage.js + core/summon.js）。
      // 必须在 bumpCounters 之前——效果读到的计数器要是「进化前」的值。
      // 超进化是独立的第二个时点：两张卡面分别写「进化时」「超进化时」，
      // 超进化只结算前者会漏掉一半（超进化的重头戏恰好在后者）。
      // 但「【超进化时】改为X」是**替换**而非追加，所以相位列表由
      // core/effects.js 的 evolutionPhases 统一给出，不在这里写死。
      // 手牌同样只在这一瞬间挂上：进化时效果里的「使自己的所有手牌发动N次
      // 魔力增幅」落在**每张手牌实体各自**的 counters 上，与打牌时同一条通道
      // （见 withOwnHand 与 PLAY_CARD 的 bumpCounters 说明）。
      withOwnHand(self, ctx.hands[side], () => {
        for (const phase of evolutionPhases(effectsFor(u.cardId), action.mode)) {
          resolveEvolveOps(g, side, u, ruleset, ctx, phase, action);
        }
        // 进化次数是【奥义】【解放奥义】的门槛计数。
        bumpCounters(self, 'EVOLVE', null, ruleset);
      });
      g.events.push({ kind: 'EVOLVE', by: side, unit: u.name, mode: action.mode ?? 'normal' });
      // 手牌被动：「自己的随从（超）进化时，使本卡牌的费用-1」（10212120 妖精击剑士 /
      // 10241110 庇护的智龙 / 10721110 曲行工兵 / 10862120 深渊探究者·维切 /
      // 10612310 向女王献花）。「自己的随从进化时」**也涵盖超进化**，所以普通进化与
      // 超进化都广播 onAllyEvolve；只有写了「超进化时」的那几张多拿一个 onAllySuperEvolve。
      applyHandPassives(g, ctx, ruleset, side, 'onAllyEvolve', { entrant: u });
      if (superMode) {
        applyHandPassives(g, ctx, ruleset, side, 'onAllySuperEvolve', { entrant: u });
        // 反方向：「对手的随从超进化时，本随从获得【疾驰】」（10302110 / 10303110）。
        // 监听者住在**另一方**的手牌里，所以要拿 other(side) 去扫。
        applyHandPassives(g, ctx, ruleset, other(side), 'onEnemySuperEvolve', { entrant: u });
      }
      return { ok: true };
    }

    case 'FUSION': {
      // 【融合】：把另一张符合类别的手牌融进本卡。本卡**留在手上**，材料进墓地。
      // 融合动作本身通常不结算任何东西，它只是打上印记，收益要到本卡打出时才兑现
      // （「若已与本卡牌【融合】」、「X 为与本卡牌融合的种类」）。例外是赛菲那种
      // 「与本卡牌【融合】时，消耗自己 2 点能量点，召唤 1 个…」——提取器记在 onFuse。
      const card = hand[action.handIndex];
      if (!card) return { ok: false, note: 'hand_index_out_of_range' };
      const fus = effectsOf(card)?.fusion;
      if (!fus) return { ok: false, note: 'card_has_no_fusion' };
      if (card.fusedThisTurn === true) return { ok: false, note: 'already_fused_this_turn' };
      const mat = hand[action.materialIndex];
      if (!mat || action.materialIndex === action.handIndex) return { ok: false, note: 'material_missing' };
      if (!fusionMaterialOk(mat, fus.material)) return { ok: false, note: 'material_type_mismatch' };
      const pay = Number(fus.cost ?? 0);
      if (pay > self.resource) return { ok: false, note: 'not_enough_resource' };

      payResource(self, pay, ruleset);
      hand.splice(action.materialIndex, 1);
      card.fused = (card.fused ?? 0) + 1;
      card.fusedThisTurn = true;
      // 融合**种类**：按材料 cardId 去重（同一种财宝融两张 → 张数 2、种类 1）。
      // 「X为与本卡牌【融合】的种类」读的是这一份，不是 fused。
      {
        const kinds = Array.isArray(card.fusedKinds) ? card.fusedKinds : [];
        const mid = String(mat.cardId ?? mat.id ?? '');
        if (mid && !kinds.includes(mid)) kinds.push(mid);
        card.fusedKinds = kinds;
      }

      if (fus.onFuse && typeof fus.onFuse === 'object') {
        const ops = expandEffects({ onPlay: fus.onFuse });
        if (ops.length) {
          const deaths = applyDamageOps(self, foe, ops, null, ruleset, {
            rng: ctx.rng,
            piles: deckPiles(ctx, side), handCards: handCards(ctx, side),
          });
          settleDeaths(g, side, deaths, ruleset, ctx);
          applySummonOps(self, ops, ruleset, () => `${side}-${ctx.uidSeq++}`, { foe });
          checkOver(g);
        }
      }

      g.events.push({ kind: 'FUSION', by: side, card: card.name, material: mat.name, cost: pay });
      // 「自己【融合】财宝·卡牌时，…」：时点在材料已进墓地之后，入场者是**材料卡**
      // （不是留在手上的本卡）。合法性和这里的调用顺序必须一致。
      sweepWatchers(g, ctx, ruleset, side, 'onFuse', ['ally'], mat);
      return { ok: true };
    }

    case 'ACTIVATE': {
      // 【启动】：付自身费用换一次效果，每卡每回合一次。自毁类（破坏本卡牌）从场面移除。
      // 索引读的是护符区（amuletIndex），不是随从区：护符不占随从索引。
      const list = self.amulets ?? [];
      const u = list[action.amuletIndex ?? action.attackerIndex];
      if (!u) return { ok: false, note: 'unit_missing' };
      const act = effectsOf(u)?.activate;
      if (!act) return { ok: false, note: 'card_has_no_activate' };
      if (u.hasActivatedThisTurn === true) return { ok: false, note: 'already_activated_this_turn' };
      const pay = Number(act.cost ?? 0);
      if (pay > self.resource) return { ok: false, note: 'not_enough_resource' };
      payResource(self, pay, ruleset);
      u.hasActivatedThisTurn = true;
      // 「本回合中自己【启动】过证据·护符」：座位级时点标记，判据读 dynamic.js 的
      // activatedTribe 门槛。按护符的**类型标签**（tribe）记，不按卡名——证据是护符的类型，
      // 硬编码「神域的物证」会让未来任何新证据护符漏算。
      // 记在效果结算**之前**：卡面「若本回合中启动过…」同样管辖这次启动自身的后续结算。
      {
        const tags = Array.isArray(u.tribe) && u.tribe.length ? u.tribe.map(String) : ['*'];
        const prev = Array.isArray(self.activatedTribesThisTurn) ? self.activatedTribesThisTurn : [];
        self.activatedTribesThisTurn = [...new Set([...prev, ...tags])];
      }
      const ops = expandEffects(effectsOf(u), {
        phase: 'onActivate',
        chosenTarget: action.targetIndex,
        chosenZone: action.targetZone,      });
      if (ops.length) {
        const actSpent = new Set();
        const deaths = applyDamageOps(self, foe, ops, u, ruleset, {
          rng: ctx.rng,
          piles: deckPiles(ctx, side), handCards: handCards(ctx, side),
          ctx: { spent: actSpent },
        });
        settleDeaths(g, side, deaths, ruleset, ctx);
        applySummonOps(self, ops, ruleset, () => `${side}-${ctx.uidSeq++}`, { selfUnit: u, foe, spent: actSpent });
        const morphed = [];
        applyToHandOps(hand, ops, ruleset, { self, selfUnit: u, foe, rng: ctx.rng, transformed: morphed, piles: deckPiles(ctx, side), handCards: handCards(ctx, side), chosenHandIndex: action.handIndex, spent: actSpent });
        settleTransformed(g, side, morphed);
        // 抽牌：与入场曲同一份规则（core/draw.js）。启动类护符里「抽取1张卡牌」
        // 很常见（如阳光耳饰），漏掉会让这类启动变成纯亏牌的无效动作。
        const dr = applyDrawOps(ctx.piles[side], hand, ops, ruleset, (c) => toHandCard(c, ruleset), { self, selfUnit: u, foe, spent: actSpent });
        if (dr.drawn > 0) g.events.push({ kind: 'DRAW', by: side, count: dr.drawn });
        if (dr.discarded > 0) {
          g.events.push({ kind: 'DISCARD', by: side, count: dr.discarded, reason: 'hand_full' });
        }
        if (dr.fatigue > 0) applyFatigue(g, side, dr.fatigue);
        applyDeckOps(ctx.piles[side], ops, ruleset, { self, selfUnit: u, foe, spent: actSpent });
        checkOver(g);
      }

      g.events.push({ kind: 'ACTIVATE', by: side, unit: u.name, cost: pay });
      // 「自己【启动】证据·护符时，…」：入场者是**被启动的那张护符**（启动没有发动者单位），
      // 「证据·护符」由 entrantMatches 判 tribe，与 destroy 通道同一套判据。
      // 放在效果结算之后：监听器看到的是启动已经生效后的场面。
      sweepWatchers(g, ctx, ruleset, side, 'onAllyActivate', ['ally'], u);
      // 「在手牌中发动。自己【启动】证据·护符时，本随从的攻击力与生命值交换。本随从+1/+0。」
      // 走统一的手牌被动通道（applyHandPassives）：它改的是**这张手牌卡自己**的
      // 数值/费用投影，不动场面——卡还没上场。只声明了 handActive 的卡会响应。
      applyHandPassives(g, ctx, ruleset, side, 'onAllyActivate', { entrant: u });
      // 自毁在效果之后：卡面写的是「破坏本卡牌，然后…」，效果已经结算完了。
      // 自毁同样触发【谢幕曲】——护符的谢幕曲（如「抽取2张卡牌」）就是靠这条路径
      // 兑现的，漏掉会让带吟唱再自毁的护符变成纯哑弹。
      if (act.selfDestroy) {
        const at = list.indexOf(u);
        if (at >= 0) list.splice(at, 1);
        settleDeaths(g, side, { foeDeaths: [], selfDeaths: [u] }, ruleset, ctx);
      }
      return { ok: true };
    }

    case 'USE_EXTRA_PP':
      // 后攻补偿：启用「透支 1 点当前 PP」。规则见 applyUseExtraPp 上方的说明。
      // 单独成一个动作类型，而不是在扣费时自动借：真实对局里多数启用都会被退还，
      // 「什么时候启用」是玩家的决策，不能替玩家决定。
      return applyUseExtraPp(g, ruleset, side);

    case 'END_TURN':
      // 回合结束阶段：触发结算 + 吟唱倒计数。放在这里而不是 doAction 里，
      // 是为了让 core/legality.js 的浅模拟走同一条路径、看到同一个局面。
      resolveTurnEnd(g, ctx, ruleset, side);
      return { ok: true };

    default:
      return { ok: false, note: `unsupported_action_type: ${action?.type}` };
  }}
// ---------------------------------------------------------------- 回合
function drawCard(g, ctx, ruleset, side) {
  const s = g.sides[side];
  const pile = ctx.piles[side];
  const hand = ctx.hands[side];
  if (pile.length === 0) {
    s.fatigue = (s.fatigue ?? 0) + 1;
    s.health -= s.fatigue;
    g.events.push({ kind: 'FATIGUE', by: side, damage: s.fatigue });
    checkOver(g);
    return;
  }
  const hc = toHandCard(pile.shift(), ruleset);
  if (hand.length >= ruleset.handMax) {
    // 手牌上限：真实规则是抽到时即弃，这里等价处理并记账
    g.events.push({ kind: 'DISCARD', by: side, card: hc.name, reason: 'hand_full' });
    return;
  }
  hand.push(hc);
  // 「自己抽到费用为奇/偶数的卡牌时，…」（雾卷花·茎白纹章）：时点必须在**进手之后**，
  // 否则纹章里「使自己的随机2张手牌返回牌组」一类效果会把刚抽到的这张也塞回去。
  // 效果抽牌也走这个函数（applyDrawOps → drawCard），所以一场抽 2 张会各触发一次。
  settleDrawTriggers(g, ctx, ruleset, side, hc);}
/**
 * 抽牌时点（「自己抽到…的卡牌时」）的纹章结算。
 *
 * 只有纹章有这一支：随从/护符的「抽到时」不存在（卡面都是「抽到…时」挂在纹章上）。
 * 两条门槛写在卡面上，都要在这里判：
 *  - 「若为自己的回合」：效果抽牌也可能在对手回合发生，那时不发动（g.activePlayer）。
 *  - 费用奇偶：展开时把这张卡的费用交给 drawBranch，奇 → 自己场，偶 → 对手场。
 * 落点由 op.to 决定，所以要把 ops 拆成两份、各调一次 applySummonOps——core 侧拿到的
 * side 就是落点，不能在 core 里换边（那里没有全局对局对象）。
 * 递归上限 3：纹章自己的结算若再抽牌，不该无限套娃。
 */
function settleDrawTriggers(g, ctx, ruleset, side, card) {
  const s = g.sides[side];
  const emblems = s?.emblems ?? [];
  if (emblems.length === 0) return;
  if (g.activePlayer !== side) return;
  if ((g.drawTriggerDepth ?? 0) >= 3) return;
  const cost = Number(card?.originalCost ?? card?.cost ?? NaN);
  if (!Number.isFinite(cost) || cost <= 0) return;
  const ops = [];
  for (const e of emblems) {
    if (!e?.effects?.onDraw) continue;
    ops.push(...expandEffects(e.effects, { phase: 'onDraw', drawCost: cost }));
  }
  if (ops.length === 0) return;
  const own = ops.filter((op) => op?.op === 'summon' && op.to !== 'foe');
  const forFoe = ops.filter((op) => op?.op === 'summon' && op.to === 'foe');
  if (own.length === 0 && forFoe.length === 0) return;
  const foeSide = other(side);
  const foe = g.sides[foeSide];
  g.drawTriggerDepth = (g.drawTriggerDepth ?? 0) + 1;
  try {
    if (own.length) {
      applySummonOps(s, own, ruleset, () => `${side}-${ctx.uidSeq++}`, { self: s, foe, rng: ctx.rng });
    }
    if (forFoe.length) {
      const added = applySummonOps(foe, forFoe, ruleset, () => `${foeSide}-${ctx.uidSeq++}`, {
        self: s,
        foe,
        rng: ctx.rng,      });
      if (added.length) {
        g.events.push({ kind: 'SUMMON_FOR_FOE', by: side, count: added.length, names: added.map((u) => u.name) });
      }
    }
  } finally {
    g.drawTriggerDepth -= 1;
  }}
/**
 * 把手牌的**可判定投影**同步到座位上（张数 / 费用 / 法术张数）。
 *
 * 为什么不直接把 ctx.hands 挂到 player 上：对手手牌是隐藏信息，core 一旦能随手读到
 * 手牌实体，任何一条 gate 都可能无意间用上它。所以只同步几个数字——张数、费用列表、
 * 法术张数——卡名与身份仍留在 ctx.hands。门槛侧只读这些字段，缺了就判不成立（漏算）。
 */
function syncHandProjection(s, hand) {
  if (!s || !Array.isArray(hand)) return;
  s.handCount = hand.length;
  s.handCosts = hand.map((c) => Number(c?.originalCost ?? c?.cost ?? NaN));
  // 法术张数：卡面写「手牌中的法术的张数」，只数 type==='spell'。
  // 与 legality 的浅模拟同一口径（那边直接读 side.hand 里的 type 字段）。
  s.handSpellCount = hand.filter((c) => String(c?.type ?? '') === 'spell').length;
  // 「若自己的手牌中有证据·护符」这类按种族标签数护符的门槛（11042310 / 11043110）：
  // 只同步「族群标签 → 张数」的计数表，卡名与身份仍留在 ctx.hands，隐藏信息不泄露。
  const tribeAmulets = {};
  for (const c of hand) {
    if (String(c?.type ?? '') !== 'amulet') continue;
    const tribes = Array.isArray(c?.tribe) ? c.tribe : [];
    for (const t of tribes) {
      if (typeof t !== 'string' || !t) continue;
      tribeAmulets[t] = (tribeAmulets[t] ?? 0) + 1;
    }
  }
  s.handTribeAmuletCounts = tribeAmulets;}
/**
 * 牌库「没有重复卡牌」的判定（10971110 青锈小卒 / 10972110 锻磨保镖的门槛）。
 *
 * 判据取**卡牌身份**（cardId）而不是卡名：同名的复刻卡 id 不同，构筑时的「重复」
 * 也按 id 算，用卡名判会把合法的牌组判成重复。
 *
 * 认不出 id 的条目一律返回 false（不唯一）：宁可让门槛不成立、少算一段效果，
 * 也不要给一个来路不明的 true——那是「凭什么多打了 5 点伤害」的方向。
 */
function deckIdsAreUnique(pile) {
  if (!Array.isArray(pile)) return false;
  const seen = new Set();
  for (const c of pile) {
    const id = String(c?.cardId ?? c?.id ?? '');
    if (!id) return false;
    if (seen.has(id)) return false;
    seen.add(id);
  }
  return true;}

/**
 * 把「牌库无重复」这一位信息同步到座位上（结算期用）。
 *
 * 与 syncHandProjection 同一口径：core 只读投影，绝不读 ctx.piles 实体——
 * 牌库顺序是隐藏信息，把实体挂到 player 上等于给决策层开了透视。
 */
function syncDeckProjection(s, pile) {
  if (!s) return;
  s.deckUnique = deckIdsAreUnique(pile);}
/**
 * 临时把本方手牌挂到 player 上，跑完一次结算再摘掉。
 *
 * 为什么需要：「回合结束前，使自己的所有手牌的费用±N」（纹章：斯洛士）要改的是
 * 手牌**实体**的费用，而 side 上刻意不挂手牌引用——写 side.hand 会让对手的手牌
 * 出现在自己这一侧可被 core 读到的地方，那是隐藏信息泄漏。
 * 所以只在结算这一瞬间挂、结算完立刻 delete：core 里的 handCost 读得到，
 * 其它 gate 仍然只能读 handCount。
 */
function withOwnHand(s, hand, fn) {
  if (!hand) return fn();
  s.hand = hand;
  try {
    return fn();
  } finally {
    delete s.hand;
  }}
/**
 * 一个时点上「场上的声明性效果」的统一结算：随从区 → 护符区 → 纹章区，各按场面顺序。
 *
 * 为什么三区共用一份：回合开始时点与回合结束时点是同构的（都只是换个 phase 去
 * expandEffects）。分成两份代码，迟早出现「结束时补上了纹章、开始时忘了」这种分叉，
 * 而分叉不会报错 —— 只会静默少算一段效果，正好是评分最怕的那种偏差。
 *
 * 结算途中单位可能被破坏或消失，所以每步都重新确认它还在场。
 * 新入场的单位不会回头吃同一时点：快照在循环开始前就定好了。
 */
function settleTimingPhase(g, ctx, ruleset, side, phase) {
  const s = g.sides[side];
  const foe = g.sides[other(side)];
  const hand = ctx.hands[side];
  const pile = ctx.piles[side];
  const snapshot = [...s.board, ...(s.amulets ?? []), ...(s.emblems ?? [])];
  if (snapshot.length === 0) return;
  // 「若自己的手牌的张数为N张或以下」这类门槛要读手牌，而内部状态把手牌放在
  // ctx.hands 里、player 上只有投影字段。每个时点同步一次（张数 / 费用 / 法术张数），
  // core 的 gate 就只读这些数字，不必知道手牌存在哪儿。
  syncHandProjection(s, hand);
  // 牌库投影（无重复与否）同样每个时点刷一次：回合开始/结束的时点卡
  // （纹章、护符）也可能带「若自己的牌组中没有重复卡牌」的条件。
  syncDeckProjection(s, pile);
  const onField = (u) =>
    s.board.includes(u) || (s.amulets ?? []).includes(u) || (s.emblems ?? []).includes(u);
  for (const u of snapshot) {
    if (!onField(u)) continue;
    const fx = effectsOf(u);
    if (!fx?.[phase]) continue;
    // 「从以下未发动的能力中随机发动 1 个」（纹章：斯洛士）在这里择一：
    // 承载者就是 u 本身，已发动过的模式下标记在 u.unfired 上——随从离场/纹章消失，
    // 这份记录跟着没了，重新获得时从头开始。
    const ops = resolveUnfiredOps(expandEffects(fx, { phase }), u, ctx.rng);
    if (!ops.length) continue;
    // 纹章在本时点**到底有没有真的发动**：把 op 数与本批通过门槛的 op 数记进事件流。
    //
    // 这条事件只服务于可观测性（复盘 log、诊断），不参与任何结算：上面取到的 ops 直接
    // 往下走，一个字节都不改。存在的理由是纹章的门槛（例如「【连击_3】」）落在 op 上，
    // 而 op 是在各自的 applyXxxOps 内部才被判定的——外部只能看到「纹章还在场」和
    // 「牌库随从有没有变大」，后者读不到（牌库内容不公开），于是「兑现」只能靠猜。
    // 猜出来的数字与引擎不一致时不会报错，只会静默把错的结论写进 log。
    //
    // 所以这里只问 core 的 gateSatisfied（与各 applyXxxOps 内部同一个函数、同一份 ctx），
    // 不另写条件判断：判定口径必须只有一个出处，否则 log 与引擎迟早各说一套。
    // gateSatisfied 是「只判不付」（见 core/dynamic.js），重复求值不改变状态；
    // 代价仅是本时点每个纹章多算一遍 gate，与一次数值比较同量级。
    if ((s.emblems ?? []).includes(u)) {
      let live = 0;
      for (const op of ops) {
        if (!op.gate || gateSatisfied(op.gate, s, u, foe, ruleset, ctx)) live += 1;
      }
      // combo 一并记进来：门槛的判定发生在结算当下，而结束阶段的计数随后就会被
      // 下一次 beginTurn 重置。复盘方要复现「当时连击几点」只能靠这条事件带出来，
      // 自己去读后续状态拿到的是清零后的 0，两边必然对不上。
      g.events.push({
        kind: 'EMBLEM_TRIGGER', by: side, phase, card: u.name,
        ops: ops.length, live, combo: Number(s.counters?.combo ?? 0),
      });
    }
    const phaseSpent = new Set();
    // handCost 要改手牌实体，而 side 上不挂手牌（见 withOwnHand 的注释）。
    const deaths = withOwnHand(s, hand, () =>
      applyDamageOps(s, foe, ops, u, ruleset, { rng: ctx.rng, piles: deckPiles(ctx, side), handCards: handCards(ctx, side), ctx: { spent: phaseSpent } }),
    );
    settleDeaths(g, side, deaths, ruleset, ctx);
    applySummonOps(s, ops, ruleset, () => `${side}-${ctx.uidSeq++}`, { selfUnit: u, foe, handArr: hand, rng: ctx.rng, spent: phaseSpent });
    const morphed = [];
    applyToHandOps(hand, ops, ruleset, { self: s, selfUnit: u, foe, rng: ctx.rng, transformed: morphed, piles: deckPiles(ctx, side), handCards: handCards(ctx, side), spent: phaseSpent });
    settleTransformed(g, side, morphed);
    // 【亡者召还_N】：回合时点也能触发它（纹章「流动堕落的冥河·凯伦」就是回合开始发动）。
    // 直接复用卡牌侧的函数——它自己会再 expandEffects 一遍（被 EXPAND_CACHE 命中，
    // 不重复计算），并且只读本方的 ctx.destroyed 名册，不会借用对手的墓地。
    resolveUndeadReturnOps(g, side, u, ruleset, ctx, undefined, undefined, phase);
    const dr = applyDrawOps(pile, hand, ops, ruleset, (c) => toHandCard(c, ruleset), {
      self: s,
      selfUnit: u,
      foe,
      spent: phaseSpent,
    });
    if (dr.drawn > 0) g.events.push({ kind: 'DRAW', by: side, count: dr.drawn });
    if (dr.discarded > 0) {
      g.events.push({ kind: 'DISCARD', by: side, count: dr.discarded, reason: 'hand_full' });
    }
    if (dr.fatigue > 0) applyFatigue(g, side, dr.fatigue);
    // 「使自己的牌组中的所有随从+1/+1」：目标是牌库里的卡，不在场上也不在手里。
    // 放在抽牌之后——本时点抽上手的卡已经脱离了牌库，不该再吃这一次加成
    // （与「抽到的卡是下一回合的资源」同一原则）。
    applyDeckOps(pile, ops, ruleset, { self: s, selfUnit: u, foe, spent: phaseSpent });
    checkOver(g);
  }
}

/**
 * 【吟唱_N】倒计数递减：在自己回合**开始时**减 1，归零即破坏并结算【谢幕曲】。
 *
 * 时点依据官方关键词说明「自分のターン開始時に1減少」，不是回合结束。这条时点决定
 * 了纹章倒计数的设计语义：【吟唱_N】的 N 恰好等于它能在这个时点上发动 N 次。反例是
 * 拉拉安瑟姆（【吟唱_1】+「对手的回合结束时」召唤自己）：若在回合结束递减，它在我方
 * 回合获得的当回合就归零，永远等不到对手回合结束。
 *
 * 护符与纹章同构——纹章上的数字就是【吟唱】，区别只有两条：纹章不占场地格、
 * countdown 为 null 的永久纹章永不递减（tickEmblems 里判）。
 *
 * 排在 beginTurn 的 settleTimingPhase('onTurnStart') **之后**：回合开始时的能力先结算
 * （斯洛士纹章「自己的回合开始时从 3 个未发动能力中随机发动 1 个」），递减再发生。
 * 反过来会让 cd=3 的三选一只发动 2 次，与「3 个能力各发动一次」的卡面对不上。
 */
/**
 * 「自己使用其他卡牌时，若战场上有原始费用为 X 的其他卡牌，则本护符的倒计数-1」
 * （10503210 大遊戯世界的【吟唱_5】）。
 *
 * X 取**打出的那张牌的原始费用**，不是实付费用：爆能强化与减费牌付的是另一个数，
 * 用实付去配「原始费用 1 的护符」会配不上（用户报的第 4 条正是这张牌一直不减计数）。
 *
 * 三处口径：
 *   1. 「其他卡牌」含随从区与护符区，只排除**一样**东西：
 *      a) **本手刚打出的那张牌**（`entrant`）。卡面第一句是「自己使用**其他**卡牌时」，
 *         第二句的「其他卡牌」是与「使用的卡牌」相对的，所以那张牌本身不予匹配。
 *      b) 被判定的这张护符自己**算**（用户裁定，此前口径相反）。旧口径把它排除了，
 *         理由是「否则一张 1 费护符自己就能每回合给自己减一次」。但大世界正是 1 费护符，
 *         而 deck 130 大量 1 费牌：排除自己就等于要求「场上必须先站着一张别的 1 费牌」，
 *         表现为**每回合少减 1 次**。实测（用户报的 T2）：场上已有大世界，再打出 2 张
 *         1 费，只减了 1（应为 2）；吟唱 5 因此拖到 T5 才归零，谢幕曲抽 2 迟到，
 *         手里 3 张 4 费安娜全程打不出去。
 *         边界：打出大世界本身不会自我匹配——`entrant` 就是刚入场的那个护符实体
 *         （护符在 L1914 同样赋给 selfUnit），由 a) 那条排除覆盖。
 *   2. 匹配范围是**双方**战场。官方 FAQ：「自己场上有【吟唱_5】的『大游戏世界』，
 *      对手场上只有『激震的歌利亚』(4 费) 时，自己使用『神之雷霆』(4 费)」→ 倒计数
 *      变 4，即**减了 1**。若只看自己场面，那里没有任何 4 费牌，答案只能是 5。
 *      所以这条 FAQ 恰恰证明对手场面参与匹配（旧注释把它写成了「不参与」，已纠正）。
 *   3. 递减归零走与 tickCountdowns 同一条收尸路径（settleDeaths），
 *      否则【谢幕曲】要么被跳过、要么被两个入口各发动一次。
 *
 * 卡面标记来自 core/effects.js 的 CARD_EFFECT_PATCH，本函数只认
 * `onOwnCardPlayed.countdownDec`，不改任何具体卡的行为。
 */
function applyOwnCardPlayedCountdown(g, ctx, ruleset, side, played, entrant) {
  const s = g.sides[side];
  if (!s || !Array.isArray(s.amulets) || s.amulets.length === 0) return;
  const x = Number(played?.originalCost ?? played?.cost);
  if (!Number.isFinite(x)) return; // 拿不到原始费用：不猜，宁可不减（漏算优于误算）
  const costOf = (u) => Number(u?.originalCost ?? u?.cost);
  const foe = g.sides[other(side)];
  const dying = [];
  // 匹配一个候选列表：**只**排除本手刚打出的那张牌（entrant）。
  // 被判定的护符自己**参与**匹配（裁定见上方注释 1b）。
  const matchAt = (list) => (list ?? [])
    .some((u) => u && u !== entrant && costOf(u) === x);
  for (const a of s.amulets) {
    const dec = effectsOf(a)?.onOwnCardPlayed?.countdownDec;
    if (!Array.isArray(dec) || dec.length === 0) continue;
    if (!Number.isFinite(a.countdown)) continue;
    const inSelf = matchAt(s.board) || matchAt(s.amulets);
    const inFoe = matchAt(foe?.board) || matchAt(foe?.amulets);
    if (!inSelf && !inFoe) continue;
    a.countdown -= 1;
    if (a.countdown <= 0) dying.push(a);
  }
  if (dying.length) {
    s.amulets = s.amulets.filter((a) => !dying.includes(a));
    settleDeaths(g, side, { foeDeaths: [], selfDeaths: dying }, ruleset, ctx);
  }
}

function tickCountdowns(g, ctx, ruleset, side) {
  const s = g.sides[side];

  // 只碰带 countdown 的护符；没有这个字段的永久护符不受影响。
  if ((s.amulets ?? []).length) {
    const dying = [];
    for (const a of s.amulets) {
      if (!Number.isFinite(a.countdown)) continue;
      a.countdown -= 1;
      if (a.countdown <= 0) dying.push(a);
    }
    if (dying.length) {
      s.amulets = s.amulets.filter((a) => !dying.includes(a));
      settleDeaths(g, side, { foeDeaths: [], selfDeaths: dying }, ruleset, ctx);
    }
  }

  // 纹章归零走 settleDeaths 同一条收尸路径，靠 cardType:'emblem' 跳过破坏计数与墓地。
  const expired = tickEmblems(s);
  if (expired.length) {
    for (const e of expired) g.events.push({ kind: 'EMBLEM_EXPIRE', by: side, card: e.name });
    settleDeaths(g, side, { foeDeaths: [], selfDeaths: expired }, ruleset, ctx);
  }
}

/**
 * 自己回合的结束阶段：「自己的回合结束时，…」触发 + 跨回合标记归档 + 临时增益到期。
 * 【吟唱_N】倒计数不在这里——它在回合开始时递减，见 tickCountdowns。
 *
 * 放在 END_TURN 的 applyToSide 分支里而不是 beginTurn 里，是因为
 * core/legality.js 的浅模拟走同一个动作分支，两边必须看到同一局面。
 */
function resolveTurnEnd(g, ctx, ruleset, side) {
  // 结束阶段的事件起点。这一段的事件在下一个 beginTurn 时会被 prevEvents 覆盖掉
  // （我方结束回合 → 对手 beginTurn 存档 → 我方再次 beginTurn 时只剩对手回合的事件），
  // 所以「自己回合结束时纹章有没有真的发动」在投影里根本看不到。这里把本段新增事件
  // 按 side 归档一份，供 projectState 输出（见 turnEndEvents）。
  const evMark = g.events.length;
  const s = g.sides[side];
  const foe = g.sides[side === 'me' ? 'opponent' : 'me'];
  const hand = ctx.hands[side];
  const pile = ctx.piles[side];
  // (a0)「回合结束时，对自己的主战者造成N点伤害，对本随从造成M点伤害」：挂在单位上的
  // 到期自伤债。持有者是 s，所以只在本方回合结束时兑现——卡面时点正是「持有者的回合结束」，
  // 而挂债发生在**对手**的回合（缠绕密林·丽梅格 的超进化时），中间隔着一个完整的回合。
  //
  // 排在 (a) 之前：这条债可能把自己的随从打死，而被打死的随从不该再吃本回合的
  // 「自己的回合结束时」效果——同一个时点里，先发生的死亡要先摘掉后面的触发者。
  const hurtUnits = (s.board ?? []).filter((u) => u && u.health > 0 && turnEndHurtOf(u));
  if (hurtUnits.length > 0) {
    for (const u of hurtUnits) {
      const debt = turnEndHurtOf(u);
      // 主战者伤害不吃屏障、不吃守护，也没有「随从被打死则改打主战者」这类转移，
      // 直接落血；钳到 0 由后续的胜负判定负责。
      if (debt.leader > 0) {
        // 主战者伤害不吃屏障、不吃守护，也没有「随从被打死则改打主战者」这类转移，
        // 但**要吃「受到的伤害+N」**（10474120），所以仍旧走 hurtLeader 落血；
        // 钳到 0 由后续的胜负判定负责。
        hurtLeader(s, debt.leader);
        s.health = Math.max(0, Number(s.health) || 0);
        g.events.push({ kind: 'TURN_END_HURT', by: side, card: u.name, to: 'leader', amount: debt.leader });
      }
      // 本随从的伤害走 damageUnit：它会处理屏障、扣血与受伤标记，与别的伤害路径同源。
      if (debt.unit > 0) {
        damageUnit(u, debt.unit);
        g.events.push({ kind: 'TURN_END_HURT', by: side, card: u.name, to: 'unit', amount: debt.unit });
      }
      // 债是一次性的：兑现完就摘掉，否则每回合都会再响一次。
      delete u.turnEndHurt;
    }
    const dead = hurtUnits.filter((u) => u.health <= 0);
    s.board = s.board.filter((u) => !dead.includes(u));
    if (dead.length > 0) settleDeaths(g, side, { foeDeaths: [], selfDeaths: dead }, ruleset, ctx);
  }
  // (a)「自己的回合结束时，…」：随从区在前、护符区在后，各自按场面顺序。
  // 纹章也吃这个时点（「自己的回合结束时，…」是纹章最常见的触发），
  // 但它在独立的纹章区里，不占场地格。三区的遍历与结算见 settleTimingPhase。
  settleTimingPhase(g, ctx, ruleset, side, 'onTurnEnd');
  // (a1)「对手的回合结束时，…」：纹章持有者视角的**对方**回合结束——就是我方这次
  // 回合结束。结算方要切到另一方（纹章挂在谁身上就由谁来结算），否则这段文本会被
  // 当成「自己的回合结束时」在自己的回合里发动，时点整整差一个回合。
  // 拉拉安瑟姆（【吟唱_1】+「对手的回合结束时，召唤『自己』并进化」）就靠这一支。
  settleTimingPhase(g, ctx, ruleset, other(side), 'onOpponentTurnEnd');
  // (a1b)「对手的回合结束时，破坏/消失本卡牌」的到期标记落地。
  // 90034130 安的巨大英灵 / 90071110 悬丝傀儡 / 90071120 改良型·悬丝傀儡都写这一句。
  // 与 (e) 是同一个 expireMarkedDeaths 机制，差别只在扫谁的场、匹配哪个 at 值：
  // 现在结束的是**对方**的回合，所以到期的是自己场上标了 'opponentTurnEnd' 的单位。
  // 排在 (a1) 之后：(a1) 那批「对手的回合结束时」触发的纹章能力是纯粹的收益，
  // 不该因为自己场上有一张同时到期的 token 而被吞掉——两者互不影响，只是顺序确定化。
  // 收尸复用 settleDeaths：mode 为 destroy 的走【破坏】（进墓地、发谢幕曲），
  // mode 为 vanish 的带 vanished 标记，按规则不进墓地。
  const foeExpiring = expireMarkedDeaths(g.sides[other(side)], 'opponentTurnEnd');
  if (foeExpiring.length > 0) {
    // expireMarkedDeaths 只置 0 血，不负责从场地摘掉——这里必须显式摘，否则 0 血单位
    // 会留到下一次攻击流程的 cleanup 里被当成「刚死」，导致谢幕曲与死亡计数二次触发。
    const foeSide = other(side);
    g.sides[foeSide].board = g.sides[foeSide].board.filter((u) => !foeExpiring.includes(u));
    for (const u of foeExpiring) g.events.push({ kind: 'EXPIRE_VANISH', by: foeSide, card: u.name });
    settleDeaths(g, foeSide, { foeDeaths: [], selfDeaths: foeExpiring }, ruleset, ctx);
  }
  // (a2) 【瞬念召唤】里「自己的回合结束时，…」那一类（断绝的轮回·泽勒尔）。
  // 与 (a) 是同一个时点，但排在其后：(a) 的快照已经定好，这里拉上场的随从不会
  // 回头再吃一次本回合的回合结束效果——新入场的单位本来就不该在同一时点触发。
  // 满场时 resolveTranscend 自己会放弃，不会把牌从牌组里顺手抽掉。
  resolveTranscend(g, ctx, ruleset, side, 'ownTurnEnd');
  // 倒计数（【吟唱_N】）不在这里递减：它在自己的回合**开始**时递减，
  // 见 beginTurn 末尾的 tickCountdowns。
  // (c) 跨回合标记物化：「若自己的随从在自己的上一回合中攻击过主战者」判的是
  // 上一回合的记录，而本回合的记录只有在回合结束时才归档成「上一回合」。
  // 归档放在 END_TURN 末尾：本回合后续（谢幕曲里打出的牌）不该被重复计入下回合。
  s.attackedLeaderLastTurn = s.attackedLeaderThisTurn === true;
  s.attackedLeaderThisTurn = false;
  // (d) 「回合结束前，本随从+1/+0」这类临时增益到期，以及手牌上的临时费用修正还原。
  // 只清本方的：对手的临时增益在**对手自己**回合结束时到期，会由它那次的 resolveTurnEnd 处理。
  // 手牌同样要临时挂上（理由见 withOwnHand），否则「手牌费用+1」会一直留着。
  withOwnHand(s, hand, () => {
    revertTempBuffs(s);
    // 手牌被动「自己的回合结束时，使本卡牌的费用-1」（90014320 绝命的痛击 /
    // 10913310 绯岸橙醉【连击_3】/ 10954120 伽罗塔德 对 泽特「若主战者生命值≤12」）。
    // 排在本回合临时费用还原**之后**：这三张卡面都没写「回合结束前」，是永久减费，
    // 排在还原之前会被这一回合的还原一起退掉。
    applyHandPassives(g, ctx, ruleset, side, 'onTurnEnd');
  });
  // (e) 「自己的回合结束时，使本随从消失」的到期标记落地。
  // 排在最末：这条效果自己就是「回合结束时」发动的，临时增益的回收也在同一时点，
  // 谁先谁后对结果无影响，但放最后才不会让一条还在生效的增益被算到已离场的单位上。
  // 收尸复用 settleDeaths，单位带 vanished 标记，按规则不进墓地、不发动【谢幕曲】。
  const expiring = expireMarkedDeaths(s, 'ownTurnEnd');
  if (expiring.length > 0) {
    // 同 (a1b)：必须显式从场地摘掉，否则 0 血单位残留到下一次攻击流程的 cleanup。
    s.board = s.board.filter((u) => !expiring.includes(u));
    for (const u of expiring) g.events.push({ kind: 'EXPIRE_VANISH', by: side, card: u.name });
    settleDeaths(g, side, { foeDeaths: [], selfDeaths: expiring }, ruleset, ctx);
  }
  // 归档本次结束阶段的全部事件（含另一侧 onOpponentTurnEnd 的纹章事件）。
  // 每侧各留最近一次自己回合结束的那批，直到下一次自己被结算前都不会被覆盖。
  g.turnEndEvents = g.turnEndEvents ?? { me: [], opponent: [] };
  g.turnEndEvents[side] = g.events.slice(evMark).map((e) => ({ ...e }));
}
/**
 * 【瞬念召唤】：卡面写「在牌组中发动。自己的回合开始时，若…则【瞬念召唤】本卡牌」。
 * 按用户裁定简化成「条件满足就直接从牌组召唤到场上」：不付费用、不占手牌、
 * 不发动【入场曲】（理由与【召唤】一致——那不是「打出」）。
 *
 * 三个容易踩的点：
 *  1. 满场不动。规则上无处落地就不该把牌从牌组里抽走，否则等于凭空弃掉一张牌。
 *  2. onTranscend 段要单独结算。「本卡牌被【瞬念召唤】时，使自己获得『纹章：X』」
 *     与入场曲是两回事，所以走自己的 phase，不借 onPlay。
 *  3. returnToHand 在结算之后。「本卡牌返回手牌」是这条效果的收尾，
 *     先回手就没法结算它自己的 onTranscend 了。
 * @param {string} timing 'ownTurnStart' | 'ownTurnEnd'。两个时点各调一次：
 *   回合开始那类在 beginTurn 尾部，回合结束那类在 resolveTurnEnd 的 (a2)。
 * @returns {object|null} 被拉出来的那张卡（没拉就 null）
 */
function resolveTranscend(g, ctx, ruleset, side, timing = 'ownTurnStart') {
  const s = g.sides[side];
  const pile = ctx.piles[side];
  if (s.board.length + (s.amulets?.length ?? 0) >= ruleset.boardMax) return null;
  const pick = pickTranscend(pile, s, timing);
  if (!pick) return null;
  const [card] = pile.splice(pick.index, 1);
  const hand = ctx.hands[side];
  const foe = g.sides[side === 'me' ? 'opponent' : 'me'];
  const u = makeUnit(toHandCard(card, ruleset), ruleset, `${side}-${ctx.uidSeq++}`, false, null);
  s.board.push(u);
  g.events.push({ kind: 'TRANSCEND', by: side, card: card.name });
  const fx = effectsOf(card);
  const ops = expandEffects(fx, { phase: 'onTranscend' });
  if (ops.length) {
    const trSpent = new Set();
    const deaths = applyDamageOps(s, foe, ops, u, ruleset, {
      rng: ctx.rng,
      piles: deckPiles(ctx, side), handCards: handCards(ctx, side),
      ctx: { spent: trSpent },
    });
    settleDeaths(g, side, deaths, ruleset, ctx);
    applySummonOps(s, ops, ruleset, () => `${side}-${ctx.uidSeq++}`, { selfUnit: u, foe, handArr: hand, rng: ctx.rng, spent: trSpent });
    const morphed = [];
    applyToHandOps(hand, ops, ruleset, { self: s, selfUnit: u, foe, rng: ctx.rng, transformed: morphed, piles: deckPiles(ctx, side), handCards: handCards(ctx, side), spent: trSpent });
    settleTransformed(g, side, morphed);
    const dr = applyDrawOps(pile, hand, ops, ruleset, (c) => toHandCard(c, ruleset), {
      self: s,
      selfUnit: u,
      foe,
      spent: trSpent,
    });
    if (dr.drawn > 0) g.events.push({ kind: 'DRAW', by: side, count: dr.drawn });
    if (dr.fatigue > 0) applyFatigue(g, side, dr.fatigue);
    applyDeckOps(pile, ops, ruleset, { self: s, selfUnit: u, foe, spent: trSpent });
    checkOver(g);
  }
  if (transcendSpec(card)?.returnToHand) {
    s.board = s.board.filter((x) => x !== u);
    hand.push(toHandCard(card, ruleset));
  }
  return card;}

// ---------------------------------------------------------------- 后攻补偿：透支 PP
//
// 规格来自 SWB-RL 引擎的 resolution.py（docs/swb-rl-findings.md §1.1），300 局自对弈零违规。
// 四条语义必须逐条对上，任何一条走偏都会把后攻方的资源曲线算错：
//   1. 启用只把**本回合的当前 PP** +1，PP **上限不变**（raisesCap:false）
//   2. 启用后进「透支」形态：只有当某次支付**不借这 1 点就付不出**时，才真正消耗一次使用次数
//   3. 本回合结束时还没花掉 ⇒ 退还 PP、**使用次数不变**、钥匙回到 available
//   4. 一局最多 totalUses 次；用掉之后**不会**自动再来一次，要等自己第 refreshAtOwnTurn 回合重解锁
const extraPpGrant = (ruleset) => Math.max(1, Math.trunc(Number(ruleset?.extraPp?.grantsResource ?? 1)));
const extraPpTotal = (ruleset) => Math.max(1, Math.trunc(Number(ruleset?.extraPp?.totalUses ?? 1)));

/**
 * 一次**真实支付**：扣 PP、记账，并把「透支来的那 1 点」的命运结算掉。
 *
 * 三处扣费（打出 / 融合 / 启动）都必须走这里。不能只在打出时判：融合与启动同样吃 PP，
 * 漏接一处，那条路径上的透支就永远被退还 —— 后攻方等于白拿 1 PP，而使用次数永远不消耗。
 *
 * 判据是 `cost > before - grantsResource`，翻译过来就是「不借那 1 点就付不出」。
 * 这就是 `_commit_extra_pp_for_cost` 的 `cost > mana - 1`，只是把 mana 取成扣费**前**的余额。
 */
function payResource(self, pay, ruleset) {
  const before = Math.max(0, Math.trunc(Number(self.resource) || 0));
  const cost = Math.max(0, Math.trunc(Number(pay) || 0));
  self.resource = before - cost;
  self.spentThisTurn = Math.max(0, Math.trunc(Number(self.spentThisTurn) || 0)) + cost;
  const x = self.extraPp;
  if (!x || x.pending !== true) return;
  // 不借那 1 点也付得起 ⇒ 这一笔没动用到透支，继续悬着（回合结束时退还）。
  if (cost <= before - extraPpGrant(ruleset)) return;
  x.pending = false;
  x.uses = Math.min(extraPpTotal(ruleset), Math.max(0, Math.trunc(Number(x.uses) || 0)) + 1);
  // 钥匙已经被吃掉。再要一把只能靠退款或第 N 回合重解锁 —— 不在这里自动续上，
  // 否则「一局 2 次」会退化成「每回合 1 次」。
  x.available = false;
}

/**
 * 启用透支：这是**一个独立动作**，不自动生效。
 *
 * 真实对局里 1077 次启用中有 728 次因为本回合没用上而退还 —— 「什么时候启用」本身
 * 就是玩家的决策。自动启用会把「先启用、后决定」这一步从决策空间里抹掉，
 * 于是策略永远学不到「留到关键回合再透支」。
 */
function applyUseExtraPp(g, ruleset, side) {
  const xp = ruleset?.extraPp;
  if (!xp) return { ok: false, note: 'no_extra_pp_in_ruleset' };
  if (g.seat?.[side] !== (xp.side ?? 'second')) return { ok: false, note: 'extra_pp_not_this_seat' };
  const s = g.sides[side];
  const x = s.extraPp;
  if (!x) return { ok: false, note: 'no_extra_pp_state' };
  if (x.pending === true) return { ok: false, note: 'extra_pp_already_pending' };
  if (x.usedThisTurn === true) return { ok: false, note: 'extra_pp_already_used_this_turn' };
  if (x.available !== true) return { ok: false, note: 'extra_pp_not_available' };
  if ((Number(x.uses) || 0) >= extraPpTotal(ruleset)) return { ok: false, note: 'extra_pp_exhausted' };
  // 只加「本回合的当前 PP」，maxResource 不动（raisesCap:false）：
  // 1/1 → 2/1 是合法的 —— 右边那个 1 才是上限，透支不会把它推高。
  s.resource = Math.max(0, Math.trunc(Number(s.resource) || 0)) + extraPpGrant(ruleset);
  x.pending = true;
  x.available = false;
  x.usedThisTurn = true;
  return { ok: true };
}

/** 开始某一方的回合：资源重置与增长、召唤失调解除、抽牌。
 */
function beginTurn(g, ctx, ruleset, side) {
  g.activePlayer = side;
  g.turnBySide[side] += 1;
  const s = g.sides[side];
  // 「超进化已解禁的回合」这类条件（异端武士、冲田总司…）判的是「本回合数有没有到
  // ruleset 给这个座位定的解禁回合」，先手与后手不同。core 的 gate 判定不该反过来
  // 依赖 ruleset，所以每次开回合把结论物化成一个布尔：gate 只读 player.superEvolveUnlocked。
  const seFrom = ruleset.evolution?.superEvolve?.fromTurn ?? null;
  const seNeed = Number(seFrom?.[g.seat[side]]);
  s.superEvolveUnlocked = Number.isFinite(seNeed) && g.turnBySide[side] >= seNeed;
  // 后攻补偿：上一回合的透支若没被任何一次支付吃掉，就在这里退还。
  // 退还只把钥匙放回去、**不动 uses** —— 这正是「平均启用 3.6 次才真的花掉 1 次」的来源。
  // 放在资源重置之前：退款作用在旧回合的余额上，语义才对吧。
  const xp = ruleset.extraPp;
  const xt = s.extraPp;
  if (xp && xt) {
    if (xt.pending === true) {
      xt.pending = false;
      s.resource = Math.max(0, Math.trunc(Number(s.resource) || 0) - extraPpGrant(ruleset));
      if ((Number(xt.uses) || 0) < extraPpTotal(ruleset)) xt.available = true;
    }
    // 同一回合最多启用一次：换回合就重新计。
    xt.usedThisTurn = false;
    // 自己第 refreshAtOwnTurn 回合重解锁第 2 次（extra_pp_refresh_turn = 6）。
    // 判 === 而不是 >=：这是一次性解锁，不是「从第 6 回合起每回合都给一把」——
    // 后者会让「一局 2 次」悄悄变成「第 6 回合起每回合 1 次」。
    const refreshAt = Number(xp.refreshAtOwnTurn);
    if (
      Number.isFinite(refreshAt) &&
      g.turnBySide[side] === refreshAt &&
      g.seat[side] === (xp.side ?? 'second') &&
      (Number(xt.uses) || 0) < extraPpTotal(ruleset)
    ) {
      xt.available = true;
    }
  }
  s.maxResource = Math.min(s.maxResource + ruleset.resource.perTurn, ruleset.resource.max);
  s.resource = s.maxResource;
  s.spentThisTurn = 0;
  s.evolvedThisTurn = false;
  // 「本回合有随从攻击过」是每回合重置的语义标记（纹章的「若本回合中自己的随从
  // 没有进行过攻击」读它）。归档成「上一回合」的是另一条 attackedLeaderLastTurn。
  s.attackedThisTurn = false;
  // 「本回合中启动过的护符类型」同样是每回合重置的语义标记：证据护符启动一次后，
  // 「若本回合中自己【启动】过证据·护符」直到本回合结束都成立，下回合归零。
  s.activatedTribesThisTurn = [];
  // 每回合重置的计数器（连击）归零；作用域由 ruleset 声明，core 不硬编码。
  resetTurnCounters(s, ruleset);
  for (const u of s.board) {
    u.summonedThisTurn = false;
    u.hasAttackedThisTurn = false;
    u.attacksLeft = u.attacksPerTurn ?? 1;
    u.canAttack = u.attack > 0;
    u.hasActivatedThisTurn = false;
  }
  // 护符的【启动】同样每回合一次，且护符本身永远不能攻击。
  for (const a of s.amulets ?? []) {
    a.hasActivatedThisTurn = false;
    a.canAttack = false;
  }
  // 【融合】每张卡每回合一次，印记挂在那张手牌上，换手牌（打出/弃掉）即自然消失。
  for (const hc of ctx.hands[side] ?? []) hc.fusedThisTurn = false;

  g.prevEvents = g.events; // 归档上一回合（见 projectState 的 prevEvents）
  g.events = []; // events 是「本回合的增量事件」，跨回合累计的是 playedByOpponent
  // 先攻方第一个回合不抽（起手已给足），其余每回合抽 1
  const firstOwnTurn = g.turnBySide[side] === 1 && g.seat[side] === 'first';
  if (!firstOwnTurn) drawCard(g, ctx, ruleset, side);

  // 【瞬念召唤】在「自己的回合开始时」发动，所以排在抽牌之后：卡面允许它在牌组里
  // 发动，先抽牌再拉，抽到手上的那张就自然拉不出来——这与实机顺序一致。
  // 回合结束时点（ownTurnEnd）那类在 resolveTurnEnd 的 (a2) 里处理。
  resolveTranscend(g, ctx, ruleset, side, 'ownTurnStart');

  // 「自己的回合开始时，…」：纹章最常见的另一个时点，与回合结束时的 (a) 共用
  // 一份结算。排在抽牌与瞬念召唤之后——纹章不占场地格，先让前两步把场面摆好，
  // 纹章再读场面，这与上面「先抽牌再瞬念召唤」是同一条理由。
  settleTimingPhase(g, ctx, ruleset, side, 'onTurnStart');

  // 回合开始的最后一步：【吟唱_N】倒计数递减（护符与纹章同构）。
  // 排在上面之后，才是「先发动回合开始能力、再递减」——理由见 tickCountdowns。
  tickCountdowns(g, ctx, ruleset, side);
}

// ---------------------------------------------------------------- 对手策略

/**
 * 对手的粗糙策略：能出就出最贵的，能攻击就优先杀得掉的单位，否则打脸。
 * 它只需要「像个对手」，不需要下得好 —— 它的价值是给我方制造真实的资源压力。
 */
function chooseOpponentAction(g, ruleset, ctx) {
  const s = g.sides.opponent;
  const foe = g.sides.me;
  const hand = ctx.hands.opponent;

  // 1. 出牌：优先把费用用得最满的那个
  let best = -1;
  for (let i = 0; i < hand.length; i += 1) {
    const c = hand[i];
    if (c.cost > s.resource) continue;
    // 护符与随从共享场地（5 格）：满场时打护符会被结算拒绝，这里先筛掉，
    // 否则 AI 会反复挑一张永远打不出的牌。
    if (
      (c.type === 'follower' || c.type === 'amulet') &&
      s.board.length + (s.amulets?.length ?? 0) >= ruleset.boardMax
    )
      continue;
    if (best < 0 || c.cost > hand[best].cost) best = i;
  }
  if (best >= 0) {
    return { type: 'PLAY_CARD', handIndex: best, cardId: hand[best].cardId };
  }
  // 2. 攻击。真实对局里伤害是稀缺资源，所以默认抢脸；只有在「守护挡路」或
  //    「换掉它白赚」时才换怪。旧版「能杀就杀」会让双方无限交换、僵持到牌库抽干，
  //    实测 20 局里有 11 局打到疲劳，那样挖出来的经验来自真实对局不存在的局面。
  for (let ai = 0; ai < s.board.length; ai += 1) {
    const a = s.board[ai];
    if (!a.canAttack || a.attack <= 0) continue;
    // 被效果封了攻击（「无法攻击随从或主战者」这类时限授予）的单位不该进候选：
    // 它会挑中一个必然被结算拒绝的动作，而假 AI 一旦拿到失败动作就整回合停摆。
    if (cannotAttackAtAll(a)) continue;
    // 守护挡路：不解决它就一直打不到脸。同时带【潜行】的守卫不算守护——它自己都
    // 不可被指定，若还挑它当目标，假 AI 会拿到一个必然被拒的动作然后整回合停摆。
    const guards = foe.board.filter((u) => hasGrant(u, 'guard') && !hasGrant(u, 'stealth'));
    if (guards.length > 0) {
      const target =        guards.find((u) => u.health <= a.attack) ??        [...guards].sort((x, y) => x.health - y.health)[0];
      return { type: 'ATTACK', attackerIndex: ai, targetKind: 'UNIT', targetIndex: foe.board.indexOf(target) };
    }
    // 白赚的交换：能一击带走，且它打不死我
    const tradeable = foe.board      .filter((u) => !hasGrant(u, 'ward') && !hasGrant(u, 'stealth'))      .filter((u) => u.health <= a.attack && u.attack < a.health);
    if (tradeable.length > 0) {
      const best = [...tradeable].sort((x, y) => y.attack - x.attack)[0];
      return { type: 'ATTACK', attackerIndex: ai, targetKind: 'UNIT', targetIndex: foe.board.indexOf(best) };
    }
    if (canHitLeader(a)) {
      return { type: 'ATTACK', attackerIndex: ai, targetKind: 'LEADER' };
    }
    // 突进单位打不了脸，只能撞一个
    const pool = foe.board.filter((u) => !hasGrant(u, 'ward') && !hasGrant(u, 'stealth'));
    if (pool.length > 0) {
      const cheapest = [...pool].sort((x, y) => x.health - y.health || x.attack - y.attack)[0];
      return { type: 'ATTACK', attackerIndex: ai, targetKind: 'UNIT', targetIndex: foe.board.indexOf(cheapest) };
    }
  }
  return { type: 'END_TURN' };}
/**
 * 对手这座位本回合的下一手用什么动作。
 *
 * 默认走内置的假 AI（`chooseOpponentAction`，在内部模型上直接挑，无前瞻）。
 * 传了 `ctx.opponentDecider` 就改由它决定——M2 的「学生 vs 教师」对打靠这一位：
 * 不接决策层的话，对手永远是那个弱假 AI，学生和教师对同一个弱对手都刷到
 * 接近全胜，胜率彻底失去区分度（天花板效应）。
 *
 * 契约有意做成**同步**：教师是纯 JS 纯函数，可以直接在回合推进里同步调用，
 * 不需要把回合切成异步帧。决策函数只拿到 `viewer='opponent'` 的投影——
 * 对手手牌对它同样是 null，和它当「我方」时看到的一致，不存在偷看。
 *
 * 返回 null/undefined 表示这手不打了，与内置 AI 放弃的语义一致。
 */
function pickOpponentAction(g, ctx, ruleset) {
  const decider = ctx.opponentDecider;
  if (typeof decider !== 'function') return chooseOpponentAction(g, ruleset, ctx);
  let act;
  try {
    act = decider(project(g, ctx, ruleset, 'opponent'), ruleset);
  } catch (e) {
    // 决策层抛错不能把整局带崩，也不能静默退回内置 AI——那会让评估结果变成
    // 「半个教师」而且从胜率上看不出来。记一条诊断，本回合就此结束。
    ctx.deciderErrors = (ctx.deciderErrors ?? 0) + 1;
    ctx.lastDeciderError = e?.message ?? String(e);
    return { type: 'END_TURN' };
  }
  if (!act) return { type: 'END_TURN' };
  return act;
}

/** 跑完对手的整个回合。返回它执行过的动作数量。
 */
function runOpponentTurn(g, ctx, ruleset) {
  let acted = 0;
  let ended = false;
  for (let guard = 0; guard < 60; guard += 1) {
    if (g.over) break;
    const act = pickOpponentAction(g, ctx, ruleset);
    if (!act) break;
    const r = applyToSide(g, 'opponent', act, ruleset, ctx);
    if (!r.ok) {
      // 座位接了决策层之后，「对手这一手被结算拒绝」是必须能看见的信号：
      // 决策层是从**投影**里枚举的，投影与内部状态一旦不一致（索引错位之类），
      // 表现就是回合被悄悄截短、胜率莫名其妙偏一边，而日志里一个错都看不见。
      ctx.opponentRejects = (ctx.opponentRejects ?? 0) + 1;
      ctx.lastOpponentReject = `${act?.type ?? '?'}${act?.mode ? `/${act.mode}` : ''}: ${r.note ?? '?'}`;
      break;
    }
    acted += 1;
    if (act.type === 'END_TURN') {
      ended = true;
      break;
    }
  }
  // 回合结束阶段是**规则**，不是 AI 的选择。AI 中途放弃（挑了个被结算拒绝的动作、
  // 或者再也挑不出动作）也必须走完「自己的回合结束时」的结算——否则带这个时点的效果
  // （纹章、延迟自伤债、瞬念召唤）会因为假 AI 的犹豫而静默失效，而探针会把它误诊成
  // 「效果没实现」。假 AI 弱是允许的，规则漏结算不是。
  if (!ended && !g.over) applyToSide(g, 'opponent', { type: 'END_TURN' }, ruleset, ctx);
  return acted;
}

// ---------------------------------------------------------------- 投影

/**
 * 内部模型 → GameState。信息分级纪律的落点：
 *   - 对手 hand 恒为 null，只给张数
 *   - 对手当前资源按「本回合可观察花费」反推，不读真值
 *   - 牌库只暴露张数，顺序不出闭包

 */
function project(g, ctx, ruleset, viewer = 'me') {
  const sideView = (side) => {
    const s = g.sides[side];
    const isMe = side === viewer;
    return {
      name: s.name,
      heroClass: s.heroClass,
      health: s.health,
      // 生命值最大值是公开信息，且会被卡面改写（「使主战者的生命值最大值±N」）。
      // 只透出 health 会让调用方拿 ruleset.leaderHealth 当上限，降过上限的局面就判错。
      maxHealth: s.maxHealth ?? ruleset.leaderHealth,
      // 主战者身上「受到的伤害+N」（10474120）：对手侧也透出——这是**公开信息**
      // （卡面在桌面上明示「获得『受到的伤害+1』」），而且评分要用它算斩杀线：
      // 不透出的话，加伤生效后评分会按面板攻击力低估自己的脸伤。
      damageUp: Math.max(0, Math.trunc(Number(s.damageUp) || 0)),
      // 对手已花掉的 PP 是公开信息（打出的牌面可见），用上限减花费反推。
      // 后攻方启用过「透支」时，那 1 点是**上限之外**的，反推不出来，必须补上——
      // 否则决策层会以为对手少 1 点，把自己的下回合算得过于安全。
      resource: isMe
        ? s.resource
        : Math.max(
          0,
          s.maxResource - s.spentThisTurn + (s.extraPp?.pending === true ? extraPpGrant(ruleset) : 0),
        ),
      maxResource: s.maxResource,
      // 后攻补偿「透支 PP」的侧状态，只给自己（对手侧 null）。
      // 对对手隐藏是有意的：他还剩几次透支属于隐藏信息，透出等于给策略一份读心术。
      // 代价是评分看不见「对手这回合可能多 1 点」——那属于漏算方向，偏保守；
      // 而对手**当前能花多少**已经由上面 resource 那一位摆正了。
      extraPp: isMe && s.extraPp
        ? {
          uses: Math.max(0, Math.trunc(Number(s.extraPp.uses) || 0)),
          // 额度上限也透出：obs 要归一化「还剩几次」，编码端不该自己猜这个数
          // （猜成常量的话，规则集改 totalUses 就会静默错位）。
          total: g.seat[side] === (ruleset.extraPp?.side ?? 'second')
            ? extraPpTotal(ruleset)
            : 0,
          pending: s.extraPp.pending === true,
          available: s.extraPp.available === true,
          usedThisTurn: s.extraPp.usedThisTurn === true,
        }
        : null,
      // 「本局到现在发动过几次【土之秘术】」：手牌被动 onEarthRite 要按次数逐次触发，
      // 而消耗点埋在 core 层（payConsumeGate / summon），adapter 只能靠这个计数观察差值，
      // 故和 maxResource 一起透出（对自己；对手的秘术发动同样是桌面可见的，但这里不需要）。
      earthRiteFired: isMe ? Math.max(0, Math.trunc(Number(s.earthRiteFired) || 0)) : null,
      activatedTribesThisTurn: Array.isArray(s.activatedTribesThisTurn) ? [...s.activatedTribesThisTurn] : [],
      // 公开桌面历史：本局入场随从「卡名 → 种族数组」，供 enterTribeDistinct 等动态门槛查询。
      enterLog: s.enterLog
        ? Object.fromEntries(Object.entries(s.enterLog).map(([k, v]) => [k, Array.isArray(v) ? [...v] : []]))
        : {},
      deckCount: ctx.piles[side].length,
      deckAddedCount: Number(s.deckAddedCount ?? 0),
      // 「自己的牌组中没有重复卡牌」这类门槛（10971110 / 10972110）。
      //
      // 只透出一个布尔，**不透出牌库的 id 列表**：牌库的卡**集合**对自己是可见的
      // （规则上可以查看牌库内容），但**顺序**不可是隐藏的，而有序数组一旦透出，
      // 决策层就能完美规划这局每一次抽牌——那是凭空多出来的信息优势。
      // 所以投影的既不是「有什么」也不是「还有什么」，而是唯一被门槛需要的那一位信息。
      // 对手侧不给（null）：对手牌库内容不公开，门槛读不到就判不成立（漏算方向）。
      deckUnique: isMe ? deckIdsAreUnique(ctx.piles[side]) : null,
      handCount: ctx.hands[side].length,
      // 手牌卡的 keywords 也必须克隆：卡库数组是进程级共享的，透出引用等于
      // 把「调用方误改就会污染全库」的后门留着。effects 不走这条线（按 cardId 查表）。
      //
      // counters 同理必须克隆，而且这里是**唯一的写入通道**：决策层的浅搜索/推演会
      // 模拟打牌，模拟里 ruleset.counters 的 to:'hand' 计数（【魔力增幅】）会累加到
      // 它拿到的这张卡上。若透出真对象，一次「只是算一下」的决策就会把真实手牌的
      // 增幅次数永久抬高——费用被凭空降低，同一局的重放也不再可复现。
      hand: isMe
        ? ctx.hands[side].map((c) => ({
            ...c,
            keywords: [...(c.keywords ?? [])],
            counters: { ...(c.counters ?? {}) },
          }))
        : null,
      board: s.board.map((u) => ({
        ...u,
        grants: [...u.grants],
        // 带时限的授予单列一栏：进化给的【突进】落在这里，只在本回合有效。
        // 与 grants 分开透出，消费者才能区分「永久关键词」和「到期就没了」。
        tempGrants: [...(u.tempGrants ?? [])],
        keywords: [...(u.keywords ?? [])],
        counters: { ...(u.counters ?? {}) },
      })),
      // 护符区与随从区分开：护符不参与攻击/进化，也不该污染「第 N 个随从」的索引语义。
      amulets: (s.amulets ?? []).map((u) => ({        ...u,
        grants: [...(u.grants ?? [])],
        keywords: [...(u.keywords ?? [])],
        counters: { ...(u.counters ?? {}) },      })),      // 纹章区与场地分开：纹章不参与攻击/进化，也不占 boardMax 的格子。
      // 倒计数与正文是公开信息（对手能看到纹章区的图标与数字），所以整条透出。
      emblems: (s.emblems ?? []).map((e) => ({ ...e })),
      fatigue: s.fatigue ?? 0,
      // 墓地是**公开信息**（双方都能翻对手的墓地），所以名册也透出：
      // 「与本次对战中被破坏的随从同名的卡牌」这类效果，决策层要能估计命中率。
      // 与牌库不同——牌库只给张数，因为牌库顺序是隐藏的。
      cemetery: (() => {
        const list = ctx.destroyed?.[side] ?? [];
        // `extra` 是「使自己的墓场+N」这类**没有实体卡牌**的效果单独累加的计数：
        // core 的 cemetery op 写在 s.cemetery 上（见 damage.js），名册里凭空多不出
        // 条目。名册仍是权威——同名/召还类效果只认有实体的条目——但墓场**总数**
        // 要能读到，否则这条效果在观测面上等于不存在。
        return {
          count: list.length + Math.max(0, Number(s.cemetery ?? 0)),
          names: [...new Set(list.map((r) => r.name))],
          // 带费用的条目：只给名字不够——【亡者召还_N】要按「费用 ≤N」筛选候选，
          // 而名字到费用的反查在决策层没有入口（effects 表只按 cardId 建索引）。
          // 费用同样是公开信息（卡面写着），不存在隐藏信息泄漏。
          // 只给自己的名册：对手墓地虽然也公开，但浅模拟里的召还只读自己这一侧。
          entries: isMe
            ? list.map((r) => ({
              cardId: r.cardId,
              name: r.name,
              cost: Number(r.cost) || 0,
              // 身材与突进：浅模拟把召还物摆进战场要用。缺了它们，召还就只能退化成
              // 「广播一次入场、不占场面」，站场收益整段丢失（见 recordDestroyed 注释）。
              attack: Number(r.attack) || 0,
              maxHealth: Number(r.maxHealth) || 0,
              tribe: Array.isArray(r.tribe) ? [...r.tribe] : [],
              rush: r.rush === true,
            }))
            : [],
          extra: Math.max(0, Number(s.cemetery ?? 0)),        };
      })(),
      epRemaining: s.epRemaining,
      sepRemaining: s.sepRemaining,
      evolvedThisTurn: s.evolvedThisTurn,
      // 「本回合已经攻击过」是公开信息（对面看得见谁打过了），双方都透出。
      // 纹章的「若本回合未攻击」条件就靠它判定；不透出的话决策层算不出
      // 这条纹章这回合还会不会结算。
      attackedThisTurn: s.attackedThisTurn === true,
      // 「若为超进化已解禁的回合」条件的判据。公开信息（双方回合数都数得出来）。
      superEvolveUnlocked: s.superEvolveUnlocked === true,
      // 计数器是公开信息：连击=本回合已打出的牌数、魔力增幅=本局已用法术数，
      // 两者都能从「双方打出了什么」直接数出来，双方都透出。
      // 不透出的话决策层读不到 counters，effectiveCost / projectUnit 会静默退化成
      // 静态数值——不报错，只是斩杀算不准，这类失效最难发现。
      counters: { ...(s.counters ?? {}) },
    };
  };

  return {
    gameId: g.gameId,
    turn: g.turnBySide[g.activePlayer],
    // 视角化之后 `me`/`opponent` 不再是内部的座位名，而是「谁在看」的相对关系：
    // `activePlayer` 必须一起翻译，否则对手座位拿到的投影会说「我方回合」。
    activePlayer: g.activePlayer === viewer ? 'me' : 'opponent',
    mySeat: g.seat[viewer],
    me: sideView(viewer),
    opponent: sideView(other(viewer)),
    events: g.events.map((e) => ({ ...e })),
    // 上一个**已结束回回合**的完整事件流。
    //
    // `events` 是「本回合增量」，在 beginTurn 开头被清空，所以「我方回合结束时」那批
    // 事件（纹章 onTurnEnd 的 EMBLEM_TRIGGER、EMBLEM_EXPIRE、回合末自伤债……）在
    // END_TURN 之后的第一次投影里就已经看不见了。复盘要的正是那批事件：纹章到底有没有
    // 兑现，只能由结算方记账，事后从牌库/场面反推不出来。
    //
    // 因此归档上一回合而不改 events 的语义——infer.js 等既有读取方仍看到「本回合增量」。
    prevEvents: (g.prevEvents ?? []).map((e) => ({ ...e })),
    // 每侧最近一次「自己的回合结束」阶段结算的事件（见 resolveTurnEnd 的 evMark）。
    // 与 prevEvents 的区别是**不被下一回合覆盖**：prevEvents 只保留从上次 beginTurn
    // 到现在的增量，我方结束回合的那批事件在对手回合开始时就被冲掉了，于是
    // 「自己回合结束时纹章是否发动」在投影里从来没有可读的出处。这里按 side 各留一份。
    turnEndEvents: {
      me: ((g.turnEndEvents ?? {}).me ?? []).map((e) => ({ ...e })),
      opponent: ((g.turnEndEvents ?? {}).opponent ?? []).map((e) => ({ ...e })),
    },
    playedByOpponent: [...g.playedByOpponent],
  };
}

// ---------------------------------------------------------------- 工厂

/**
 * 造一个能真正推进回合的离线对局适配器。
 *
 * 对手契约与 mock.js 完全一致（readState / doAction），所以 game-loop 不需要区分二者。
 * 额外多出几个非标准方法（isOver / result / diagnostics / snapshot），只给离线自对弈脚本用。
 *
 * @param {object} opts
 * @param {object} opts.ruleset  loadRuleset() 的产物。必须注入，不在 adapter 里硬编码。
 * @param {object} opts.cards    loadCards() 的产物。用来把卡组里的卡名还原成可出场的牌。
 * @param {object[]} opts.decks  [我方卡组, 对手卡组]，取 data/decks/ 里的结构。
 * @param {((state: object, ruleset: object) => object|null)} [opts.opponentDecider]
 *   对手座位的决策函数。给定对手视角的投影，返回它这一步要做的动作。
 *   省略时对手用内置假 AI（规则驱动、无前瞻），与历史行为完全一致。
 *   给对局评估用：双方都走决策层，胜率才有区分度。
 */
export function createMockAdapter({
  ruleset,
  cards,
  decks,
  seed = 1,
  gameId = null,
  mySeat = 'first',
  maxTurns = 60,
  opponentDecider = null,
  sandbag = null,
  // 开局换牌：真实规则是起手 N 张里可自选任意张换掉、再从牌库补等量、换掉的洗回牌库。
  // 传 { keep: (handCard) => boolean } 启用，只作用于我方（对手是木桩/假 AI，换牌
  // 只会污染对照）。默认 null = 完全不换，既有 anchor 逐位不变。
  mulligan = null,
} = {}) {
  if (!ruleset) throw new Error('createMockAdapter 需要 ruleset：规则集注入是架构约束，不得在 adapter 里硬编码');
  if (!cards) throw new Error('createMockAdapter 需要 cards：卡组文件只有卡名，必须靠卡库还原成可出场的牌');
  if (!Array.isArray(decks) || decks.length < 2) {
    throw new Error('createMockAdapter 需要 decks: [我方卡组, 对手卡组]');
  }

  const rng = makeRng(seed);
  const diagnostics = [];
  const handSpec = ruleset.raw?.hand ?? {};
  // 整库登记一次 effects：场面单位只带 cardId，【进化时】效果靠 effectsFor(cardId) 取。
  // 单位不挂 effects 是性能选择——core/legality.js 每次动作都要克隆整个 state。
  rememberEffects(cards);
  const ctx = {
    uidSeq: 0,
    piles: {},
    hands: {},
    // 卡库与随机源都要进 ctx：护符/亡者检索类效果在结算期才需要查表与抽样，
    // 而结算函数只拿得到 ctx 与 g。
    cards,
    rng,
    // 对手座位的决策函数（null = 内置假 AI）。放 ctx 是因为真正用它的是
    // 回合推进里的 pickOpponentAction，那条链只拿得到 ctx。
    opponentDecider: typeof opponentDecider === 'function' ? opponentDecider : null,
    destroyed: { me: [], opponent: [] },  };
  const g = {
    gameId: gameId ?? `mock-game-${seed}`,
    mySeat,
    // 座位名是 'first'/'second'，不能用 other() 取反——other 是给 'me'/'opponent' 两个
    // 阵营用的，喂座位名只会返回 'me'，于是 g.seat.opponent 变成 'me'。
    // 进化门槛读的是 fromTurn[seat]，键名对不上就取到 undefined → Infinity，
    // 表现是对手整局一次都进化不了（BUG：座位接决策层后我方胜率虚高到 91%）。
    seat: { me: mySeat, opponent: mySeat === 'first' ? 'second' : 'first' },
    activePlayer: 'me',
    turnBySide: { me: 0, opponent: 0 },
    sides: {},
    events: [],
    prevEvents: [],
  turnEndEvents: { me: [], opponent: [] },
    playedByOpponent: [],
    over: null,  };
  for (const [side, deck] of [['me', decks[0]], ['opponent', decks[1]]]) {
    ctx.piles[side] = shuffle(buildPile(deck, cards, ruleset, diagnostics), rng);
    ctx.hands[side] = [];
    g.sides[side] = {
      name: side === 'me' ? '我' : '对手',
      heroClass: deck?.class ?? '中立',
      health: ruleset.leaderHealth,
      // 生命值最大值单独立一个字段：卡面能改它（「使主战者的生命值最大值±N」），
      // 改过之后当前血量被封到新上限之下，回血也只能回到新上限。
      maxHealth: ruleset.leaderHealth,
      resource: ruleset.resource.start,
      maxResource: ruleset.resource.start,
      spentThisTurn: 0,
      counters: {},
      board: [],
      // 护符留在场上占格（与随从共享 boardMax），所以活到之后的回合。
      amulets: [],
      // 纹章区：玩家级持久区，上限 ruleset.emblemMax（5），**不占场地格**。
      // 与护符的本质区别就在这里——护符吃 boardMax，纹章另算。
      emblems: [],
      fatigue: 0,
      epRemaining: ruleset.evolution?.epStart ?? 0,
      sepRemaining: ruleset.evolution?.sepStart ?? 0,
      evolvedThisTurn: false,
      // 由 beginTurn 按 ruleset 的解禁回合算出（见那里的说明），core 的 gate 读它。
      superEvolveUnlocked: false,
      // 后攻补偿「透支 PP」的侧状态，四个字段与 SWB-RL 引擎一一对应
      // （docs/swb-rl-findings.md §1.1，来自 resolution.py）：
      //   uses        —— 已经**真正花掉**的次数；启用后又退还的不算（_commit / _refund 的区别）
      //   pending     —— 已启用、当前那 1 点还悬着（PP 已 +1，但还没有哪次支付吃掉它）
      //   available   —— 手上还有一把「一次性钥匙」：启用即 false，退款或第 N 回合重解锁才回 true
      //   usedThisTurn—— 本回合已启用过（同一回合不许启停反复刷次数）
      // 先攻方也照样初始化：判定「后攻才有」是 legality/引擎的事，不是数据结构的事。
      extraPp: {
        uses: 0,
        pending: false,
        // 开局就有一把钥匙，但只有 ruleset 指定的那个座位有。
        // 先攻方若也初始化成 true，legality 会因为座位不符而不产生候选（不会出错），
        // 但 obs 的 available 位就会对先攻方撒谎——编码端不该承担这条规则。
        available: g.seat[side] === (ruleset.extraPp?.side ?? 'second'),
        usedThisTurn: false,
      },
    };
  }

  // ── 木桩模式（默认关闭）─────────────────────────────────────────────
  // 用途：把「对局胜负」这个变量从测速里摘掉，只量「最快几回合能把对手
  // 生命值最大值削到 OTK 线」。为此需要两件事：
  //   1. 双方主战者血量拉到打不死（maxHealth 仍是 leaderHealth，照常可被削）
  //   2. 对手场上放一个 0 攻、血量极大的木桩随从，给 `enemyFollowerRandom`
  //      这类随机/选择法术一个永远存在的目标，避免「没目标可打」导致空过
  // 传 `sandbag: { hp: 999, dummyHealth: 999999 }` 才生效；不传时零影响，
  // 所有既有对局与锚点逐位不变。
  if (sandbag && typeof sandbag === 'object') {
    const bagHp = Number(sandbag.hp) || 999;
    for (const side of ['me', 'opponent']) g.sides[side].health = bagHp;
    // checkOver 看到这个值就只回血、不判死（见 checkOver 里的沙袋分支）。
    g.sandbagHp = bagHp;
    if (sandbag.dummy !== false) {
      const dummyHp = Number(sandbag.dummyHealth) || 999999;
      // 借一张真实白板卡当壳：effectsOf 按 cardId 查登记表，凭空造 id 会拿到
      // undefined 效果树，虽然这里不要效果，但壳必须能在表里查到才不会在
      // 后续 keyword/grants 路径上炸。
      const dummy = {
        cardId: String(sandbag.dummyCardId ?? '10001110'),
        name: '木桩',
        cls: '中立',
        tribe: [],
        cost: 0,
        originalCost: 0,
        attack: 0,
        health: 1,
        attackTimes: 1,
        keywords: [],
      };
      const u = makeUnit(dummy, ruleset, 'opponent-sandbag', false, null);
      // makeUnit 会 projectUnit 一次，把血量重置成卡面值，这里覆盖回木桩值。
      u.attack = 0;
      u.health = dummyHp;
      u.maxHealth = dummyHp;
      u.canAttack = false;
      u.attacksLeft = 0;
      g.sides.opponent.board.push(u);
    }
  }

  if (diagnostics.length) {
    // 不静默：卡组与卡库对不上会让对局悄悄退化，必须能看见
    console.warn(`[mock-game] ${diagnostics.length} 处卡组/卡库不匹配：\n  ${diagnostics.join('\n  ')}`);
  }

  // 起手
  const startHand = handSpec.start ?? 4;
  const secondExtra = handSpec.secondPlayerExtra ?? 1;
  for (const side of ['me', 'opponent']) {
    const n = startHand + (g.seat[side] === 'second' ? secondExtra : 0);
    for (let i = 0; i < n; i += 1) {
      const c = ctx.piles[side].shift();
      if (c) ctx.hands[side].push(toHandCard(c, ruleset));
    }
  }

  // 开局换牌（mulligan）。必须放在起手之后、beginTurn 之前：换牌是开局动作，
  // 不能吃到首回合的抽牌与纹章时点。换掉的牌用同一个 rng 重洗回牌库，
  // 免得「换牌顺序」本身泄漏信息给后续抽牌。
  //
  // ⚠ **换牌的洗牌必须用派生 rng，不能直接吃主 `rng`**（2026-02 修正）。
  // 主 `rng`（L3420 `makeRng(seed)`）决定牌库初始顺序、后续所有抽牌与对手随机；
  // 换牌时若直接调 `shuffle(..., rng)`，就会**推进主 rng 状态**，导致「换牌」与
  // 「不换牌」两组的牌库顺序、对手行动全部平移 —— 那时候测出来的差值里混着
  // 「换了一整套随机流」的量，根本不是换牌策略的效果。
  // 实测证据：deck 142 `--mulligan-preset user` 8 seed × 60 局，A7 83.38 → 78.43、
  // heur 47.80 → 36.86，两臂同时暴跌而配对差反而变大（+35.58 → +41.57），
  // 这是「换了随机流」的典型形状，不是换牌本身的代价。
  // 派生种子固定异或一个常量，保证：① 不换牌时（`mulligan` 为 null）主 rng 一步不动，
  // 历史读数逐位可复现；② 换牌时主 rng 只在 L3455 那一次洗牌被推进过，
  // 所以对手决策随机（`ctx.rng`）与后续抽牌的 rng 消费与不换牌组**完全一致**。
  // 仍然会有差别的只有牌库本身的顺序 —— 换掉的牌必须重洗回库（否则玩家能预知牌库顶），
  // 那是换牌的语义本身，不是污染。
  if (mulligan && typeof mulligan.keep === 'function') {
    // 派生常数可被调用方覆盖（`mulligan.rngXor`），只为做「同一换牌策略、不同随机流」的
    // 敏感性实验：bench 的绝对胜率对 rng 消费模式异常敏感（见 STATUS.md §8.41），
    // 换个常数就能验证某次读数到底是策略效果还是伪随机相关。
    const mullXor = Number.isFinite(Number(mulligan.rngXor)) ? Number(mulligan.rngXor) >>> 0 : 0x9e3779b9;
    const mullRng = makeRng((Number(seed) ^ mullXor) >>> 0);
    const hand = ctx.hands.me;
    const keep = [];
    const toss = [];
    for (const hc of hand) (mulligan.keep(hc) ? keep : toss).push(hc);
    const want = hand.length;
    for (let i = 0; keep.length < want; i += 1) {
      const c = ctx.piles.me.shift();
      if (!c) break;
      keep.push(toHandCard(c, ruleset));
    }
    // 换掉的牌洗回牌库：用派生 rng，主 `rng` 不推进。
    ctx.piles.me = shuffle([...ctx.piles.me, ...toss], mullRng);
    hand.length = 0;
    for (const hc of keep) hand.push(hc);
  }

  if (g.seat.me === 'first') {
    beginTurn(g, ctx, ruleset, 'me');
  } else {
    // 我方坐后手位：座位上的先手方是对手，它得先走完自己的第一个回合，
    // 否则 readState() 会让我方既先行动、又拿着后手补偿（额外手牌与透支 PP），
    // 那样测出来的胜率是「谁拿到后手福利」，与策略强弱无关。
    beginTurn(g, ctx, ruleset, 'opponent');
    runOpponentTurn(g, ctx, ruleset);
    if (!g.over) beginTurn(g, ctx, ruleset, 'me');
  }

  return {
    name: 'mock-game',

    async readState() {
      // project 已经产出全新对象图（每个数组/单位/手牌都是新建的），再 structuredClone
      // 一遍是纯粹的重复深拷——实测 readState 占了整个吞吐的七成。保持 project 的
      // 「全扁平、零共享引用」不变量，这里就直接返回。
      return project(g, ctx, ruleset);
    },

    async doAction(action) {
      if (g.over) return { ok: false, note: `对局已结束: ${g.over.winner}` };
      if (g.activePlayer !== 'me') return { ok: false, note: 'not_my_turn' };

      const r = applyToSide(g, 'me', action, ruleset, ctx);
      if (!r.ok) return { ok: false, action, note: r.note };

      if (action?.type === 'END_TURN' && !g.over) {
        // 对手的整回合在这里内部跑完，于是 readState() 永远只看得到「轮到我方」的局面，
        // 也不需要 readState 带副作用。
        beginTurn(g, ctx, ruleset, 'opponent');
        const acted = runOpponentTurn(g, ctx, ruleset);
        if (!g.over) {
          beginTurn(g, ctx, ruleset, 'me');
          if (g.turnBySide.me > maxTurns) {
            g.over = { winner: 'draw', reason: 'max_turns_reached' };
          }
        }
        return { ok: true, action, note: `对手执行了 ${acted} 个动作` };
      }

      return { ok: true, action };
    },

    // ---- 以下为非标准扩展，仅供离线自对弈脚本使用 ----
    isOver: () => g.over !== null,
    result: () =>
      g.over
        ? {
            ...g.over,
            turns: { ...g.turnBySide },
            // 终局双方血量/上限：诊断「输在被打死还是输在打不死对面」要用。
            // 只新增字段，不参与任何胜负或奖励判定，所以历史口径逐位不变。
            health: {
              me: g.sides.me.health,
              opponent: g.sides.opponent.health,
              meMax: g.sides.me.maxHealth,
              opponentMax: g.sides.opponent.maxHealth,
            },
            fatigue: { me: g.sides.me.fatigue ?? 0, opponent: g.sides.opponent.fatigue ?? 0 },
            // 对手座位的决策层被结算拒绝的次数/原因（见 runOpponentTurn）。
            // 接了决策层的对局里这不是噪音：拒绝率不为 0 就说明投影与内部不一致。
            rejects: ctx.opponentRejects ?? 0,
            lastReject: ctx.lastOpponentReject ?? null,
            deciderErrors: ctx.deciderErrors ?? 0,
          }
        : null,
    diagnostics: () => [...diagnostics],
    /**

 
 
 
 
 * 非标准扩展：直接把一个纹章放进某一方的纹章区。
 
 
 
 
 *
     * 只给离线探针/自对弈用——正常对局里纹章一律由 emblemGain op 授予。
     * 单独立这个口子是因为：要验证「纹章在自己回合开始/结束时怎么结算」，就得先让
     * 某个纹章上场；而靠抽到授予卡再打出来，测试会跟着牌序走，那种脆弱性恰好会把
     * 真正的回归掩盖掉。它不改任何规则，只是省掉抽牌这一步。
     */
    grantEmblemTo: (side, name) => {
      const s = g.sides?.[side];
      if (!s) return { gained: false, reason: 'no_side' };
      const def = emblemDef(name);
      const r = gainEmblem(s, def, ruleset);
      if (r.gained) g.events.push({ type: 'EMBLEM_GAIN', side, name });
      return r;
    },
    /**
     * 非标准扩展：把某一方的一个计数器直接写成指定值。
     *
     * 只给离线探针用。【奥义_N】/【解放奥义_N】的门槛读的是 counters.evolved
     * （见 core/dynamic.js 的 gateCore），而对局里攒到 15 次进化要打很久；
     * 探针要验的是「门槛一旦成立，效果怎么结算」，不是「怎么攒到 15」。
     * 它不改任何规则，只是省掉攒计数这一步——与 grantEmblemTo 同一性质。
     */
    setCounterTo: (side, name, value) => {
      const s = g.sides?.[side];
      if (!s) return false;
      if (!s.counters) s.counters = {};
      s.counters[name] = Number(value) || 0;
      return true;
    },
    /**
     * 非标准扩展：把某一方的 PP 直接写满到指定值（同时抬上限）。

 
 
 
 
 *
 
 
 
 
 * 只给离线探针用。对局首回合只有 1 点 PP，探针要打的是 5~6 费的卡；
 
 
 
 
 * 靠 END_TURN 攒点会顺带跑掉对手整回合、把局面搅乱，反而让断言跟着牌序走。
 
 
 
 
 */
    setResourceTo: (side, value) => {
      const s = g.sides?.[side];
      if (!s) return false;
      const n = Math.max(0, Math.trunc(Number(value) || 0));
      s.maxResource = n;
      s.resource = n;
      s.spentThisTurn = 0;
      return true;
    },
    /**
     * 非标准扩展：把某一方主战者的血量写成指定值。
     *
     * 只给离线探针用。满血时「回复 N 点」不改变任何可观测状态，
     * 想验证回复真的结算了，得先把血打下去——这里直接给探针一个造受伤局面的口子。
     */
    setLeaderHealth: (side, value) => {
      const s = g.sides?.[side];
      if (!s) return false;
      s.health = Math.max(0, Math.trunc(Number(value) || 0));
      return true;
    },
    /**
     * 非标准扩展：把某一方场上第 index 只随从的**当前血量**写成指定值（不动上限）。
     *
     * 只给离线探针用，理由与 setLeaderHealth 相同但更窄：有些卡面的目标是
     * 「**受伤的**随从」（10341120 风雪龙人），判据是「当前血量 < 上限」。
     * 满血摆上去的单位怎么打都造不出这个状态，而靠真实战斗去蹭伤会让断言
     * 跟着攻击结算、屏障、交战顺序一起漂移。这里只写当前血量，上限保持原样，
     * 否则单位就不再是「受伤」而是「被削弱」，测的就不是同一件事了。
     */
    setUnitHealth: (side, index, value) => {
      const s = g.sides?.[side];
      const u = Array.isArray(s?.board) ? s.board[Number(index)] : null;
      if (!u) return false;
      u.health = Math.max(0, Math.trunc(Number(value) || 0));
      return true;
    },
    /**
     * 非标准扩展：把一张库里的卡直接塞进某一方手牌。
     *

 
 
 
 
 * 同样只给探针用。靠抽牌凑到目标卡会让断言跟着牌序走，脆弱性反而盖住真回归。
 
 
 
 
 */    putInHand: (side, cardId, patch = null) => {
      const c = cardEntry(cards, cardId);
      if (!c) return null;
      const h = toHandCard(c, ruleset);
      // 可选第三参：模拟「这张牌在手牌里已经被改造过」——handBuff 的身材、
      // handKeyword 的关键词、handCost 的费用。不这么给口子，「返回牌组不重置改造」
      // 只能靠进化时的 handBuff 卡（10741120 / 10853110）再造一张改造手牌，
      // 测试就得跟着 EP 和牌序走。它不改任何规则，只是省掉「先改造一次」这一步。
      if (patch && typeof patch === 'object') {
        if (Number.isFinite(Number(patch.attack))) h.attack = Number(patch.attack);
        if (Number.isFinite(Number(patch.health))) h.health = Number(patch.health);
        if (Number.isFinite(Number(patch.cost))) h.cost = Number(patch.cost);
        if (Array.isArray(patch.keywords)) h.keywords = [...patch.keywords];
        if (patch.tempCostBase != null) h.tempCostBase = Number(patch.tempCostBase);
      }
      ctx.hands[side].push(h);
      return h.name;
    },
    /**
     * 非标准扩展：把一张库里的随从**直接放到某一方场上**（不触发入场曲）。
     *
     * 只给离线探针用。有些效果的方向是「对手的随从被弹回/被破坏」，而探针是
     * 离线点名的、只控制自己一方——想让对手场上站着指定的人，只能靠这个口子，
     * 否则断言就得依赖对手 AI 的牌序。刻意不触发入场曲：探针要的是干净的样本。
     */
    putUnit: (side, cardId) => {
      const c = cardEntry(cards, cardId);
      if (!c) return null;
      const s = g.sides?.[side];
      if (!s || !Array.isArray(s.board)) return null;
      const u = makeUnit(toHandCard(c, ruleset), ruleset, `${side}-${ctx.uidSeq++}`, false, null);
      s.board.push(u);
      return u.name;
    },
    /**
     * 非标准扩展：清空某一方的手牌。
     *
     * 只给离线探针用，且这里必须解释清楚为什么不能靠「先打掉几张牌」代替：
     * 手牌上限（9）是**真实规则**——手牌满时「加入手牌」的卡会被弃置，引擎照此
     * 实现（core/tohand.js 的 cap 检查）。而要验的恰恰是「检索到手、再复制召唤」
     * 这条链，手牌一满第一步就静默失败，测出来的是上限而不是效果。
     * 它不改任何规则，只是给探针一个腾出手牌格的口子。
     */
    clearHand: (side) => {
      const h = ctx.hands?.[side];
      if (!Array.isArray(h)) return 0;
      const n = h.length;
      h.length = 0;
      return n;
    },
    /**
     * 非标准扩展：清空某一方的战场（随从区，不动护符区）。
     *
     * 只给离线探针用，理由与 clearHand 同构但更硬：凡是「随机/指定的N只」的效果，
     * 抽池都按血量-攻击排序（core/damage.js 的 pickTargets），对手 AI 自己铺出来的
     * 随从会**混进同一批候选**。探针放三只样本、断言「正好2只被贴」时，被判中的
     * 可能是 AI 那几只，样本一只都没动——看起来像「效果没结算」，其实是抽池被污染。
     * 这里不改任何规则，只是把候选池收敛到探针放进去的那几只。
     */
    clearBoard: (side) => {
      const s = g.sides?.[side];
      if (!s || !Array.isArray(s.board)) return 0;
      const n = s.board.length;
      s.board.length = 0;
      return n;
    },
    /**
     * 非标准扩展：把一张库里的**护符**放到某一方的护符区（不触发任何时点）。
     *
     * 只给离线探针用。护符不在 board 里而是独立数组（`s.amulets`），putUnit 放不进去；
     * 而「破坏自己的护符」这类卡面（10664110 崇高的憎恶·康蒂玛）没有这个口子就
     * 只能等牌序摸到护符才能测。护符在卡库里 life 恒为 0，所以这里也不给它血量——
     * 与真实召唤路径（summonAmuletByRoster）保持同一形态。
     */
    putAmulet: (side, cardId) => {
      const c = cardEntry(cards, cardId);
      if (!c || c.type !== 'amulet') return null;
      const s = g.sides?.[side];
      if (!s || !Array.isArray(s.amulets)) return null;
      const a = makeUnit(toHandCard(c, ruleset), ruleset, `${side}-${ctx.uidSeq++}`, false, null);
      a.cardType = 'amulet';
      a.canAttack = false;
      // 与真实召唤路径同一出处：倒计数在 effects.countdown，不在卡面字段上。
      const cdv = Number(effectsOf(c)?.countdown);
      if (Number.isFinite(cdv) && cdv > 0) a.countdown = cdv;
      initEarthSigil(a, ruleset);
      s.amulets.push(a);
      return a.name;
    },
    /**
     * 非标准扩展：把一张库里的卡塞到某一方牌库顶（不触发任何时点）。
     *
     * 只给离线探针用。「使自己的牌组中费用为1、3、5、7、9的卡牌消失」这类牌库级
     * 效果（10543110 破灭屠戮者）没有这个口子，就只能赌开局牌序里恰好有那几种费用
     * 的卡——X 于是变成随机数，「分配了 X 点伤害」只能断言「打了没有」，测不出对错。

 
 
 
 
 * push 到末尾 = 牌库顶，不打乱靠前那几张既有的抽牌顺序。
 
 
 
 
 */    putDeck: (side, cardId) => {
      const c = cardEntry(cards, cardId);
      if (!c) return null;
      const pile = ctx.piles?.[side];
      if (!Array.isArray(pile)) return null;
      pile.push(c);
      return { name: c.name, cost: Number(c.cost) };
    },
    /** 牌库当前各张的原始费用（顺序即抽牌顺序）。与 putDeck 配对，只在离线分析用。
 */    deckCosts: (side) => (ctx.piles?.[side] ?? []).map((c) => Number(c.cost)),
    /**
     * 非标准扩展：牌库当前内容的可读视图（顺序即抽牌顺序）。
     *
     * 与 deckCosts 配对的观测口：deckCosts 只看得出费用变了，看不出「被 +2/+2 过的牌
     * 洗回牌库后身材有没有被抹掉」——而 toHandCard 是从库条目读 atk/life 的，
     * 所以牌库里那一条就是唯一判据。只在离线探针用，不喂给决策层。
     */
    deckEntries: (side) =>
      (ctx.piles?.[side] ?? []).map((c) => ({
        name: c.name,
        cost: Number(c.cost) || 0,
        atk: Number(c.atk) || 0,
        life: Number(c.life) || 0,
        keywords: Array.isArray(c.keywords) ? [...c.keywords] : [],
      })),
    /**
 
 
 
 
 * 非标准扩展：清空某一方的牌库。
 
 
 
 
 *
 
 
 
 
 * 只给离线探针用，理由与 clearBoard 同构：「使牌组中费用为1、3、5、7、9的卡牌
 
 
 
 
 * 消失」的 X 取决于牌库**里究竟有哪几张**，开局随机牌库会让 X 每局不同——那样
 
 
 
 
 * 只能断言「有伤害」，钉不住数字。这里只是把牌库收敛到探针放进去的那几张，
 
 
 
 
 * 不改任何规则（清空后不抽牌，不会触发疲劳）。
 
 
 
 
 */    clearDeck: (side) => {
      const pile = ctx.piles?.[side];
      if (!Array.isArray(pile)) return 0;
      const n = pile.length;
      pile.length = 0;
      return n;
    },
    /**
     * 非标准扩展（离线训练木桩用）：确保某一方场上存在一只不会攻击的无限血量木桩随从，
     * 用于提供送怪（触发谢幕曲/进墓地）和法术/战吼合法目标；同时可选将主战者回满至当前上限。
     */
    syncTrainingDummy: (side, opts = {}) => {
      const s = g.sides?.[side];
      if (!s) return false;
      const healToMax = opts.healToMax !== false;
      if (healToMax && s.health > 0) {
        s.health = Math.max(1, Number(s.maxHealth) || ruleset.leaderHealth);
      }
      const atk = Number.isFinite(Number(opts.attack)) ? Number(opts.attack) : 8;
      const hp = Number.isFinite(Number(opts.health)) ? Number(opts.health) : 999;
      const name = String(opts.name ?? '训练木桩');
      if (!Array.isArray(s.board)) s.board = [];
      let d = s.board.find((u) => u && u.isTrainingDummy === true);
      if (!d) {
        // 清理被变身（如阿罗变壮丽大神隼）或残留的木桩体，保持场上干净的 1 只木桩
        s.board = s.board.filter((u) => u && u.isTrainingDummy !== true && String(u.uid ?? '').indexOf('dummy-') !== 0);
        d = {
          uid: `dummy-${ctx.uidSeq++}`,
          cardId: '99999999',
          name,
          cost: 9,
          originalCost: 9,
          type: 'follower',
          attack: atk,
          health: hp,
          maxHealth: hp,
          keywords: ['无法攻击随从或主战者'],
          grants: ['cannotAttack'],
          tempGrants: [],
          canAttack: false,
          hasAttackedThisTurn: true,
          evolved: false,
          superEvolved: false,
          attackTimes: 1,
          attacksPerTurn: 1,
          counters: {},
          tribe: [],
          isTrainingDummy: true,
        };
        s.board.push(d);
      } else {
        d.attack = atk;
        d.health = hp;
        d.maxHealth = hp;
        d.canAttack = false;
        d.hasAttackedThisTurn = true;
      }
      return true;
    },
    /**
     * 非标准扩展（离线严苛木桩用）：真实破坏某一方场上全部随从（结算墓地与谢幕曲，模拟对手清场）。
     */
    destroyBoard: (side) => {
      const s = g.sides?.[side];
      if (!s || !Array.isArray(s.board) || s.board.length === 0) return 0;
      const dying = s.board.splice(0, s.board.length);
      const isMe = side === 'me';
      settleDeaths(g, isMe ? 'opponent' : 'me', {
        foeDeaths: isMe ? dying : [],
        selfDeaths: isMe ? [] : dying,
      }, ruleset, ctx);
      return dying.length;
    },
    /** 完整内部视图（含双方手牌与牌库），只在离线分析用，绝不能喂给决策层。
 */    snapshot: () => cloneState(project(g, ctx, ruleset)),
    turnCounts: () => ({ ...g.turnBySide }),  };}
