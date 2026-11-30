// 前瞻的第三种形态：rollout（截断到「本回合结束」）。
//
// 三种形态的谱系，差别只有「下一步之后看多远」：
//   heuristic —— 不看。只算这一步的净变化（`heuristic.js` 的 scoreAction）。
//   search    —— 看一步。扣掉对手用现有随从能换回多少（`search.js` 的 opponentSwing）。
//   rollout   —— 看本回合到底。沿着「继续打」走到收手，用 Φ(终局局面) 当分数。
//
// 为什么加深只能走 rollout、不能走 minimax：对手的手牌不可见（投影里只有
// `handCount`，没有内容），枚举不出对手的真实选项。深度加在对手那一侧，加出来
// 的是一棵假的树——每个分支都是我自己编的对手动作。能真心加深的只有「我自己的
// 回合内，还有多少后续」。这与 SWB-RL 实测过的结论是同一件事：它们的 1-ply
// clone 前瞻因为成本被否掉，而从没实现过 MCTS（见 docs/swb-rl-findings.md）。
//
// 截断点选「本回合结束」而不是固定的 d 步：回合边界是这个游戏里唯一自然、且
// **信息完全可见**的截断点——我的手牌、资源、场面全可见，对手的全不可见。固定
// d 步会停在半个回合的中间，评估的不是任何一个真实存在的局面。
//
// ⚠️ 模拟走的是 `applyActionLocally`（浅模拟）。它**不结算**抽卡、赋予关键词、
// 破坏、回复、光环、谢幕曲（见 legality.js 该函数的说明）。因此 rollout 出来的
// 终局是一个**近似**局面，绝对精度不可信。它只用于**候选之间的相对排序**：
// 两个候选的差别通常就在「留下什么场面、对面掉了多少血」，而这两项恰好是浅
// 模拟结算得最准的两项。绝不要拿它的分数去预测胜负或折算胜率。
//
// 也因此，「破坏不结算」意味着模拟场面可能残留 0 血随从，`positionValue` 会按
// 活着的随从定价——它在真实状态上是 no-op（真实状态没有 0 血随从），在模拟状态
// 上则是必须的过滤。

import { enumerateActions, applyActionLocally } from '../core/legality.js';
import { effectsOf } from '../core/effects.js';
import { scoreAction, positionValue, handValue } from './heuristic.js';
import { opponentSwing, chooseIndex, POLICIES } from './search.js';
import { bestAttackPlan } from './allocator.js';

export const ROLLOUT = {
  /** 单次 rollout 的步数上限。防浅模拟里的异常局面把一步决策拖成死循环。 */
  maxSteps: 12,
  /** 对手反击的折算比例，与 `search.js` 的 `SEARCH.threatWeight` 同值。 */
  threatWeight: 0.5,
  /** 与 `VALUE.lethal` 同量级：到这个尺度已经分出胜负，不再做威胁修正。 */
  lethal: 1000,
};

/**
 * 卡号 → 「这张牌打出去能贡献几点连击」。
 *
 * 引擎事实（`data/rulesets/svwb.json` + `mock-game.js` 的 PLAY_CARD 分支）：`combo` 是
 * `scope:'turn'`、`inc:{on:'PLAY_CARD'}`，由引擎自动累加，且**累加在入场曲之前** ——
 * 所以打出第 N 张时，效果侧读到的连击就是 N（本卡算进自己的连击）。
 * 本条尤其重要：所有用 `state.me.counters.combo` 和门槛相减来算「还差几点」的地方，
 * `state` 是**动作前**的计数（不含本卡），缺口按 `min - combo - 1` 才对；
 * 写成 `min - combo` 会系统性高估缺口 1 点，表现为过度垫脚。
 *
 * 任何牌打出都记 1 点，与卡面文字无关。唯一能多记的是卡自带
 * `counter:[{name:'combo'}]` op 的牌（结算后再 +amount）—— 全库 982 张里只有 3 张：
 * `10011120` ストレイビーストマン / `10712120` 弓兵の采配者 / `10714110` アナテマ。
 * 所以这张表记的是「这张牌 + 它顺带生成的 0~N 张可打出的 token」，
 * 表里没有的牌一律视为 1（本体那 1 点），但只在需要**比较同回合多张牌**时才用到，
 * 缺项不会让它变成「非 combo 牌」。审计脚本：tools/audit_combo.mjs。
 *
 * **为什么在模块作用域**：`rolloutTo` 的内层贪心也要判断「这一步能不能跨过 combo 门槛」，
 * 而它原先定义在 `scoreCandidatesRollout` 内部，出不了那个函数的作用域。
 */
const ANATHEMA_COMBO_GAIN = new Map([
  [10714110, 2], // 操量的安纳提玛：本体 1 + 卡自带 counter op 1（全库仅 3 张有这种 op）
  [10814110, 1], // 离合有终·赛德斯&梅希亚：本体 1，无 token、不额外产连击
  [10912110, 2], // 根延刺客：本体 + 手牌妖精
  [10514120, 3], // 虫风花·魅禄：本体 + 手牌妖精 ×2
  [10714120, 3], // 冰界鹿王：本体 + 森林的奥秘 ×2
  [10913110, 1], // 枝叶小弟头
  [10911110, 1], // 发芽组员
  [10503210, 1], // 大游戏世界
  [90011110, 1], // 妖精（token）
  [90011310, 1], // 森林的奥秘（token，0 费 —— 打出即可白拿 1 点连击）
]);

/** 本回合连击门槛：deck 130 的 combo 收益卡几乎全部 gate 在 `combo >= 3`。 */
const COMBO_GATE_MIN = 3;

/**
 * 打出这张牌**当回合立刻**加多少连击 = 本体 1 点 + 卡自带的 `counter` op。
 *
 * 与上面的 `ANATHEMA_COMBO_GAIN` 是**两个不同的问题**，不能混用：
 *   · `ANATHEMA_COMBO_GAIN` 回答「打这张能吃满多少连击」，把顺带生成本回合能再打出的
 *     token 也算进去（魅禄 3 = 本体 + 手牌妖精 ×2），用于比较「哪张牌更值得当燃料」；
 *   · 本表回答「打出这一张之后，`state.me.counters.combo` 变成几」，用于判断
 *     「这一步能不能跨过 combo 门槛」。妖精只是**进了手牌**，还要再打出去才算，
 *     所以魅禄的立即值是 1 而不是 3 —— 混用会让「打魅禄」被误判成一步跨过门槛。
 *
 * 全库 982 张里带 `counter:[{name:'combo'}]` op 的只有 3 张
 * （`10011120` / `10712120` / `10714110`），deck 130 里只用到安纳提玛。
 */
const IMMEDIATE_COMBO_GAIN = new Map([
  [10714110, 2], // 操量的安纳提玛·达斯特迪兹：本体 1 + 卡自带 counter op 1
]);

/**
 * 自带 `combo >= 3` 收益、但**只有在达标那一刻打出才兑现**的牌。
 *
 * 为什么必须单独列：光看「这一步跨过了 combo 3」不够 —— 任何一张牌在 combo=2 时打出都会
 * 让计数变成 3，但只有下面这几张会把 combo 3 变成实际收益。实测（t5 seed 20307615）：
 * 只按「跨门槛」加分时，莫埃尔（无条件抽 1，与 combo 无关）和发芽组员（`onPlay.draw`
 * 才 gate 在 combo>=3）拿到**完全相同**的加分，于是发芽依旧选不上。
 *
 * 表内依据（`data/cards/sv-cards.json` 实读，审计脚本 tools/audit_combo.mjs）：
 *   · `10911110` 発芽の組員：`onPlay.draw` 带 `gate combo>=3`；
 *   · `10913110` 枝葉の舎弟頭：`onPlay.draw` 抽 2，gate 在 combo>=3；
 *   · `10712110` 緑風のレイピア使い：**不是**抽牌，是 `onPlay.grant` 给自身疾驰，
 *     同样 gate 在 combo>=3 —— 「没到 3 打出去就是白板 2/2」，所以同属门槛卡；
 *   · `10913310` 緋岸橙酔：破坏随从 + 抽 1，且 `handActive.onTurnEnd` 在 combo>=3 时自降 1 费
 *     （它是法术，`atk/life = 0/0`，永远不会站场，故 `comboFiredBias` 不数它）。
 * 不含 `10513310` 優雅なる虫風花 —— 它的抽牌按 `countSpec: combo` **线性缩放**，没有门槛，
 * 「跨过 3」对它不是兑现点；也不含 `10811130` 莫埃尔 / `10814110` 赛德斯的无条件抽牌。
 */
const COMBO_GATE_CARDS = new Set([
  10911110, // 发芽组员（1 费，连击3 抽 1）
  10913110, // 枝叶小弟头（2 费，连击3 抽 2）
  10712110, // 绿风细剑师（2 费，连击3 获疾驰）
  10913310, // 绯岸橙醉（4 费法术，连击3 手牌减费）
]);

/** 结束回合的动作名由规则集声明，不硬编码字面量（与 enumerateActions 同口径）。 */
function endTurnType(ruleset) {
  return (
    Object.entries(ruleset?.raw?.actionTypes ?? {}).find(([k, v]) => !k.startsWith('_') && v.alwaysLegal)?.[0] ??
    'END_TURN'
  );
}

/**
 * 「打出这一张能否**跨过** combo 门槛」的加分（跨不过就是 0）。
 *
 * 为什么需要它：`heuristic.scoreAction`（`rolloutTo` 的内层贪心）只算**这一步的净变化**，
 * 它看不见「本回合连击到 3 之后，手里那张 gate 卡才会抽牌」这种**跨卡牌的时序收益**。
 * 于是内层贪心会在 combo=2 时优先打「无条件抽 1」的莫埃尔，而不是「combo>=3 才抽 1、
 * 但有突进」的发芽组员 —— 两者叶面同为 1/1 站场、同样抽 1，`scoreAction` 判不出来，
 * 而这次的先后顺序恰恰决定 combo 3 的收益有没有兑现。
 *
 * 只在**跨过**那一步给分（`pre < min <= pre + gain`），不重复计：
 * 已经 combo>=3 之后再打的 gate 卡由它自己的抽牌效果体现，不该再拿一次。
 */
/**
 * 叶面口径的连击兑现奖励：rollout 走完之后，若本回合连击已达门槛、且兑现卡**留在了场上**，
 * 说明这条线真的把 `combo >= 3` 换成了收益（而不是把连击打满却没人受益）。
 *
 * 为什么要叶面这一层，而不只靠 `comboCrossBias`：`comboCrossBias` 只奖励「跨过门槛那一刻」，
 * 它能让 rollout 内部**产生**「安娜 → 发芽」这条线（实测叶面确实变了），但候选之间仍然
 * 按叶值排序 —— 而叶值只看得到「场上几个单位/多少场攻/几张手牌」。连击兑现的收益
 * （发芽那一次抽牌已经折进 `x.myHandCount`，且权重是负的 −1.917）在叶面上是**减分**的，
 * 于是即便路线走对了，最终排序也不会翻。本项就是补这个缺口。
 *
 * 只数**随从**形态的兑现卡：绯岸橙醉是 4 费法术，打完就进墓地，不会留在场上；
 * 它的收益（抽 1）照旧由手牌数体现。
 */
export function comboFiredBias(state, dose) {
  if (dose === 0) return 0;
  const combo = Number(state?.me?.counters?.combo ?? 0) || 0;
  if (combo < COMBO_GATE_MIN) return 0;
  let n = 0;
  for (const u of state?.me?.board ?? []) {
    const cid = Number(u?.cardId ?? u?.id ?? 0);
    if (cid && COMBO_GATE_CARDS.has(cid)) n += 1;
  }
  return n * dose;
}

export function comboCrossBias(state, action, dose) {
  if (dose === 0 || action?.type !== 'PLAY_CARD') return 0;
  const hc = playedCard(state, action);
  const cid = hc ? Number(hc.cardId ?? hc.id) : 0;
  // 只有自带 combo 门槛收益的牌才算「兑现」—— 否则任何一张牌都会被当成兑现点。
  if (!cid || !COMBO_GATE_CARDS.has(cid)) return 0;
  // 引擎在入场曲之前就把本卡的连击加上了，所以 state 里的 combo 是**动作前**的值。
  const pre = Number(state?.me?.counters?.combo ?? 0) || 0;
  if (pre >= COMBO_GATE_MIN) return 0;
  const after = pre + (IMMEDIATE_COMBO_GAIN.get(cid) ?? 1);
  return after >= COMBO_GATE_MIN ? dose : 0;
}

/**
 * 这两个纹章挂靠的**卡牌本体** id：安娜提玛（10714110）与冰界鹿王（10714120）。
 *
 * 注意口径：投影里 `me.emblems[i].grantCardId` 放的是**卡牌本体 id**，不是 emblems.json 里
 * 那条纹章记录的 `effectId`（10714112 / 10714122）。第一版按 effectId 写，结果 3840 局
 * 逐位不变 —— 因为 `hit` 恒为 0（实测 814 个叶面里 364 个有纹章，id 全是 10714110/10714120）。
 * 两个都留着当兼容集合，反正不冲突。
 */
const EMBLEM_COMBO_IDS = new Set(['10714110', '10714120', '10714112', '10714122']);

/**
 * 叶面口径的「本回合连击达标 ⇒ 纹章会付钱」奖励。
 *
 * 为什么 `comboFiredBias` 覆盖不到这件事（这是它的精确缺口）：
 *   `comboFiredBias` 要求「场上有 COMBO_GATE_CARDS 里的兑现随从」。但纹章触发**不需要任何兑现卡**
 *   —— 只要回合结束时 `combo >= 3` 且我方纹章区里有安娜/鹿王纹章，`onTurnEnd` 就会付钱
 *   （牌库全体 +1/+1，或回收一张森林的奥秘）。
 *
 * 于是出现用户指出的那种打法错误（T7）：手上有安娜纹章、本回合还没打满 3 连击，候选里
 * 「超进化鹿王（1 费牌 +1 连击，6 费吃掉整回合）」和「大游戏世界 → 天使 → 虫风花（3 张牌 = 3 连击）」
 * 在叶面上没有区别 —— 前者场攻高得多，于是选前者，纹章这一回合白丢。
 * 鹿王只贡献 **1** 点连击（它不是一次性加 3），所以 6 费单张永远凑不到 3，纹章不触发。
 *
 * 本项只数纹章数（`stacking: ignore` ⇒ 实际最多 2 个不同纹章），不乘层数。
 * 缺口只补「combo 达标」这一半：纹章是否真的付钱还取决于对手回合，那部分交给 V。
 */
export function emblemComboBonus(state, dose) {
  if (dose === 0) return 0;
  const combo = Number(state?.me?.counters?.combo ?? 0) || 0;
  if (combo < COMBO_GATE_MIN) return 0;
  const zone = Array.isArray(state?.me?.emblems) ? state.me.emblems
    : (Array.isArray(state?.me?.emblemZone) ? state.me.emblemZone : null);
  if (!zone) return 0;
  let n = 0;
  for (let i = 0; i < zone.length; i += 1) {
    const e = zone[i];
    if (!e || typeof e !== 'object') continue;
    const gid = String(e.grantCardId ?? e.cardId ?? '');
    if (gid !== '' && EMBLEM_COMBO_IDS.has(gid)) n += 1;
  }
  return n * dose;
}

/**
 * 浅模拟里「跳过对手回合、直接摆出我方下一回合的起点」。
 *
 * 为什么要自己合成而不是调 `beginTurn`：`src/adapter/mock-game.js` 的 `beginTurn`
 * 是 `g` 上的内部函数，不导出，且它要一整套 ctx/事件/计时相位。而浅模拟能表达的
 * 只有下面四件事，多做的都是假精度。
 *
 * 反过来说，这四件事**必须**做，否则跨回合 rollout 会退化成「同一个回合打两遍」：
 *   1. 手方翻回我方 —— `applyActionLocally` 的每个分支都硬编码作用在 `s.me` 上，
 *      手方停在 `'opponent'` 时 `enumerateActions` 会拿对手的动作去打到我方身上。
 *   2. PP 回合恢复 —— `ruleset.resource` 声明 `perTurn: 1, max: 10, carryOver: false`
 *      ⇒ 每回合 +1、封顶 10、不结转。不做这一步下一回合就只能打 0 费牌。
 *   3. 抽 1 张 —— 浅模拟不落牌库内容，所以只扣 `deckCount`（与 legality.js 的 simDraw
 *      同口径）；牌库空则计疲劳伤害。
 *   4. 攻击次数重置 —— 否则上一回合已经攻过的随从下一回合仍然「不能打」。
 *
 * 故意**不**做的：对手回合的任何结算（伤害/铺场/解场）。`applyActionLocally` 根本
 * 无法结算对手视角，凭空造只会虚增对手威胁；叶值层的 `opponentSwing` 本来就统一
 * 计这笔账，所以跨回合候选与不跨回合候选的对手威胁口径一致。
 * 进化点也故意不增长（宁可低估我方资源，也不给跨回合候选白送进化点）。
 *
 * @param {object} s `applyActionLocally` 产出、手方已翻到对手的状态（会被原地改写）
 * @returns {object} 同一个对象
 */
function beginMyNextTurnShallow(s) {
  if (!s || !s.me) return s;
  s.activePlayer = 'me';
  s.turn = (Number(s.turn) || 0) + 2;

  const ppCap = Math.min(10, (Number(s.me.resource) || 0) + 1);
  s.me.resource = ppCap;

  const deckN = Number(s.me.deckCount);
  if (Number.isFinite(deckN)) {
    if (deckN > 0) s.me.deckCount = deckN - 1;
    else {
      s.me.fatigue = (Number(s.me.fatigue) || 0) + 1;
      s.me.health = (Number(s.me.health) || 0) - s.me.fatigue;
    }
  }

  for (const u of Array.isArray(s.me.board) ? s.me.board : []) {
    u.hasAttackedThisTurn = false;
    u.attacksLeft = Number(u.attacksPerTurn) || 1;
    // 召唤病只持续到自己的下一个回合开始，所以这里一律恢复可攻击。
    if (u.canAttack === false) u.canAttack = true;
  }
  for (const c of Array.isArray(s.me.hand) ? s.me.hand : []) {
    if (c.fusedThisTurn) c.fusedThisTurn = false;
  }
  return s;
}

/**
 * 从 `state` 起，用同一套策略把本回合打完，返回停下时的局面。
 *
 * 遇到 END_TURN 就**停而不应用**：应用它会翻转手方、跑一整套回合结束结算，
 * 既贵（那是 legality.js 里最长的分支），又把状态切成对手视角——而我们要估的
 * 正是「我方本回合收手时的局面」。
 *
 * @param {import('../core/types.js').GameState} state
 * @param {object} ruleset
 * @param {{steps?: number, inner?: 'heuristic'|'search', threatWeight?: number,
 *          innerHandWeight?: number}} [opts]
 * @returns {{state: Object, steps: number}}
 */
export function rolloutTo(state, ruleset, opts = {}) {
  const maxSteps = Math.max(0, Math.trunc(Number(opts.steps ?? ROLLOUT.maxSteps) || 0));
  const inner = opts.inner === 'search' ? 'search' : 'heuristic';
  const threatWeight = Number(opts.threatWeight ?? ROLLOUT.threatWeight);
  // 内层手牌项：默认 0（不改既有行为）。非 0 时给内层打分补上「手牌差 × 权重」，
  // 于是贪心续手自己也会在乎「这张牌该不该留住」，而不是无脑打光。必须和叶节点
  // 的 `handWeight` 用同一杆秤，否则 rollout 内部两个尺度会打架。
  const innerHandWeight = Number(opts.innerHandWeight ?? 0) || 0;
  // 内层连击兑现加分（默认 0 ⇒ 逐位不变）。见 `comboCrossBias` 的注释。
  const innerComboBias = Number(opts.innerComboBias ?? opts.weights?.innerComboBias ?? 0) || 0;
  // 内层「本回合抢掉大怪」偏置（默认 0 ⇒ 逐位退回原行为）。
  //
  // 为什么需要它：内层贪心用的是 `scoreAction`，它看不出「出安娜（4费，减 3 血）
  // + 进化场上安娜（5/5）打 5」这种**两步组合**能把 5/7 的大怪抢掉 —— 于是所有外层
  // 候选的 rollout 叶面里那只大怪都是活的。叶面一旦失去分辨力，任何基于叶面的
  // 「有没有解掉」罚分都会被抹平（实测：T5 决策点给「打米乌」罚 78 分，反而让它
  // 掉到倒数第二）。
  //
  // 这里只改**内层续手**的偏好，不动外层候选打分：外层仍然用 `ensembleValue`
  // 给叶面定价，只是叶面变得更接近「我方真的会把这个回合走完」。
  // 加分 = 本步打掉的敌方大怪血量 × bias；本步直接打死再加 `killExtra` 倍。
  const innerResolveBias = Number(opts.innerResolveBias ?? opts.weights?.innerResolveBias ?? 0) || 0;
  const innerResolveMinThreat = Number(opts.innerResolveMinThreat ?? opts.weights?.innerResolveMinThreat ?? 8) || 0;
  const innerResolveKillExtra = Number(opts.innerResolveKillExtra ?? opts.weights?.innerResolveKillExtra ?? 0) || 0;
  // 「对手回合不模拟」（默认关）。
  //
  // 本函数文档说「遇到 END_TURN 就停而不应用」，理由正是：应用 END_TURN 会翻转手方，
  // 而 `applyActionLocally` 的每个分支都硬编码作用在 `s.me` 上。一旦 `activePlayer`
  // 翻成 `'opponent'`，`enumerateActions` 生成的是对手的动作，却仍然被应用到我方身上
  // ——模拟里的对手在**替我方出牌**，我方白得场面、主战者血量一点不掉。
  //
  // 但 `scoreCandidatesRollout` 先把 END_TURN 应用了再调本函数（L159→L165），绕过了
  // 上面那道保护：END_TURN 是唯一会走进对手回合的候选，于是它被系统性高估。
  //
  // 实测（logs/tmp_endturn_probe2.txt，deck63 vs deck0，我方 HP11 空场、对手 20 场攻）：
  // END_TURN 候选 roll 出「我方多两只随从 5/3、4/4，掉血 0」，场景全是假的。
  //
  // 打开后：一发现手方是对手就停，叶值就是「我方收手那一刻」——与「再打几张再收手」
  // 的候选同量纲（那些候选同样止步于 END_TURN）。对手反击统一交给调用方的
  // `opponentSwing` 计价，不再由模拟虚构。默认 false，完全不改既有行为。
  const stopAtFoeTurn = opts.stopAtFoeTurn === true || Number(opts.stopAtFoeTurn) === 1;
  // 「跨过我方回合边界」（默认 0 = 老行为，遇 END_TURN 停而不应用）。
  //
  // 这是方向 2：`--steps` 与 `--stop-at-foe-turn` 都测过无效，因为它们只能在本回合
  // 内部挪步子；而連撃妖的收益（纹章每回合末给牌组全体 +1/+1，共 3 次）**只在回合末
  // 兑现**，本回合内的任何 rollout 都看不见下一次。跨回合是唯一能把「下回合还能不能
  // 再触发一次」带进搜索的改法。
  //
  // 实现：遇 END_TURN 时真的应用它（于是纹章 countdown 递减、回合末结算真的跑了），
  // 再合成我方下一回合起点（见 `beginMyNextTurnShallow`），继续循环。跨满
  // `crossTurns` 次后才恢复「停而不应用」。
  //
  // 关键约束：**必须对所有候选一致地跨**。非 END_TURN 候选的 rollout 会自然打到
  // END_TURN 然后跨，所以两类候选最终都停在「我方第 N+1 回合收手」这同一个时点上，
  // 不会重演旧的时点错位。`crossTurns` 用完后的那次 END_TURN 仍然「停而不应用」。
  const crossTurns = Math.max(0, Math.trunc(Number(opts.crossTurns ?? 0) || 0));
  const endType = endTurnType(ruleset);

  let cur = state;
  let steps = 0;
  let crossed = 0;

  for (let i = 0; i < maxSteps; i += 1) {
    if ((cur?.me?.health ?? 0) <= 0 || (cur?.opponent?.health ?? 0) <= 0) break;
    if (stopAtFoeTurn && cur?.activePlayer === 'opponent') break;

    let actions;
    try {
      actions = enumerateActions(cur, ruleset);
    } catch {
      break;
    }
    if (!Array.isArray(actions) || actions.length === 0) break;

    let best = null;
    let bestScore = -Infinity;
    let bestNext = null;
    for (const action of actions) {
      let next;
      try {
        next = applyActionLocally(cur, action, ruleset);
      } catch {
        next = cur;
      }
      // opts 一起传下去：内层贪心和叶值必须用同一张权重表，否则「内层按 A 表
      // 挑牌、叶值按 B 表定价」会自我矛盾，扫参结论也就不成立。
      let sc = scoreAction(cur, action, next, opts);
      if (innerHandWeight !== 0) {
        sc += (handValue(next?.me?.hand, opts) - handValue(cur?.me?.hand, opts)) * innerHandWeight;
      }
      if (innerComboBias !== 0) sc += comboCrossBias(cur, action, innerComboBias);
      if (innerResolveBias !== 0) {
        sc += resolveCrossBias(cur, next, innerResolveBias, innerResolveMinThreat, innerResolveKillExtra);
      }
      if (inner === 'search' && Math.abs(sc) < ROLLOUT.lethal) {
        const swing = opponentSwing(next);
        sc = swing.lethal ? sc - ROLLOUT.lethal : sc - swing.gain * threatWeight;
      }
      if (sc > bestScore) {
        bestScore = sc;
        best = action;
        bestNext = next;
      }
    }

    if (!best) break;
    if (best.type === endType) {
      if (crossed >= crossTurns) break;
      // 真的应用 END_TURN：纹章 countdown 递减、回合末结算真正发生 —— 这正是
      // 「本回合末那一次触发」第一次能在模拟里被兑现。`maxSteps` 仍然兜底总步数。
      let after;
      try {
        after = applyActionLocally(cur, best, ruleset);
      } catch {
        break;
      }
      cur = beginMyNextTurnShallow(after);
      crossed += 1;
      steps += 1;
      if ((cur?.me?.health ?? 0) <= 0) break;
      continue;
    }
    cur = bestNext;
    steps += 1;
  }

  return { state: cur, steps, crossed };
}

/**
 * 逐候选打分，返回的表与 `scoreCandidates`（search.js）同形：`actions` 是
 * `enumerateActions` 的原序（观测编码用的也是这个顺序），`scores` 与之同序。
 *
 * 分数的语义是 **Φ(本回合打完后的局面)**，再减去对手反击的下界。所以
 * 「现在就 END_TURN」与「再打三张牌然后 END_TURN」是同一个量纲，可以直接比——
 * 这正是 search 模式做不到的：那里的分数是差分，收手这一步的差分恒为 0，
 * 于是「多打一张」永远白赚，模型在结构上被推着不肯收手。
 *
 * @param {import('../core/types.js').GameState} state
 * @param {object} ruleset
 * @param {{steps?: number, inner?: 'heuristic'|'search', threatWeight?: number,
 *          handWeight?: number, innerHandWeight?: number}} [opts]
 * @returns {{actions: Array, scores: Float64Array, nexts: Array, depths: Int32Array}}
 */
/**
 * 「选自己的 1 张手牌返回牌组」（莫埃尔 `10811130`）的目标优先序，**组内相对降分**。
 *
 * 为什么不用绝对加分：绝对值会抬高「打莫埃尔」这一步的整体分，中期与「发展场面」抢预算，
 * 实测无条件 +5 就是 −1.31pp。这里只做**组内**重排——把同一张莫埃尔的各个手牌目标按
 * tier 排序，tier 最高的变体分数原样保留，其余扣 `(maxTier - tier) * penalty`。
 * 于是该动作的最高分不变 ⇒ 选不选它不受影响，只有「塞哪张」被改写。
 *
 * tier（高者优先被塞回去）。两种判据可叠加，**显式优先级表优先**：
 *   `opts.cardTiers` 有序 cardId 列表 —— 第 0 位最高，tier = `1 + (len - index)`。
 *     deck 130 的用法（用户口径「进化回合前优先塞德斯，然后其它疾驰，吸血」／
 *     「优雅的虫风花本质 8t 以后出，进化回合前抽到也可以塞回去」）：
 *     `["10814110"(セタス＆メイシア 7费疾驰守护), "10513310"(優雅なる虫風花 3费法术)]`
 *     ⇒ セタス tier3 > 虫风花 tier2 > 其它疾驰/虹吸 tier1。
 *   关键字层 —— 没被 buff 过（`cost < originalCost` 视为已减费）的疾驰/虹吸，tier 1。
 *   高费层 —— 仅当 `opts.gap >= 0`：`cost > maxResource + gap` ⇒ tier 2。
 *     gap=3 是旧口径，实测在 T≥4 后恒不触发（牌库最高 7 费）且抓不到 3 费虫风花，
 *     所以 deck 130 现在用 gap=-1 关掉它，改由 `cardTiers` 表达真实出场时机。
 *
 * 窗口 `opts.untilEvolve`：只在**进化回合之前**生效（先手 turn<5 / 后手 turn<4，
 * 门槛读 `ruleset.evolution.evolve.fromTurn[seat]`）。这是用户新口径「进化回合前」，
 * 比旧的 `maxTurn: 2` 宽，覆盖 T3–T4 那批实测塞错的地方。
 *
 * 只对带 `targetHandIndex` 的 PLAY_CARD 分组，所以天然只作用于「返回手牌」类动作。
 */
function applyMoelReturnTiers(state, actions, scores, opts) {
  const turn = Number(state?.turn) || 0;

  // **负保护名单**：这些 cardId 一律**不许**被塞回牌库（tier = -1，永远垫底）。
  //
  // 为什么单开一个名单而不复用 `cardTiers`：`cardTiers` 是**正向优先序**（越高越该塞），
  // 而 tier 0 同时表示「既不优先也不禁止」。冰界鹿王（10714120，6 费核心）既没有疾驰
  // 也没有虹吸，所以它在现有三层机制里恒为 tier 0，与任何同样 tier 0 的牌**同分**
  // ——实测 48 seed 里有 4~5 局在 T7–T11 把鹿王塞回牌库，正是这种同分被 argmax 的
  // 「取最低下标」规则选中。负保护层把它压到自然值之下。
  //
  // 与 `cardTiers` / 无条件层冲突时**负保护优先**，而且**不受任何窗口限制**：
  // 鹿王是 6 费核心，实测被塞都发生在 T7–T11，正好在 `untilEvolve` 与
  // `forceMaxTurn` 两个窗口之外，所以负保护必须独立于窗口才有意义。
  const neverSet = new Set(
    (Array.isArray(opts.neverCards) ? opts.neverCards : []).map((x) => String(x)),
  );

  // ── 窗口 ──
  // 无条件层：`turn < forceMaxTurn` 就生效，压过一切（用户口径「优雅的虫风花，如果是
  // 5t 之前无条件塞回去」——不分先后手、不看其它牌，T1–T4 一律最优先塞它）。
  // 层内有序：`forceUnbuffedCards`（**要求未被减费**，如セタス＆メイシア）排在
  // `forceCards`（无条件，如虫风花）之前 —— 用户口径「如果有没 buff 的塞德斯，优先级最高」。
  const forceOrder = [];
  for (const id of (Array.isArray(opts.forceUnbuffedCards) ? opts.forceUnbuffedCards : [])) {
    forceOrder.push({ id: String(id), needUnbuffed: true });
  }
  for (const id of (Array.isArray(opts.forceCards) ? opts.forceCards : [])) {
    forceOrder.push({ id: String(id), needUnbuffed: false });
  }
  const forceOpen = forceOrder.length > 0 && opts.forceMaxTurn > 0 && turn < opts.forceMaxTurn;
  // 优先序层：`untilEvolve` ⇒ 只在**进化回合之前**（先手 turn<5 / 后手 turn<4）；
  // 否则退回旧的 `maxTurn` 语义（`maxTurn<=0` = 不限）。
  let tierOpen;
  if (opts.untilEvolve) {
    const seat = state?.mySeat === 'second' ? 'second' : 'first';
    const from = opts.ruleset?.evolution?.evolve?.fromTurn?.[seat];
    tierOpen = Number.isFinite(from) ? turn < from : true;
  } else {
    tierOpen = !(opts.maxTurn > 0 && turn > opts.maxTurn);
  }
  if (!forceOpen && !tierOpen && neverSet.size === 0) return;

  const oppBoard = Array.isArray(state?.opponent?.board) ? state.opponent.board.length : 0;
  if (opts.maxOppBoard >= 0 && oppBoard > opts.maxOppBoard && neverSet.size === 0) return;

  // 显式优先级表：index 0 最高 ⇒ tier = 1 + (len - index)，保证都压过关键字层(1)。
  const cardTier = new Map();
  const cardList = Array.isArray(opts.cardTiers) ? opts.cardTiers : [];
  for (let k = 0; k < cardList.length; k += 1) {
    cardTier.set(String(cardList[k]), 1 + (cardList.length - k));
  }

  const maxPp = Number(state?.me?.maxResource ?? state?.me?.resource ?? 0) || 0;
  const hand = Array.isArray(state?.me?.hand) ? state.me.hand : [];
  const groups = new Map();
  for (let i = 0; i < actions.length; i += 1) {
    const a = actions[i];
    if (a?.type !== 'PLAY_CARD' || !Number.isInteger(a.targetHandIndex)) continue;
    if (Math.abs(scores[i]) >= ROLLOUT.lethal) continue; // 斩杀线上不插队
    const key = a.handIndex;
    let g = groups.get(key);
    if (!g) { g = []; groups.set(key, g); }
    g.push(i);
  }
  for (const idxs of groups.values()) {
    if (idxs.length < 2) continue;
    const tiers = new Map();
    let maxTier = 0;
    let hasNever = false;
    for (const i of idxs) {
      const hc = hand[actions[i].targetHandIndex] ?? null;
      let tier = 0;
      if (hc) {
        const cost = Number(hc.cost) || 0;
        const cid = String(hc.cardId);
        const oc = Number(hc.originalCost);
        const buffed = Number.isFinite(oc) && cost < oc;
        let forced = -1;
        if (forceOpen) {
          for (let k = 0; k < forceOrder.length; k += 1) {
            const e = forceOrder[k];
            if (e.id !== cid) continue;
            if (e.needUnbuffed && buffed) continue; // 已减费的セタス不算「没 buff 的」
            forced = k;
            break;
          }
        }
        if (neverSet.has(cid)) {
          // 负保护：压到所有自然 tier 之下（自然最低是 0），且压过无条件层。
          tier = -1;
          hasNever = true;
        } else if (forced >= 0) {
          // 无条件层：数值远高于优先序层（后者最大 1 + len(cardTiers)），层内保持有序。
          tier = 900 - forced;
        } else if (!tierOpen) {
          tier = 0; // 优先序层已关窗（例如进化回合之后），只剩无条件层可能生效
        } else {
          const explicit = cardTier.get(cid);
          if (explicit !== undefined) {
            tier = explicit;
          } else if (opts.gap >= 0 && cost > maxPp + opts.gap) {
            tier = 2;
          } else {
            const kws = [].concat(hc.keywords ?? []).map((k) => String(k));
            if (kws.some((k) => opts.keywords.has(k))) {
              if (!(opts.skipBuffed && buffed)) tier = 1;
            }
          }
        }
      }
      tiers.set(i, tier);
      if (tier > maxTier) maxTier = tier;
    }
    // 组内全是 tier 0（即只有负保护牌本身有定义）时也要开启相对降分，否则 maxTier=0
    // 会把整组跳过、负保护失效 —— 此时 maxTier 视作 1，让 non-never 牌的 0 压过 never 的 -1。
    const effMax = hasNever ? Math.max(maxTier, 1) : maxTier;
    if (effMax <= 0) continue;
    for (const i of idxs) scores[i] -= (effMax - tiers.get(i)) * opts.penalty;
  }
}

/**
 * 敌方某一个随从的「威胁度」——用于候选动作之间的目标排序。
 *
 * 为什么需要它：用户 20260101 复盘点出两处目标选择错误，探针（tmp_probe_turn.mjs）
 * 显示两者在旧打分下**几乎没有区分度**：
 *   · T5 安娜入场曲打「古老的创造物 3/1」(sc −37.72) 与打「奋厉追赶·米乌 5/7」(−41.23) 差 3.5 分；
 *   · T7 赛德斯入场曲破坏「解析的创造物 4/2」(sc −97.35) 与破坏「知恩图报·米莉亚姆 5/5」(−97.74)
 *     **只差 0.39 分** —— 等于掷硬币。
 * 也就是说这不是「算错了」，而是「目标之间没有量纲」。旧打分里唯一和目标有关的是
 * `killBonus`（按目标攻击力，且要求一步打死），对入场曲破坏类完全不生效。
 *
 * 口径：`攻击力 + 血量 + 关键词溢价`，白板 1/1 得 2。调用方再减 1 才是偏置量
 * （见 `threatTargetBias`），这样 1/1 得 0、纯加分不会抬高「带目标的出牌」整体。
 * @param {Object} state 当前局面
 * @param {number} idx 敌方战场下标
 * @returns {number} 威胁度（≥1）
 */
/**
 * 本回合「最多还能对指定敌方随从打出多少伤害」的上界估算。
 *
 * 为什么需要它：`unresolvedThreatPenalty` 的原始版本直接拿 rollout 叶面当裁判，
 * 但内层贪心续手走不出「出安娜（入场曲减 3 血）+ 进化场上安娜打 5」这种**两步组合**
 * —— 进化那一步并不减目标血量，续手就把攻击权花在脸上，于是**所有**候选的叶面里
 * 那只大怪都活着，罚分被整平。实测 T5 决策点反而更糟：「打米乌」−3273 vs
 * 「打 3/1」−1670，罚分把 bot 推得离大怪更远。
 *
 * 所以改成在**决策点**判一次「这回合到底抢不抢得掉」：
 *   上界 = 我方随从攻击力之和
 *        + 一次进化加成（超进化 +3 / 普通进化 +2，取可达的那个）
 *        + 手牌里「入场曲减指定敌方随从生命值」那类（安娜式），按 PP 预算贪心
 * 上界 ≥ 目标血量 ⇒ 「本回合解得掉」⇒ 叶面里它必须死；
 * 上界 <  目标血量 ⇒ 「本回合解不掉」⇒ 叶面里它的血量**不许变**（变了就是白浪费 ——
 * 正是用户那句「解不掉就不要出，别送」）。
 * 这是上界，偏乐观；偏乐观的代价只是「要求它去解一个其实解不掉的怪」，而那种局面
 * 叶面罚分会立刻把候选打回去，不会让 bot 停在错误的线上。
 */
export function reachDamageUpperBound(state, idx) {
  const board = Array.isArray(state?.opponent?.board) ? state.opponent.board : [];
  if (!board[idx]) return 0;
  const mine = Array.isArray(state?.me?.board) ? state.me.board : [];
  let dmg = 0;
  for (let k = 0; k < mine.length; k += 1) {
    const u = mine[k];
    if (!u) continue;
    const a = Number(u.attack ?? u.atk ?? 0) || 0;
    if (a > 0) dmg += a;
  }
  if (mine.length > 0) {
    const sep = Number(state?.me?.sepRemaining ?? 0) || 0;
    const ep = Number(state?.me?.epRemaining ?? 0) || 0;
    if (sep > 0) dmg += 3;      // 超进化 atk +3
    else if (ep > 0) dmg += 2;  // 普通进化 atk +2
  }
  // 手牌：只认「入场曲把某个敌方随从的生命值减掉 X」这种（安娜式减血，negate 才是减）。
  let budget = Number(state?.me?.resource ?? 0) || 0;
  const hand = Array.isArray(state?.me?.hand) ? state.me.hand : [];
  const cands = [];
  for (let k = 0; k < hand.length; k += 1) {
    const c = hand[k];
    if (!c) continue;
    const cost = Number(c.cost ?? 0) || 0;
    if (cost > budget) continue;
    let reduce = 0;
    let fx;
    try {
      fx = effectsOf(c);
    } catch {
      fx = undefined;
    }
    const buffs = fx?.onPlay?.buff;
    if (Array.isArray(buffs)) {
      for (let m = 0; m < buffs.length; m += 1) {
        const b = buffs[m];
        if (String(b?.to || '') !== 'enemyFollowerChosen') continue;
        const spec = b?.deltaHealthSpec;
        if (!spec || spec.negate !== true) continue;
        let amt = Number(spec.amount ?? spec.value ?? 0) || 0;
        if (String(spec.ref || '') === 'selfAttack') {
          // 手牌实例的字段是 `attack`（不是卡表的 `atk`），取错了会静默算成 0 减血。
          amt = Number(c.attack ?? c.atk ?? 0) || 0;
        }
        if (amt > reduce) reduce = amt;
      }
    }
    if (reduce > 0) cands.push({ cost, reduce });
  }
  cands.sort((x, y) => y.reduce - x.reduce);
  for (let k = 0; k < cands.length; k += 1) {
    if (cands[k].cost > budget) continue;
    budget -= cands[k].cost;
    dmg += cands[k].reduce;
  }
  return dmg;
}

export function threatOfFoe(state, idx) {
  const b = Array.isArray(state?.opponent?.board) ? state.opponent.board : [];
  const u = b[Number(idx)];
  if (!u) return 1;
  const h = Number(u.health ?? u.hp ?? 0) || 0;
  if (h <= 0) return 1; // 已经死了的随从没有威胁
  const a = Number(u.attack ?? u.atk ?? 0) || 0;
  let t = a + h;
  const g = Array.isArray(u.grants) ? u.grants : [];
  const kw = Array.isArray(u.keywords) ? u.keywords : [];
  // 英文是引擎内部 grant 标记（见 core/damage.js 的 has()），中文是卡库原样字段，两套都认。
  const hasK = (...ks) => ks.some((k) => g.includes(k) || kw.includes(k));
  if (hasK('storm', 'charge', '疾驰')) t += 2;   // 疾驰：下回合直接打脸，最该先解
  if (hasK('rush', '突进')) t += 1;
  if (hasK('ward', 'guard', '守护')) t += 1;
  if (hasK('barrier', '屏障')) t += 1;
  if (u.evolved === true) t += 1;                // 已进化的身材通常已经兑换过资源
  return Math.max(1, t);
}

/**
 * 内层续手「抢掉大怪」的加分（由 `innerResolveBias` 开启，默认 0 ⇒ 不启用）。
 *
 * 判据放在**内层**而不是外层：外层候选打分保持 `ensembleValue` 不变，只有
 * rollout 内部的贪心续手被推着去处理已经在场的大怪，于是叶面天然反映「我方真的
 * 会把这个回合走完」。这修的是 T5 那类两步组合 ——
 *   出安娜（4费，入场曲减 3 血）⇒ 米乌 5/7 变 5/4；进化场上安娜成 5/5 打 5 ⇒ 米乌死。
 * `scoreAction` 看不懂这种组合，所以旧叶面里米乌永远是活的，任何叶面罚分都被抹平。
 *
 * 用 `uid` 对同一只随从：`core/summon.js` 的 `nextUid()` 生成，受伤/进化都不换 uid
 * （`core/damage.js` 的注释）。`next` 里找不到同 uid ⇒ 视为打死（最保守的强信号）。
 * 威胁度低于 `minThreat` 的随从不计入，否则会退化成 `threatTargetBias` 那种
 * 「到处碰大怪」的全局加权（那一版实测 32 seeds 配对 −1.53±0.35）。
 */
function resolveCrossBias(cur, next, bias, minThreat, killExtra) {
  const before = Array.isArray(cur?.opponent?.board) ? cur.opponent.board : [];
  if (before.length === 0) return 0;
  const after = Array.isArray(next?.opponent?.board) ? next.opponent.board : [];
  let gain = 0;
  for (let k = 0; k < before.length; k += 1) {
    const u = before[k];
    if (!u || !u.uid) continue;
    const hp = Number(u.health ?? 0) || 0;
    if (hp <= 0) continue;
    if (threatOfFoe(cur, k) < minThreat) continue;
    let now = null;
    for (let m = 0; m < after.length; m += 1) {
      const v = after[m];
      if (v && v.uid === u.uid) { now = Number(v.health ?? 0) || 0; break; }
    }
    if (now === null) gain += bias * hp * (1 + killExtra);
    else if (now < hp) gain += bias * (hp - now);
  }
  return gain;
}

export function scoreCandidatesRollout(state, ruleset, opts = {}) {
  const actions = enumerateActions(state, ruleset);
  const scores = new Float64Array(actions.length);
  const nexts = new Array(actions.length);
  const depths = new Int32Array(actions.length);
  const threatWeight = Number(opts.threatWeight ?? ROLLOUT.threatWeight);
  // 「空过税」：收手这一步的 Φ 差分恒为 0，只要 Φ 里有任何一项奖励「留着牌不打」
  // （deck 63 的 `w.boost` 就是：明越花在手里攒 spellboost，打出后计数归零、Φ 掉分），
  // 模型就会在 PP 满、手牌满的时候连回合空过（logs/tmp_log_idle_probe.txt t10–t13：
  // END_TURN 65.8 > 打明越花 57.8）。这里给「还有资源却收手」按剩余 PP 线性计价。
  //
  // **实测被否决，默认 0（= 完全不影响既有行为）**：deck 63 vs heur，4×120，
  // 税=0 时 82.74%，税=2 时 66.94%（−15.80pp），税=4 时 60.00%（−22.74pp）。
  // 说明那些空过是**正确**的：手里是攒了 spellboost 的明越花，打出去只换来一只
  // 小随从、却把奇美拉的减费铺垫清零。保留此旋钮只为让这条假设可复现。
  const idlePenalty = Number(opts.idlePenalty ?? 0) || 0;
  // 外层连击兑现加分（默认 0 ⇒ 逐位不变）。与内层的 `innerComboBias` 是同一个
  // `comboCrossBias` 口径、两个剂量，因为两处问的问题不同：
  //   · 内层：rollout 的贪心续手要不要为了凑 combo 3 改变出牌顺序（决定叶面长什么样）；
  //   · 外层：当前这一步本身是否跨过 combo 3（决定候选之间怎么排）。
  // 只配内层而不配外层时，rollout 会打出 combo 兑现路线，但外层仍按叶值挑最初那一步，
  // 于是「第一步该打安娜还是魅禄」照旧由 V 决定 —— 这正是 t5 那个决策点没被修正的原因。
  const comboCrossBiasDose = Number(opts.comboPayoffBias ?? opts.weights?.comboPayoffBias ?? 0) || 0;
  // 叶面口径的连击兑现奖励（默认 0 ⇒ 逐位不变）。见 `comboFiredBias` 的注释：
  // 上一条负责让 rollout 走出兑现路线，这一条负责让兑现过的路线在候选排序里真的占优。
  const comboFiredDose = Number(opts.comboFiredBias ?? opts.weights?.comboFiredBias ?? 0) || 0;
  // 叶面口径的「本回合 combo>=3 且我方有纹章 ⇒ 纹章会付钱」奖励（默认 0 ⇒ 逐位不变）。
  // 这是 `comboFiredBias` 的互补项：那条要求场上有兑现随从，纹章触发不需要任何兑现卡。
  // 标的局面是用户点出的 T7：宁可凑 3 连击（1+2+3 费三张牌）也不要 6 费单张鹿王。
  const emblemComboDose = Number(opts.emblemComboBias ?? opts.weights?.emblemComboBias ?? 0) || 0;
  // 叶值「敌方场面残留」罚项（默认 0 ⇒ 逐位不变）。
  //
  // 动机：A7（回合末枚举）上实测 `oppBoardAtkPenalty = 4` 把主策略从 75.83 抬到
  // 82.50（TW 同为 1.0），说明 `opponentSwing.gain × threatWeight` 这笔折扣对
  // 「回合末还剩多少敌方场攻」定价不足——`gain` 只是**单轮**最优换血的收益，
  // 而留下来的随从会在对手回合继续打脸。A4 的叶是 12 步续线后的局面，
  // 残留通常已被处理（实测平均 0.38）,所以预期收益小；此旋钮用来验证这个预期。
  const oppAtkW = Number(opts.oppBoardAtkPenalty ?? opts.weights?.oppBoardAtkPenalty ?? 0) || 0;
  // 目标威胁度偏置（`threatTargetBias`，默认 0 ⇒ 逐位不变）。
  //
  // 补的是「破坏/减血类出牌该指向谁」这个维度。见 `threatOfFoe` 的注释：
  // T5/T7 两处目标选择错误在旧打分下只差 0.39~3.5 分，等于没有区分度。
  // 剂量乘的是 `threatOfFoe(...) − 1`，所以白板 1/1 得 0 分，不会把「带目标的出牌」
  // 整族抬到打脸/收手之上（`attackPlanBias` 族正是栽在这种整族抬升上，已否决）。
  // 只作用于 PLAY_CARD 的**敌方随从目标**，不碰 ATTACK（攻击另由 `mustClearBias` 管）。
  const threatTargetBias = Number(opts.threatTargetBias ?? opts.weights?.threatTargetBias ?? 0) || 0;
  // 「打了也打不动」罚项（`futileBarrierPenalty`，默认 0 ⇒ 逐位不变）。
  //
  // 用户 20260101 T3 口径：「如果解不掉就不要出妖精，95% 的情况下，如果本回合的决策，
  // 当前出牌加本回合后续出牌解不掉某个怪，就解其他的，或者空过，或者出随从不送。」
  //
  // 那一手的确切死因不是「交换亏」（`badTradePenalty` 的判据是攻击力 < 目标血量，
  // 而 1/1 打 1/1 在数值上「够打死」），而是**【屏障】**：core/damage.js 里屏障
  // **完全抵消一次伤害**（L308-312），所以 1/1 妖精撞 1/1 屏障怪 = 妖精死、对方满血。
  // 探针复现：出妖精 sc −41.60 > 结束回合 −49.60，引擎认为**送了反而赚 8 分**。
  // 判据因此写成「目标带屏障」，因为这是「单次攻击必然无法击杀」的充要条件。
  const futileBarrierPenalty = Number(opts.futileBarrierPenalty ?? opts.weights?.futileBarrierPenalty ?? 0) || 0;
  // 「必须解场」（`mustClearBias`，默认 0 ⇒ 逐位不变）。
  //
  // 用户 20260101 T7 口径：「说过很多次的老问题，有鹿王，需要解场，不要超进化塞德斯。」
  // 当时局面：我方 7 血、sep 2、敌方 解析的创造物 4/2 + 米莉亚姆 5/5 + 绚烂的创造物 2/2
  // （场攻合计 11）。探针显示超进化后「打脸 −97.35」完胜「打米莉亚姆 5/5 −124.95」，
  // 引擎宁可白丢 7 点场面压力也要抢 7 点脸伤，随后被反杀（termInfo: leader_dead）。
  //
  // 判据用**敌方现有场攻 ≥ 我方当前血量**这个硬条件，而不是启发式权重：
  // 它恰好是「下回合不处理就被打死」的边界，所以不会像 `attackPlanBias` 族那样
  // 把脸伤整族压掉（那族已因 −15.0pp 否决）。门控沿用 `badTradePenalty` 的
  // `sc < lethal * 0.5`：只有「这一手直接赢」才豁免，否则濒死局面一律受约束。
  const mustClearBias = Number(opts.mustClearBias ?? opts.weights?.mustClearBias ?? 0) || 0;
  // 致死地平线（`deathHorizon` / `deathHorizonBoost`，默认 0 ⇒ 逐位不变）。
  //
  // 补的是 `opponentSwing` 的结构性盲点：它只算**一回合**的对手收获与斩杀
  // （`search.js` 的 `gain` / `lethal`），而快攻真正杀人的形态是「这回合不死、下两回合死」。
  // 单回合 swing 在那里只显示一笔中等 gain，被 `ROLLOUT.threatWeight`=0.5 折半之后
  // 完全不足以驱动「提前解场 / 提前挡脸」。145 对位实测证实这个盲点有价格：
  // deck 39 奋厉追赶·米乌 77.36、deck 2 打脸龙 85.53、deck 4 中速梦魇 86.20，
  // 清一色是**铺场+疾走**型，而我们没有 AOE 可以后期翻回来。
  //
  // 形态刻意做成**门控而不是线性**：线性版本就是已被否决的 `oppBoardAtkPenalty`
  // （它不看我方血量，对着控制卡组也照罚，历史 Δ 为负）。这里只在
  // `myHp <= oppBoardAtk * deathHorizon`（即进入致死半径）时才把 threatWeight 乘上
  // `deathHorizonBoost`，半径外逐位不变。`deathHorizon`=2 表示「对手场攻两回合内能打死我」。
  const deathHorizonN = Number(opts.deathHorizon ?? opts.weights?.deathHorizon ?? 0) || 0;
  const deathHorizonBoost = Number(opts.deathHorizonBoost ?? opts.weights?.deathHorizonBoost ?? 2) || 2;
  // 「收手折价」：给 END_TURN 候选加一笔固定分（通常为负），默认 0 ⇒ 行为不变。
  //
  // 动机（request-D 诊断，logs/tmp_clear_foe.txt / tmp_bench_foeturn.txt）：
  // `rolloutTo` 走 12 步时会跨进对手回合，而浅模拟 `applyActionLocally` 恒作用在
  // **我方**身上 ⇒ 模拟里的「对手回合」变成我方白拿的一次额外出牌。END_TURN 是唯一
  // **立刻**跨回合的候选，于是系统性白拿一个回合：实测 deck63 面对 deck62 时，
  // argmax 选 END_TURN 的占比在 λ=1/0.1/0 下分别是 75.9%/74.8%/75.1%（几乎不变，
  // 说明病灶不在 V 也不在 λ）；而 `stopAtFoeTurn`（彻底不进对手回合）能把它压到
  // 22.0%、「有机会解场却收手」从 83.7% 压到 8.2%，但 vs heur 胜率从 81.67 掉到
  // 70.00（−11.67pp，4×120）⇒ 说明这个虚高**同时**在替我方案了「攒牌等 OTK」的
  // 事，只能折价、不能清零。均差额：stopAtFoeTurn 下最佳解场候选落后 argmax 32.7 分。
  const endTurnBias = Number(opts.endTurnBias ?? opts.weights?.endTurnBias ?? 0) || 0;
  // 「留场面折价」：END_TURN 按**当前敌方场面攻击力**扣分（−k·敌场攻）。
  //
  // 为什么不是固定 −k：固定折价在敌方空场（我方该攒牌等 OTK 的时刻）也扣分，
  // 实测 vs heur 81.67 → 69.58（−20）/ 70.95（−40），镜像 62.85 → 39.03，全局掉分。
  // 而敌场攻为 0 时本项为 0 ⇒ 攒牌节奏不受影响；只有「对面已经有东西能打脸」
  // 时才把收手的分数压下去。这正是「就算刷增幅也不应该留场面给对面打脸」的
  // 动作层实现（镜像死锁局 logs/tmp_fullgame_mirror.txt：t9–t39 手牌 9 张、
  // PP 满、每步 END_TURN，被一个 3/2 白打 31 回合致死）。
  const endTurnBiasPerAtk = Number(opts.endTurnBiasPerAtk ?? opts.weights?.endTurnBiasPerAtk ?? 0) || 0;
  // 「前期收手折价」：只在 turn ≤ endTurnBiasEarlyTurns 时给 END_TURN 扣分。
  //
  // 为什么按回合而不是按敌场攻：这套卡组的制胜手段是 8 费奇美拉 + 明月花，
  // 6 回合之前奇美拉还没到场，收手＝纯粹把场面白送给对面打脸（无收益）；
  // 6 回合之后收手正是在攒 OTK 的关键节奏，实测压它 −15pp。
  // 固定折价与按敌场攻折价都会误伤后期，只有按回合能分开这两段
  // （vs deck0 快攻：固定 −40 +3.73pp、−10×敌场攻 +2.51pp，都远小于前期局的可修空间）。
  const endTurnBiasEarly = Number(opts.endTurnBiasEarly ?? opts.weights?.endTurnBiasEarly ?? 0) || 0;
  const endTurnBiasEarlyTurns = Number(opts.endTurnBiasEarlyTurns ?? 5) || 5;
  // 「闲置突进」罚分：回合结束时场上还站着**没动过**的【突进】随从，每个扣这么多分。
  //
  // 为什么必须单独一项：上面三项（`endTurnBias` 固定 / `endTurnBiasPerAtk` 按敌场攻 /
  // `endTurnBiasEarly` 按回合）全部只问「该不该收手」，没有一项问「我手上还有刀没落」。
  // 而【突进】是**当回合即可攻击**的时限授予（`core/legality.js` L1505、
  // `core/dynamic.js` L1153 走 `tempGrants`，到期由 `revertTempBuffs` 收回）——
  // 这一回合不动手，下回合它就退化成普通随从，这份攻击力永久蒸发。
  // 12 步续线的叶值看不见这一层：叶面只记身材/场数，「已攻击」与「没攻击」长得一模一样。
  //
  // 用户口径（t5）：「发芽突进应该换掉对方 1 血怪」—— 发芽组员 1/1 撞 1/1 是**双亡**，
  // `killBonus` 的 `aHp > tAtk` 条件把这种好交换挡在外面；对面空场时 `endTurnBiasPerAtk`
  // 又恒为 0。两头漏，所以单开这一项。
  //
  // ⚠ 与用户「如果不需要解场，发芽，妖精也可以看情况不打」不冲突：本项是**罚闲置**，
  // 不是逼无脑撞 —— 撞上去照样要过 `badTradePenalty`（打不死还撞）与叶值排序，
  // 打脸 1 点也是合法出口，只是不能什么都不做。
  const rushIdlePenalty = Number(opts.rushIdlePenalty ?? opts.weights?.rushIdlePenalty ?? 0) || 0;
  // `rushIdlePenalty` 的**卡牌门**（`rushIdlePenaltyCards`）。
  //
  // 为什么需要门：这一项在 deck 130/142 上的整档剂量（20/200/600/2000）全部失败
  // （600 起 74.06，相对基线 Δ −0.33±0.44），而失败原因正是用户 20260101 明确要保留的
  // 那类单位被一起罚了 —— 根延潜伏者（10912110）给的**妖精 token**（1/1 突进，
  // 连击≥3 时带必杀）是「单解 + 连击子弹」，罚它闲置等于逼着把子弹打在脸上，
  // 与「如果不需要解场，发芽，妖精也可以看情况不打」直接冲突。
  //
  // 门控后只罚卡面点名的单位：用户报的 t5 是**发芽组员**（10911110，1费1/1 突进）
  // 面对纪律间谍 1/1 时不换 —— 那是一次纯粹的亏（不换就被白吃，换了至少换掉一个）。
  // 留在场上的发芽组员没有任何「以后再用」的价值（下回合它只是一只 1/1），
  // 与潜伏者 token 的性质完全不同。空数组 ⇒ 不过滤，回落到旧的全量行为。
  const rushIdlePenaltyCards = Array.isArray(opts.rushIdlePenaltyCards)
    ? opts.rushIdlePenaltyCards.map((c) => String(c))
    : (Array.isArray(opts.weights?.rushIdlePenaltyCards)
      ? opts.weights.rushIdlePenaltyCards.map((c) => String(c)) : null);
  const rushIdlePenaltyCardSet = rushIdlePenaltyCards && rushIdlePenaltyCards.length > 0
    ? new Set(rushIdlePenaltyCards) : null;
  // 回合结束**任意可攻单位**没动的罚分，按攻击力加权（`rushIdlePenalty` 的通用版：
  // 那项只认卡面突进，抓不到超进化后的普通大单位，见应用处注释）。
  const idleAttackPenalty = Number(opts.idleAttackPenalty ?? opts.weights?.idleAttackPenalty ?? 0) || 0;
  const endTurnNoApply = opts.endTurnNoApply === true || Number(opts.endTurnNoApply) === 1;
  const endType = idlePenalty > 0 || endTurnBias !== 0 || endTurnBiasPerAtk !== 0 || endTurnBiasEarly !== 0
    || rushIdlePenalty !== 0 || idleAttackPenalty !== 0 || endTurnNoApply
    ? endTurnType(ruleset) : null;
  // 「进化倾向」：给 EVOLVE 候选按次加一笔固定分。默认 0 ⇒ 完全不影响既有行为。
  //
  // 为什么必须在这一层、而不是在 `positionValue` 里加「已进化随从」的价：
  // 实测（logs/tmp_evo_d62_w4/w8.txt、tmp_evo_s6_w8.txt）加了 `evolvedUnitWeight`
  // 之后**所有候选的叶子同额上涨**（diag2：bestEVO 与 bestEND 同步 +8，差值不变），
  // 因为 12 步 rollout 走完时「我方场上有几只进化随从」在两个分支里是一样的——
  // 存量不是动作，叶值无法区分「这一步进不进化」。只有动作层加价才能真正改变频率。
  const evolveBias = Number(opts.evolveBias ?? opts.weights?.evolveBias ?? 0) || 0;
  // 「普通进化补偿」（默认 0 ⇒ 逐位不变）：只给**非超进化**的 EVOLVE 候选加价。
  //
  // 动机是规则 3/4 的实测死结：任何「保留最后一个超进化点」的机制都只造成损失、没有补偿——
  // 罚分让超进化候选变差后，那一步往往直接被弃掉（改做别的动作或结束回合），当期场面白白
  // 让出去。而普通进化走的是独立的 `evoRemaining` 资源，与超进化点不冲突：保留超级点的同时
  // 用普通进化顶上，理论上能拿回当期节奏。`evolveBias` 做不到这件事——它对 EVOLVE 一视同仁，
  // 会把超进化候选一起抬起来，正好抵消保留罚分。所以单独开一个只作用于 `mode !== 'super'` 的旋钮。
  const evolveNormalBias = Number(opts.evolveNormalBias ?? 0) || 0;
  // 「定向进化倾向」（默认 0 ⇒ 逐位不变）：只给**进化目标属于指定牌**的候选加价。
  //
  // 与 `evolveBias` 的分工：`evolveBias` 改的是「进不进化」的频率，对目标一视同仁；
  // 本项改的是「进化谁」。动机是 deck64（愚者增幅）的实测：`EVOLVE` 候选按 12 步叶值
  // 排序，而叶值里「这一步进化了谁」根本不可见（见上面 `evolveBias` 的注释），于是
  // 身材最大的随从系统性胜出。探针 logs/tmp_fool_play_now.txt 实测：T7 超进化给了
  // 6 费 655「恩爱的大地」、T8 给了「明越花·阿罗」，而 1/1 的「漫步的《愚者》」
  // 永远排不上——用户口径是「超进化要留给愚者」（超进化后牌库 +10 张愚者，之后靠
  // 过牌持续减对手血量上限）。这个长期收益横跨十几个回合，12 步 rollout 与线性 Φ
  // 都表达不了，只能在动作层硬编码。
  //
  // 字段沿用 `phiKeyCards`（卡组顶层数组），与 `phiVector` 的 `opts.keyCards` 同名同源。
  const keyCardList = Array.isArray(opts.keyCards) ? opts.keyCards.map(String) : null;
  const keyCardSet = keyCardList && keyCardList.length ? new Set(keyCardList) : null;
  const superKeyBias = Number(opts.superKeyBias ?? opts.weights?.superKeyBias ?? 0) || 0;
  const evolveKeyBias = Number(opts.evolveKeyBias ?? opts.weights?.evolveKeyBias ?? 0) || 0;
  // 「白名单超进化按对手血量分档」（默认全 0 ⇒ 逐位不变，走 `superKeyBias` 原路径）。
  //
  // 用户口径（规则 6）：**抢不到血时武皇超进化优先级提高，能抢越多优先级越低**；其它情况
  // 正常打场面、优势交换。这条与前十一机制的根本差别是它**条件化**：不全局保留、不全局罚分，
  // 只让同一个点的相对价值跟着对手剩余血量单调变化。`highAt` 是「抢不到血」的判定线
  // （对手血还厚），`lowAt` 是「能抢」的判定线，两者之间线性插值。
  const superHpHighAt = Number(opts.superHpHighAt ?? 0) || 0;
  const superHpHighBias = Number(opts.superHpHighBias ?? 0) || 0;
  const superHpLowAt = Number(opts.superHpLowAt ?? 0) || 0;
  const superHpLowBias = Number(opts.superHpLowBias ?? 0) || 0;
  // 「能斩杀就不省」（默认 0 ⇒ 逐位不变）：候选自身已构成斩杀时，跳过保留类罚分。
  // 与规则 6 的第三条同义 —— 留点是期权，斩杀是确定收益，期权不能挡住确定收益。
  const reserveLethalExempt = Number(opts.reserveLethalExempt ?? 0) || 0;
  // 「只在抢不到血时才保留」（默认 0 ⇒ 逐位不变）：对手剩余血量 < 此值时放弃保留。
  //
  // 这是规则 6 第一条落到保留机制上的形态，也是此前十一机制全部缺的那个门控：之前所有保留
  // 都是**全局**的，不管对手还剩 20 血还是 3 血一律攒点。用户口径是分情况的 —— 抢不到血
  // （对手还厚）时才值得把最后一点留给武皇；能抢血时该正常打场面、优势交换。审计实测
  // 超进化有 53%~56% 发生在对手 ≥18 血，正好是这条门控覆盖的区间。
  const reserveSuperHpAt = Number(opts.reserveSuperHpAt ?? 0) || 0;
  // 「超进化只给指定牌」的硬约束（默认 0 ⇒ 逐位不变）：目标**不属于** key 牌时罚分。
  //
  // 与上面 `superKeyBias` 的分工是这条容易踩空的坑：那个只给白名单**加**分，所以当场上
  // 根本没有白名单随从时，其余随从照样把点吃掉 —— 加分无从比较。deck129 审计实测：
  // `--super-key-bias 60` 加完后塞扎尔 29 次、罗德诺艾尔 19 次，与不加分时逐项相同，
  // 因为那 19 次发生时塞扎尔/武皇都不在场；只有最末几位小随从（须臾剑士 6→1、
  // 纯真卖报人 3→2）被压掉，总次数 75 一动不动。
  //
  // 用户口径是「超进化只给塞扎尔和武皇」，那是一个**排除式**规则：宁可这点攒着不用，
  // 也不给第三者。只有对非白名单目标罚分，才能让「先攒着」赢得 argmax。
  const superOtherBias = Number(opts.superOtherBias ?? opts.weights?.superOtherBias ?? 0) || 0;
  // `superNoEffectBias` —— 超进化 target **没有 `onSuperEvolve` 段**时加的分（负值＝罚）。
  //
  // 触发原因：24 局探针显示超进化 46 次里 `離合の有終・セタス＆メイシア`（10814110, 7 费）
  // 独占 16 次（34.8%），而它 `effects` 里**只有 onPlay，完全没有 onSuperEvolve** ——
  // 超进化它只是把身材变大，白扔一个超进化点。同期曲千代（超进化给疾驰）只拿到 5 次、
  // 鹿王（超进化给冰界鹿王纹章）只拿到 3 次。用户口径「超进化优先 鹿王、曲千代」。
  //
  // 与 `superOtherBias` 的区别：那个按**白名单**判（非 key 一律罚，会误伤「緑風のレイピア使い
  // 拿疾驰」这类有效果的非 key 牌）；这个按**卡面有没有超进化效果**判，是引擎已有的信息，
  // 属于「枚举/评分遗漏」类修复。默认 0 ⇒ 行为逐位不变。
  const superNoEffectBias = Number(opts.superNoEffectBias
    ?? opts.weights?.superNoEffectBias ?? 0) || 0;
  // `holdKeyUntilSuperBias` —— **本回合还不能超进化**（`me.superEvolveUnlocked` 为假）时
  // 打出 key 牌（`keyCardSet`，本卡组＝冰界鹿王 / 煙管の咎人・マガチヨ）的加价，负值＝劝留。
  //
  // 标定依据：24 局探针里曲千代**打出 27 次、离场 25 次**，其中打出时 combo+1<3 的
  // 有 24 次（88.9%）；打出回合分布 t3×2 t4×7 t5×5 t6×5 t7×5 t9×1 t10×1，而超进化
  // 46 次**全部落在 t7/t8/t9** —— 即 t6 之前打出的曲千代 100% 不可能当回合超进化，
  // 之后基本被杀掉，等于 3 费 3/3 白板，还烧掉了 t7「超进化曲千代拿疾驰」的机会。
  // 用户对局一的复盘原话：「t4 不要卖曲千代」。这条就是把那句话变成可测的分数项。
  //
  // 不能做成绝对禁止：手牌堆 3 张曲千代时全扣着会卡手，且没用完 PP 本身有惩罚，
  // 所以只在**有替代动作**时才翻转排序 —— 剂量要小（实测 −40 这一类已在小剂量区间）。
  const holdKeyUntilSuperBias = Number(opts.holdKeyUntilSuperBias
    ?? opts.weights?.holdKeyUntilSuperBias ?? 0) || 0;
  // ─────── 证据皇家（deck129）的三条动作层规则，默认全关 ⇒ 逐位不变 ───────
  //
  // 这三条都不是「给某个特征换个权重」的调参，而是**条件化的动作优先级**：
  // 同一张牌在不同手牌下的价值不同（启动护符）、同一张牌按另一套身材打出（表里侦探）、
  // 同一个动作要留给还没到场的随从（超进化）。叶值里这三件事全都不可见，所以只能
  // 挂在动作层 —— 与上面 `evolveBias` / `keyCardSet` 同一个理由。
  //
  // （1）「护符启动」双档价。用户口径：「手里有表里侦探才值得一直启动，否则在有剩余
  // 费用时启动」。神域的物证（90001210）的【启动】= 1 费抽 1 + **消灭自己战场上 1 个
  // 证据护符**，并触发手牌里表里侦探的「攻防交换 + 1 攻」被动。没有侦探时它只是
  // 「1 费换 1 张牌」，且每启动一次就吃掉自己一张护符；有侦探时它同时在给一张 9 费
  // 大牌叠身材、并且每次启动翻转一次攻/血（决定打出时落在哪一支入场曲上）。
  // 两者价值差一个量级，而叶值只看得见「手牌 +1、护符 −1」，看不见这条联动。
  const activateBias = Number(opts.activateBias ?? opts.weights?.activateBias ?? 0) || 0;
  const activateHotBias = Number(opts.activateHotBias ?? opts.weights?.activateHotBias ?? 0) || 0;
  const activateHotCards = Array.isArray(opts.activateHotCards) && opts.activateHotCards.length
    ? new Set(opts.activateHotCards.map(String)) : null;
  //
  // （2）「虹吸形态」偏好。用户口径：「表里侦探不一定要疾驰，也可以攻小于血，用于回血」。
  // 表里侦探的【入场曲】按**打出那一刻**的攻/血分两支：
  //   攻 < 血 ⇒ 本体得【虹吸】（打脸即回血）、复制得【毁灭】；
  //   攻 > 血 ⇒ 本体得【疾驰】、复制得【守护】。
  // 而手牌被动是「交换 + 1 攻」，所以形态由**启动次数的奇偶**决定 —— 这是一个纯动作层
  // 的取舍（先启动再打 / 直接打），12 步 rollout 之后两张卡的身材早被战斗改写，叶值
  // 分不出「这一步打出的是哪一支」。已判死的局面不加（斩杀时疾驰才是对的）。
  const siphonBias = Number(opts.siphonBias ?? opts.weights?.siphonBias ?? 0) || 0;
  const siphonCards = Array.isArray(opts.siphonCards) && opts.siphonCards.length
    ? new Set(opts.siphonCards.map(String)) : null;
  // 疾驰形态的独立偏置（默认 0）：与虹吸分开两档，才能只「轻推虹吸」而不惩罚疾驰
  // —— 用户口径是「不一定疾驰，也可以攻小于血」，是允许，不是禁止。
  const hasteBias = Number(opts.hasteBias ?? opts.weights?.hasteBias ?? 0) || 0;
  //
  // （3）「超进化留给关键牌」：抑制类规则，不复用上面的 `keyCardSet`。
  //
  // 上面那条 key-card 加价读的是 `state.me.board[ai]` —— 只在**关键牌已经在场上**时
  // 生效，对武皇的变貌·贝尔铁佐（10924120，10 费 2/12）等于永不触发：它在 T10 之前
  // 根本打不出来，实测加价后 720 局逐 seed 与基线完全一致（68.10）。
  //
  // 而且 ruleset 里 `evolution.sepStart = 2` —— 超进化点**整局只有 2 个，不按回合刷新**
  // （`perTurn: 1` 只是「一回合只能选其一」）。所以「至少留一个给贝尔铁佐」是硬约束：
  // 手里还捏着它、且只剩最后一个点时，把这最后一点留给别人的超进化要罚。
  const reserveSuperBias = Number(opts.reserveSuperBias ?? opts.weights?.reserveSuperBias ?? 0) || 0;
  const reserveSuperCards = Array.isArray(opts.reserveSuperCards) && opts.reserveSuperCards.length
    ? new Set(opts.reserveSuperCards.map(String)) : null;
  // 只在「最后一个点」时才保留：sepRemaining ≥ 2 时花掉一个仍能留一个，不必抑制。
  const reserveSuperWhenLeft = Number(opts.reserveSuperWhenLeft ?? 1) || 1;
  // 结构版保留（不依赖卡 id）：最后一个超进化点只配给 `attacksPerTurn > 1` 的随从。
  // 上一条 `reserveSuperCards` 要求「那张牌已经在手」才抑制，可是 10 费的武皇在 T7/T8
  // 通常还没抽到 —— 于是保留规则在最该生效的回合根本没触发。这条改成按结构判断：
  // 只要目标随从一回合只能打 1 次，就不值得花掉最后一个点。
  const reserveSuperStructural = Number(opts.reserveSuperStructural ?? 0) !== 0;
  // 保留的「时机」门控：小于这个回合数时不保留，照常花点。
  //
  // 为什么必须有这一条：保留点是**拿确定的当期收益换未来的期权**。超进化点在 T7/T8
  // 用在一个 5~7 费随从身上是立刻兑现的身材+效果，而 10 费的武皇要 T10~T11 才上场。
  // 实测（deck 90，40 局）不设门控时武皇超进化被拉高 8 倍（2→16 次），代价却是
  // 胜率 55.00%→47.50%：为了等它不仅少花点，还连带放弃 23 次更早的超进化。
  // 所以只有到了「武皇本回合或下回合就能落地」的回合，期权才开始值钱。
  const reserveSuperMinTurn = Number(opts.reserveSuperMinTurn ?? 0) || 0;
  // 超进化收益随「一回合攻击次数」放大。`attackTimes` 是叶值盲区（32 维 phi 没有这一维），
  // 但超进化的收益对 attackTimes:3 的随从不是 +2/+2，而是「身材加成 × 3 次攻击」，
  // 实际是同阶普通随从的 3 倍。按 `(攻击次数-1) × 攻击力` 线性放大。
  const superAtkTimesBias = Number(opts.superAtkTimesBias ?? opts.weights?.superAtkTimesBias ?? 0) || 0;
  // 指定卡「该打就打」加价（默认 0）。为武皇的变貌·贝尔铁佐（10 费 2/12）而设：
  // 它的强度全在 `attackTimes: 3`（一回合攻击 3 次）+ 疾驰/毁灭/守护/灵气，
  // 但这些**一条都没有进过叶值特征** —— 32 维 phiVector 里没有 attackTimes，
  // positionValue 只看攻/血，于是「10 费买 2 攻的随从」在启发式眼里极差，
  // 实测 DIAGCNT 出场数 0.00/game，整局躺在手里。这条旋钮把它从「估值盲区」
  // 里捞出来，是「至少留一个超进化给它」的前置条件（打不出来的牌不值得留点）。
  const playBias = Number(opts.playBias ?? opts.weights?.playBias ?? 0) || 0;
  const playBiasCards = Array.isArray(opts.playBiasCards) && opts.playBiasCards.length
    ? new Set(opts.playBiasCards.map(String)) : null;
  //
  // 「刷空气」惩罚：默认 0 ⇒ 逐位不变。
  //
  // 用户口径：「手上如果没有增幅收益卡，任何法术打出去 0 效果。如满血用法术回血，
  // 这种刷空气的行为都是副作用」——它们消耗 1 张手牌 + 资源、什么也没换来，应当
  // 排在「结束回合」**之下**，可现状相反。病灶就是上面 `endTurnNoApply` 那条注释
  // 描述的结构缺陷：END_TURN 的叶值是裸局面，而任何 PLAY_CARD 候选都在 12 步
  // rollout 里白拿一次「自己的额外回合」（`applyActionLocally` 恒作用在 s.me 上）。
  //
  // 这里不改 rollout，只在动作层补一笔瞬时差分：**打出去之后 Φ 没涨、手牌却净少
  // 一张**的候选扣分。三条豁免避免误伤：
  //   1. 只罚法术 —— 随从/护符打出去留在场上，入场曲落空它本身也是资产；
  //   2. 卡面自己换资源（抽牌/检索/回收）的，以及手里有吃【魔力增幅】的卡时打的
  //      法术（涨的是计数，Φ 里 `w.boost` 在 boostWeight=0 时看不见，但确是收益）；
  //   3. Φ 只要有一点涨（解场/打脸/真的救回血/铺场）就不算空过。
  //
  // 比较用 `ensembleValue` 而不是 `positionValue`，与候选排序同一口径（学到 V 时
  // 也成立）。量级参考：Φ 典型值几十~几百，`ROLLOUT.lethal`=1000。
  const wastePenalty = Number(opts.wastePenalty ?? opts.weights?.wastePenalty ?? 0) || 0;
  // ─────── 用户报评的三条评分缺陷（默认全关 ⇒ 逐位不变）───────
  //
  // 这三件都不是引擎错，而是**叶值 Φ 结构上看不见**，只能在动作层补价。
  //
  // (a) `attackOverflowPenalty` —— 「T4 我方 42 不打脸而解场 11」（用户报的第 2 条）
  //     缺陷是**分工**，不是**溢出**：该解场时解场没错，错在让攻击力最高的随从去解，
  //     把本可以直接打脸的点数消耗在超杀上。判据因此是「有没有另一个攻击力更小、
  //     还没攻击的随从本来就能杀掉它」，罚的是 `atkU − alt` 这点白丢的脸伤。
  //     （第一版按纯溢出量线性罚，360 局实测 −15.0pp：它连「唯一能解的随从」一起罚，
  //     等于让卡组放着场面不换，把血差整段让出去。这个反面结果就是判据该这么定的原因。）
  //     为什么现有的两个旋钮都做不到：
  //       · `earlyFace` 按**回合**给 faceDamage 乘倍数，对这一手是不是亏交换一无所知；
  //       · `wastePenalty` 是「出牌空过」（`isWastePlay`），完全不看攻击。
  //     豁免：`Math.abs(sc) >= ROLLOUT.lethal` 的斩杀手不罚 —— 那手该解就是该解。
  const attackOverflowPenalty = Number(opts.attackOverflowPenalty
    ?? opts.weights?.attackOverflowPenalty ?? 0) || 0;
  // (b) `comboDrawWaitPenalty` ——「要过牌，先攒够连击再出 3 费法术，连击越高抽越多」
  //     （用户报的第 3 条）优雅なる虫風花 3 费，`draw:{countSpec:{counter:'combo'}}`
  //     ⇒ 抽牌数 = 打出时的连击数。同一回合里越晚打抽得越多，叶值只看抽完的手牌数，
  //     看不见「现在打少抽了几张」。罚分 = 本回合还能再堆的连击数 × 每张牌定价。
  const comboDrawWaitPenalty = Number(opts.comboDrawWaitPenalty
    ?? opts.weights?.comboDrawWaitPenalty ?? 0) || 0;
  // (b0) `comboZeroSkip`（默认**开**）—— 连击数为 0 时打出「抽 X 张，X 为自己的连击」
  //     是**确定性**零收益：3 费换 0 张，而且连击按回合重置，下回合照样是 0，
  //     事后没有任何补偿通道。这类「打了等于没打」不该用软加价（那要权衡），
  //     直接压出 lethal 线即等价于从候选里剔除；结束回合永远是合法后备，不会无解。
  //     与 (b) 的分工：(b) 管「现在打少抽几张」，这条管「打了一张都抽不到」。
  //     要回归对照就传 `--combo-zero-skip 0`。
  const comboZeroSkip = (Number(opts.comboZeroSkip ?? opts.weights?.comboZeroSkip ?? 1) || 0) !== 0;
  // (b0') `comboDrawMinCombo`（默认 0＝关）—— 「抽 X 张，X 为连击」的牌，打完至少要抽到
  //     多少张才值得打。**门槛**语义，不是斜率（用户口径：「优雅的虫风花至少过 3 4 张才值钱」）。
  //     【连击】含这张牌自身：裸出＝1 连击＝抽 1 张，所以要「连击 3」只需在它之前打出 2 张。
  //     ⇒ N=3 时，打出前 `comboNow` 必须 ≥ 2。
  //     与 (b0) 的关系：(b0) `comboZeroSkip` 只堵「打出后连击 1（抽 1 张）」这种极端，
  //     N=3 会把「打出后 1~2 张」都堵掉，(b0) 成为其特例。
  //     之所以用压出 lethal 线的硬剔除而不是软加价：这不是权衡题，是「3 费换 1 张」的
  //     确定性亏损，而且连击按回合清零、下回合重新从 0 开始，事后没有补偿通道。
  const comboDrawMinCombo = Math.max(0, Math.floor(Number(opts.comboDrawMinCombo
    ?? opts.weights?.comboDrawMinCombo ?? 0) || 0));
  // (b0'') `comboGateDrawWait`（默认 0＝关）—— 卡面自带「连击N」门槛的**过牌**牌
  //     （発芽の組員 `onPlay.draw 1, gate combo≥3`、枝葉の舎弟頭 `onPlay.draw 2, gate combo≥3`）。
  //     这类牌打完 comboNow+1 < N 时抽牌段整段不发动，牌退化成白板随从。
  //
  //     为什么值得单独一条：实测 deck130 vs deck11 十二局，这类牌打出 **25 次、16 次没触发**，
  //     应抽 39 张实抽 **14 张** —— 而全副牌真正净赚手牌的过牌只有这几张（大遊戯世界靠亡语慢、
  //     グルーミーガール是换 1 抽 1 净零），所以这就是「过牌很多却缺牌」的直接原因。
  //     口径已用日志反推验证：未触发行下一步手牌 Δ=−1（只打出），触发行 Δ=0/+1。
  //
  //     罚分只在「本回合还补得上」时生效（与 (b1) `comboWindowMissBias` 同一教训：
  //     按张数判可行性会恒真，必须按 PP 预算判；付不起就是唯一选择，罚它等于禁牌）。
  const comboGateDrawWait = Number(opts.comboGateDrawWait
    ?? opts.weights?.comboGateDrawWait ?? 0) || 0;
  // (b0''a) 上面那笔罚分的**分档**开关。用户口径：「抽1可以卖，抽2尽量触发」。
  //
  //   `comboGateDrawWaitPerDraw` > 0 ⇒ 罚分 × 这一手本该抽几张（抽1 罚 W、抽2 罚 2W）。
  //   `comboGateDrawWaitSkip1`  > 0 ⇒ 只罚抽 ≥2 张的牌，抽 1 张的完全不罚（当垫连击料用）。
  //
  // 标定（48 seed × 60 局，配对 vs 等权 W=25 的 80.35%）：
  //   · PerDraw 单开：80.72%，Δ+0.36，SE 0.21，t 1.73，CI[-0.06,+0.79] ⇒ **跨 0，不采用**。
  //   两个开关默认 0 ⇒ 逐位退回已采用的等权行为，不改变基线。
  const comboGateDrawWaitPerDraw = Number(opts.comboGateDrawWaitPerDraw
    ?? opts.weights?.comboGateDrawWaitPerDraw ?? 0) || 0;
  const comboGateDrawWaitSkip1 = Number(opts.comboGateDrawWaitSkip1
    ?? opts.weights?.comboGateDrawWaitSkip1 ?? 0) || 0;
  // (b0''c) `comboBlankPenalty` —— 补上 (b0'') **唯一漏掉的那一半**：垫不齐时也要罚。
  //
  // 上面 L814-815 的旧口径是「付不起就是唯一选择，罚它等于禁牌」，所以 `comboGateDrawWait`
  // 只在 `fillNow >= missDraw`（本回合 PP 还补得上缺口）时生效。实测这条豁免被钻得很彻底：
  // 24 局探针里 発芽の組員 白打率 44.8%、枝葉の舎弟頭 42.9% —— 恰恰都发生在早期低 PP 回合，
  // 那时**永远**垫不齐门槛，于是罚分一次都没落下。
  //
  // 用户口径直接推翻旧结论（原话）：
  //   「即使空过也不要卖枝叶，枝叶是2费13，不触发连击纯亏」
  //   「如果不需要解场，发芽，妖精也可以看情况不打」
  // 也就是：垫不齐时打出去不是「唯一选择」，而是**比空过更差的选择**——2 费换一张
  // 1/3 白板，同时还烧掉一张连击子弹，双输。所以这里按同一缺口判据、同一档位权重罚。
  //
  // 与 `comboGateDrawWait` **互斥**（if / else if）：补得上罚「等」，补不上罚「别打」，
  // 同一个动作永不被罚两次。默认 0 ⇒ 逐位退回已采用的基线行为。
  const comboBlankPenalty = Number(opts.comboBlankPenalty
    ?? opts.weights?.comboBlankPenalty ?? 0) || 0;
  // (b0'''b) `bulletNoAnaEmbPenalty` —— 用户 20260101 复盘 T9 的直接落地。
  //
  // 用户原话：「T9，不需要打连击，浪费一个奥秘。」那一步打的是**森林的奥秘**（90011310，
  // 0 费法术【启动】破坏本卡牌，给自己战场 1 个随从 +1/+1，自身无连击依赖）。
  //
  // 为什么这一手在白板意义上是**净零**而不只是「收益小」：
  // 森林的奥秘只有两个来源 —— 冰界鹿王（10714120）入场给的 2 张，以及冰界鹿王纹章
  // （effectId 10714122，吟唱_3，`onTurnEnd` 且 `combo>=3`）每回合结算时**恰好还给 1 张**。
  // 所以当**只有鹿王纹章**在场时，用一张奥秘去垫 1 点连击、让纹章多兑现一次，
  // 等于「吃掉 1 张、拿回 1 张」，净资源不变，而 +1/+1 也本来就已由纹章付过
  // ⇒ 这一手的边际收益是 0，纯烧一张手牌位与一个动作。
  // 反例（必须**不**罚）：安娜提玛纹章（effectId 10714112）在场时，兑现是
  // 「自己牌库里所有随从 +1/+1」——那才是这套牌真正的制胜兑现，此时垫子弹极值。
  //
  // 所以判据是「**没有安娜纹章** 且 **连击已经够 3 了还在堆**」⇒ 纯烧子弹不兑现任何东西。
  //
  // ⚠ 方向修正记录（别再把条件写反）：第一版写成 `comboPreBul + 1 < 3`（凑不到 3 时罚），
  // 那是**完全反的** —— 凑不到 3 时这张 0 费法术恰恰是全套牌最便宜的垫子，罚它等于拆掉
  // 连击引擎。实测那种写法 8-seed vs19 三档全负且 CI 不含 0（60 → −0.41±0.26，
  // 150/400 → −0.38±0.25）。用户的 T9 不是说「凑不齐还硬凑」，而是「已经凑够了还凑」：
  // 那一帧 combo 由 5 推 6，鹿王纹章每回合只还 1 张、兑现也只要 combo>=3 ⇒ 溢出部分
  // 一分不值。所以门是 `comboPreBul + 1 > 3`（打完溢出）。
  const bulletNoAnaEmbPenalty = Number(opts.bulletNoAnaEmbPenalty
    ?? opts.weights?.bulletNoAnaEmbPenalty ?? 0) || 0;
  const bulletNoAnaEmbCards = Array.isArray(opts.bulletNoAnaEmbCards)
    ? opts.bulletNoAnaEmbCards.map((c) => String(c))
    : (Array.isArray(opts.weights?.bulletNoAnaEmbCards)
      ? opts.weights.bulletNoAnaEmbCards.map((c) => String(c))
      : ['90011310']);
  const bulletNoAnaEmbSet = bulletNoAnaEmbPenalty !== 0 && bulletNoAnaEmbCards.length > 0
    ? new Set(bulletNoAnaEmbCards) : null;
  // (b0''b) `gateDmgWait` —— (b0'') 的**兄弟条款**，作用于「连击N」门槛的**伤害段**而不是抽牌段。
  //
  // 触发牌：曲千代 `onPlay.damage[1] = {to:'enemyFollowerAll', amount:4, gate:{counter:combo,min:3}}`。
  // 连击不到 3 时它只打单体 4 伤，**全场 4 伤整段白扔** —— 比白抽 1~2 张贵得多，是解场主力。
  //
  // 为什么值得单列：24 局探针（`tmp_qcd_probe.mjs`）显示曲千代被拿去「卖」得非常彻底 ——
  //   打出 27 次，其中 24 次（88.9%）打出时 combo+1<3（连击 0 共 14 次、连击 1 共 10 次），
  //   即近九成的曲千代只是一张 3 费 3/3 白板，同时还把「t7 超进化拿疾驰」的机会提前浪费掉了。
  //   t7 时手上 key 均 1.08 张且 100% 出得起，但场上 key 均 0.00 张 ⇒ 打不出去才是瓶颈。
  //
  // 可行性判据与 (b0'') 完全一致（PP 预算贪心，付不起就不罚）；默认 0 ⇒ 行为逐位不变。
  const gateDmgWait = Number(opts.gateDmgWait
    ?? opts.weights?.gateDmgWait ?? 0) || 0;
  // (a2) `badTradePenalty` —— 禁止「打不死还主动撞」的自杀式交换。
  //
  // 由来：`tmp_std3.mjs` 探针（deck130 vs deck11，24 局）量到进化回合后 107 次交换里
  // **26 次是白送**（白送率 24.3%），且 26/26 全部满足「我方攻击力 < 敌方剩余血量」——
  // 典型形态是 1/1 妖精去撞 5/5 ダストデイズ、或 2/2 ササニド 撞 4/4 モエル。
  // 我方白死一个随从，敌方血量没掉，还白送对方一次反击 —— 纯粹的负和动作。
  //
  // 为什么不是 `killBonus`：`killBonus` 只奖励「真能打死且自己不死」的好交易，
  // 对坏交易完全不表态（缺省 0）。而 `attackOverflowPenalty` 管的是「用大随从解小怪」
  // 的溢出，也不管「根本解不掉」。这一条补的正是第三种：**打不动还要撞**。
  //
  // 罚分强度按「净亏」计价：我方攻击力低于目标剩余血量的差额 × W，
  // 再加上我方也会被打死时的额外亏损（我方随从血量上限 × W）。
  // 默认 0 ⇒ 行为逐位不变。
  const badTradePenalty = Number(opts.badTradePenalty
    ?? opts.weights?.badTradePenalty ?? 0) || 0;
  // (b0''c) `comboPrepBias` —— 正向的「先垫连击」：手上有打得起、但连击还差几张的 payoff，
  // 而当前这一手是**便宜的非 payoff 牌**时加分。
  //
  // 与 `gateDmgWait` / `comboGateDrawWait` 的分工：那两条是**罚**白打（事后否决），
  // 这一条是**奖**垫牌（事前排序）。探针显示进化回合后连击卡触发率只有 45.0%，
  // 其中曲千代 16.7%（3/18）—— 22 次白打**全部**发生在敌方有场面时，且 20 次手牌 ≥3、
  // 15 次 PP 剩 ≥5，说明「先花 2 费垫两张再打曲千代」在多数场合**是付得起的**，
  // 只是评分看不到「垫完下一手 payoff 就兑现」这件事。
  //
  // 判据：`combo + 1 + (本手垫的张数)` 能补上手牌里最便宜的那个 payoff 的缺口。
  // 默认 0 ⇒ 行为逐位不变。
  const comboPrepBias = Number(opts.comboPrepBias
    ?? opts.weights?.comboPrepBias ?? 0) || 0;
  // (c) `overflowGuard` —— 抽牌前先看会不会爆牌（ruleset.handMax = 9）。
  //
  // 用户第 3 条：抽卡修好后可能会爆牌，要能做手牌管理。当前探针量到预测溢出 0 张、
  // 最大手牌 9、回合末满手 0 次 ⇒ 现在不爆，这条是**预防性**的：
  // 一旦后续把 `comboGateDrawWait` 之类的抽牌放开，溢出的那几张会直接变成弃牌。
  // 罚分 = 溢出张数 × W。默认 0 ⇒ 行为逐位不变。
  const overflowGuard = Number(opts.overflowGuard
    ?? opts.weights?.overflowGuard ?? 0) || 0;
  // (b1) `comboWindowBias` / `comboWindowMissBias` —— 牌序调度：「先垫牌，再打 payoff」。
  //
  // deck 130 里有 5 张牌把收益 gate 在 combo>=3：発芽の組員（抽 1）、枝葉の舎弟頭（抽 2）、
  // 緑風のレイピア使い（得疾驰）、曲千代（单体 4 伤 → 全体 4 伤）、緋岸橙酔（回合末减费）。
  // `gateSatisfied` 读到的是**含本卡**的 combo —— `mock-game.js` 里 `bumpCounters(..., 'PLAY_CARD', ...)`
  // 排在单位落地与入场曲结算**之前**，所以本回合打出的第 N 张牌，其 gate 读到的是 N。
  // 也就是说 `gate:{min:3}` 在第 3 张打出时就成立，不必等到第 4 张。
  // （这条注释曾长期写成相反的方向，是 combo 相关实验反复误判的源头，已按引擎实测更正。）
  //
  // 探针 `tmp_combo_probe.mjs`（20 局、99 次打出）量到现状兑现率只有 19.2%，而未达标的
  // 80 次里有 57.5% 是「本回合后来确实达标了」⇒ 纯牌序问题，不是弹药不足。
  //
  // 与 `combo3Bias` 的分工（那条为什么测不出效果）：它读**动作后**的 combo（`ca`），对所有
  // PLAY_CARD 候选同价，分辨不出「打的是 payoff」还是「打的是垫脚」；这条只认**自带 combo
  // gate 的牌**，读**动作前**的 combo（`cb`），所以能直接给出「早打 0 分 / 晚打 +b」的排序差。
  // `comboWindowBias` = 兑现（cb >= min）时的加价；`comboWindowMissBias` = 打早时的扣分，
  // 且只在「本回合缺口还补得上」时生效 —— 补不上就说明这个窗口本来开不了，罚它等于禁牌。
  const comboWindowBias = Number(opts.comboWindowBias
    ?? opts.weights?.comboWindowBias ?? 0) || 0;
  const comboWindowMissBias = Number(opts.comboWindowMissBias
    ?? opts.weights?.comboWindowMissBias ?? 0) || 0;
  // (c) `emblemSuperEvoBias` ——「t8 鹿王 88 …没有超进化」（用户报的第 5 条）
  //     超进化**授予纹章**的随从应当优先超进化：冰界鹿王 `onSuperEvolve.emblemGain`
  //     ⇒ 88 且回合末按自身攻击力对敌方全体分配伤害，是整套牌的收尾。
  //     与 `anathemaDearSuperEvoBias` 的分工：那个按卡 id 硬编码安娜提玛，
  //     这个按**结构**（该随从超进化是否给纹章、且该纹章还没拿到）判定，覆盖全卡库。
  const emblemSuperEvoBias = Number(opts.emblemSuperEvoBias
    ?? opts.weights?.emblemSuperEvoBias ?? 0) || 0;
  // ─────── 連撃妖（deck 11）的四条条件化权重，默认全关 ⇒ 逐位不变 ───────
  //
  // 用户口径：「要加强手上没妖安娜提玛时过牌的权重，有安娜提玛时 3 连击的权重。
  // 第二个安娜提玛进化点的重要性。触发效果越多，过牌权重越高。」
  //
  // 为什么这四条只能挂在动作层：連撃妖的制胜线是「操量的安纳提玛·达斯特迪兹
  // （10714110，4 费 3/3）进化 → 得纹章【吟唱_3】【连击_3】每回合末给**牌组全体**
  // +1/+1，叠满 3 次后靠被养大的疾驰（マガチヨ/レイピア使い）收尾」。这条线上真正
  // 决定胜负的三个量 —— 纹章剩余吟唱、牌组累计 buff 次数、牌组里被养大的疾驰数量
  // —— 在 32 维 Φ 里**一个都没有**（v3 加过 combo/身材维，实测决策点内变化率 0.0%），
  // 12 步 rollout 又跨不出回合边界，所以叶值天然看不见。既然学不出来，就按规则
  // 直接定价，交给动作层。
  //
  // 四条规则共用同一个开关 `anathemaCards`（安娜提玛的卡 id 集合）：集合为空 ⇒
  // 整段不执行，其它卡组（含 deck128/129）的历史口径逐位不变。
  const anathemaCards = Array.isArray(opts.anathemaCards) && opts.anathemaCards.length
    ? new Set(opts.anathemaCards.map(String)) : null;
  // 纹章满吟唱值（data/emblems.json 里该纹章是 countdown:3）。投影里只有 `countdown`
  // 一个可读量，用「满吟唱 − 剩余」换算成**已激发次数**，供规则 (4) 用。
  const anathemaMaxTrig = Number(opts.anathemaMaxTrig ?? opts.weights?.anathemaMaxTrig ?? 3) || 3;
  // （1）过牌权重：手上**没有**安娜提玛时抬价。
  //
  // 论据是牌序而不是牌差：整局只有 2 个进化点，而开纹章必须先打出安娜提玛再进化它，
  // 所以「安娜提玛在哪」决定了这一整局的起跑时间。手里没有它时，任何过牌/检索候选
  // 的价值都高于 Φ 给出的净值 —— 它摸到安娜提玛的概率是这条线的全部希望。反之手里
  // 已经有一张时，再过牌只是把它往后推，收益递减。
  //
  // 判据必须按**卡面文本**判（`RESOURCE_TEXT`），不能看浅模拟后的手牌数：浅模拟
  // 故意不落抽到的卡（core/legality.js 的 simDraw），抽牌法术只会让手牌少一张。
  const anathemaDrawBias = Number(opts.anathemaDrawBias ?? opts.weights?.anathemaDrawBias ?? 0) || 0;
  // （4）纹章每**已激发**一次，过牌再加这么多。用户口径「触发效果越多，过牌权重越高」：
  // 纹章已经把牌组养大过几轮后，牌组里每一张被 buff 过的疾驰都更接近「拍下去就赢」，
  // 此时摸到它们的价值高于起手摸牌，过牌该更贵。
  const anathemaDrawTrigGain = Number(opts.anathemaDrawTrigGain ?? opts.weights?.anathemaDrawTrigGain ?? 0) || 0;
  // （2）连击权重：手里**有**安娜提玛时，把【连击】推到门槛的候选抬价。
  //
  // 纹章的门控是 `combo >= 3`（data/emblems.json 的 gate.src=counter/key=combo/min=3）：
  // 回合结束时连击不到 3，这次吟唱**白走一格**。也就是说连击不是「多一点更好」，
  // 而是一个**阈值** —— 叶值里 2 连击和 3 连击的差别应该很大，Φ 里却几乎没有差别。
  // `combo3CrossBias` 单独给「这一步刚好跨过门槛」再加一份，让 rollout 优先把第 3 张
  // 打出去，而不是均匀地把 5 张牌摊在门槛两侧。
  const anathemaCombo3Bias = Number(opts.anathemaCombo3Bias ?? opts.weights?.anathemaCombo3Bias ?? 0) || 0;
  const anathemaCombo3CrossBias = Number(opts.anathemaCombo3CrossBias ?? opts.weights?.anathemaCombo3CrossBias ?? 0) || 0;
  const anathemaComboMin = Number(opts.anathemaComboMin ?? opts.weights?.anathemaComboMin ?? 3) || 3;
  // （2b）同一件事的**有区分度**形态：差 1~2 张就到门槛时，别急着结束回合。
  //
  // 为什么需要第二个形态：`combo3Bias` 给同一回合内所有已达标候选加的是**同一个常数**，
  // 改不动它们彼此的排序，只改得动「出牌 vs 结束回合」这一类跨类型比较 —— 但它的门控
  // 写的是 `ca >= min`（已经达标），恰恰在「还没达标」时不生效。实测 combo3Bias 剂量
  // 12 与 24 都测不动（配对 SE 只有 0.19 / 0.37），就是因为它没有区分度。
  // 而纹章白走一格的真实形态是「回合到此为止，连击停在 1 或 2」，那正是一次
  // 「结束回合 vs 再打一张」的跨类型比较。门控 `combo >= min-2`（差 1~2 张）表示
  // 本回合还救得回来，此时结束回合就是主动放弃这一格吟唱。
  const anathemaCombo3EndBias = Number(opts.anathemaCombo3EndBias ?? opts.weights?.anathemaCombo3EndBias ?? 0) || 0;
  // （2c2）**可行性判据**：只奖励「打完这张之后，本回合还够 PP 和手牌补满缺口」的路线，
  // 不给任何牌负分。用户口径「有纹章必须 3 连击，除非能斩杀」落到引擎里就是这一条。
  //
  // 为什么不复用 2c（`anathemaCheapBias`）：2c 按 `cost` 罚贵牌，是**无条件**压制，
  // 实测四档单调有害（-2 → 60.00 / -3 → 59.58 / -4 → 59.76 / -6 → 58.26，基线 80.91），
  // 因为本套牌的赢牌本身就是贵牌（赛德斯 7 费、鹿王 6 费），纹章在场后每回合压制它们＝自断杀招。
  //
  // 为什么不复用 `anathemaCostEffBias`：那项走「每点 combo 的费用 > knee」再算最便宜替代品，
  // 绕了两道近似，实测 0/20/60/120 四档无效。这里直接问可行性，不做费用效率的代理。
  const anathemaFeasibleBias = Number(opts.anathemaFeasibleBias ?? opts.weights?.anathemaFeasibleBias ?? 0) || 0;
  // （2c）凑连击**唯一**有杠杆的形态：在「本回合连击还没到门槛」的窗口里偏好**便宜**的牌。
  //
  // 推理链：回合末的连击数 = 本回合打出的牌数（`counters.combo` scope=turn，回合开始清零），
  // 与**出牌顺序无关**，只由可用费用决定。所以动作层唯一能提高回合末连击数的做法，是让这
  // 一回合多挤出一张牌 —— 也就是偏向低费。两条更直觉的形态都被实测否掉：
  //   · `combo3Bias`（给已达标候选加价）对同回合内所有达标候选加**同一常数**⇒ 无区分度，
  //     剂量 12/24 的配对 SE 只有 0.19/0.37，测不动；
  //   · `combo3EndBias`（罚「差 1~2 张却结束回合」，机会 5.63 次/局）在 rollout 下 END_TURN
  //     候选**从不被选**（`endTurnNoApply` 下它不 rollout，叶值天然落后）；罚 −16 逐位无变化，
  //     而把它抬到 +100 又直接跌到 0.21% ⇒ 这是悬崖不是斜坡，不能当细调旋钮。
  // 门控取「纹章在场且本回合还没达标」，一旦达标立刻撤销，避免无谓地压低高费牌的身价。
  const anathemaCheapBias = Number(opts.anathemaCheapBias ?? opts.weights?.anathemaCheapBias ?? 0) || 0;
  // （2d）**达标之后把「连击填充弹」留住**。
  //
  // 用户口径：「达到 3 连击后，降低手中连击子弹的分数（1 费、0 费的各种牌），保证需要连击时
  // 可以用低费填充」。上一条 `anathemaCheapBias` 是这根杠杆的另一端：它在 `combo < 3` 的窗口里
  // **抬**便宜牌（用小费把本回合张数挤上去）；本项在 `combo >= 3` 之后**压**同一批牌 ——
  // 这一回合的连击已经够了，再打它们只是把下一回合的填充料花掉。
  //
  // 三条必须写死的边界（都是前面实测换来的）：
  //   · 外层 `Math.abs(sc) < ROLLOUT.lethal` 已把「能斩杀的候选」整段豁免，压价不会挡住斩杀；
  //   · 门控取 `hasAna || anaEmb.count >= 1`（与 2c/2b 同一口径）：纹章不在场、手上也没有安娜提玛
  //     时这条链没启动，压价纯属干扰；
  //   · 费用判据取**原始费用** `originalCost ?? cost`：手牌条目由 `core/tohand.js` L102 构造，
  //     降费只改 `cost`、保留 `originalCost`。若读降费后的 `cost`，「被降到 0/1 费的アナテマ
  //     或セタス」也会吃这记压价 —— 那正是本卡组最该打出去的斩杀牌，属反向事故。
  //
  // 剂量单位是「一张原始 0/1 费牌值多少分」，默认 0 ⇒ 不进热路径。**取负值才是本意**（压价）。
  // 与 `anathemaTurnEndTrigBias` 的关键区别：那条奖励「收手」，实测把「剩 PP 收手」推到
  // 10.9% / 空过率翻倍（−2.99pp）；这条只压**特定费用档的特定动作**，不奖励不动。
  const anathemaFillHoldBias = Number(opts.anathemaFillHoldBias ?? opts.weights?.anathemaFillHoldBias ?? 0) || 0;
  // 「填充弹」的费用上限：**原始费用** `originalCost ?? cost` <= 该值才算（默认 1 = 0 费与 1 费）。
  // 单独开成参数是为了能扫「只压 0 费」/「0~2 费全压」，0 是合法值故不能写 `|| 1`。
  const anathemaFillMaxCostRaw = Number(opts.anathemaFillMaxCost ?? opts.weights?.anathemaFillMaxCost ?? 1);
  const anathemaFillMaxCost = Number.isFinite(anathemaFillMaxCostRaw) ? anathemaFillMaxCostRaw : 1;
  // 填充弹的**精确卡号白名单**（可选）。用户口径点到的是两种具体 token：
  //   · `90011110` フェアリー 妖精 —— 1 费 1/1 突进（ミロク/レイピア使い 等生成）；
  //   · `90011310` 森の神秘「森林的奥秘」—— 0 费，鹿王 `10714120` 入场曲给 2 张。
  // 费用判据做不到这件事：妖精与 deck 里 12 张 1 费**引擎牌**（モエル/大遊戯世界/ササニド/
  // 発芽の組員 …）同档，按费用压必然误伤它们 —— 实测 `fill-max-cost 1` 的 −0.88pp 就是这么来的。
  // 给了白名单就只认卡号（不吃降费影响：妖精被降到 0 费也照样命中）；没给则沿用费用判据。
  const anathemaFillCards = (() => {
    const raw = opts.anathemaFillCards ?? opts.weights?.anathemaFillCards;
    if (Array.isArray(raw)) return raw.map(Number).filter(Number.isFinite);
    if (typeof raw === 'string' && raw.trim()) return raw.split(',').map((s) => Number(s.trim())).filter(Number.isFinite);
    return [];
  })();
  const anathemaFillCardSet = anathemaFillCards.length ? new Set(anathemaFillCards) : null;
  // （2d-b）「不乱交 1 费」**不在这里实现**。
  //
  // 曾在本文件（`scoreCandidatesRollout`）里加过一段 `cheapNoClear*` 罚项，剂量从 −8 扫到 −24
  // 读数逐位不变。根因不是条件不成立，而是**作用点选错了**：`scoreCandidatesRollout` 是 A4（`heur`
  // 臂）的打分器；A7（`te` 臂）的叶值是 `te-leaf.js` 的 `buildTeLeaf`，`turn-ends.js` 的
  // `enumerateTurnEnds` 全程**不调用**本函数。真正的实现在 `te-leaf.js` 第 ⑪ 项，
  // 因为它需要 `path`（本回合打出的动作序列）才能认出「这张 1 费是哪一步交出去的」。
  // 详见 STATUS.md §8.41。
  // （0b）**进化配额的守门**（默认 0 ⇒ 不进热路径；负值才是本意）。
  //
  // 24 局链路时序诊断（tools/train/tmp_ana_timing.mjs，对手 0/2/11/62 各 6 局）把整条链拆成
  // 四段，读数：进手 17/24 → 打出 15/24（第 5.07 回合）→ **得纹章 10/24**（第 5.90 回合）→
  // 纹章在世 0.75 回合/局 → 兑现 0.42 次/局。漏损最大的一环是「打出 → 进化」（15 → 10），
  // 归因：5 局未进化里 **4 局是上场后被解掉**、只有 1 局是仍在场上没进化。
  //
  // 同一批诊断还否掉了两个直觉解释：
  //   · EP 不够 —— 安娜提玛打出时 EP 余额均 3.40，「EP 全空 + 无纹章 + 仍握安娜提玛」的收手
  //     回合只有 0.04 次/局。EP 根本不稀缺。
  //   · 不想进化 —— `anathemaEvoMissingBias` 已经就给「进化安娜提玛」加价，且把剂量从 25 抬到
  //     60/100 实测无收益（79.436 / 79.488 vs 25 的 79.673，SE≈0.85）。
  // 真正稀缺的**看起来**是进化配额：core/legality.js L835 `!me.evolvedThisTurn`，每回合只能进化
  // 一个单位；而首次对别的随从进化实测发生在第 5.25 回合，紧贴安娜提玛落地（第 5.07）那一带。
  // 于是当初的假设是「配额先被花掉 ⇒ 它裸站一整个对手回合 ⇒ 被解」。
  //
  // **这个假设已被实测否掉**（tools/train/tmp_ana_timing.mjs --probe 1 逐决策点探针）：
  // 两个门控形态在实战窗口里几乎不同时成立 —— 想打安娜提玛时 PP 够、但场上常常没有可进化的
  // 随从；真去点 EVOLVE 时 PP 已被花到 0-2 费，4 费的它打不出来。剂量 -60 / -200 与锚点
  // 79.673±0.870 **逐位相同**，即纯粹的 no-op。瓶颈是 PP 曲线决定的落地时机 + 纹章 0.75
  // 回合就到期，不是配额取舍。这条旋钮只作为否定证据留档，别再烧 bench 预算。
  const anathemaEvoGuardBias = Number(opts.anathemaEvoGuardBias ?? opts.weights?.anathemaEvoGuardBias ?? 0) || 0;
  // （1'）「尽快找到一张安娜提玛」的正确量：按**牌库命中概率**给过牌定价。
  //
  // 常数加价（上一条 `anathemaDrawBias`）实测无效（64 seeds / 23040 局：+0.10 ± 0.21），
  // 原因是它对「第 3 回合牌库 35 张还剩 3 张安娜提玛」和「第 8 回合牌库 12 张还剩 0 张」
  // 给的是同一个价。用户口径要的是「尽快找到一张」，那就该按概率定价：
  //     p = 剩余安娜提玛 / deckCount      （牌表 3 张，扣除手上/场上/墓地）
  // 牌库内容本身不可见（投影只有 `deckCount`），但 `cemetery.entries` 与手牌可见 ⇒
  // 「还剩几张」可以算出来，这是本投影下能得到的最接近真值的近似。
  const anathemaFindBias = Number(opts.anathemaFindBias ?? opts.weights?.anathemaFindBias ?? 0) || 0;
  // 牌表里安娜提玛的总张数（连击妖 = 3），只用于算 p。
  const anathemaAnaTotal = Number(opts.anathemaAnaTotal ?? opts.weights?.anathemaAnaTotal ?? 3) || 3;
  // （2'）「纹章触发过之后，大身材的疾驰/守护更值钱」：叶值项 = Σ 身材 × 疾驰/守护 × 系数。
  //
  // 这是 Φ 里没有的量：Φ 只按 `myBoardAttack`/`myBoardHealth` 汇总，**不区分随从能不能打脸**。
  // 而连击妖的收头完全靠疾驰（`grants` 里 `canHitLeader` 才是真疾驰；手牌只能从 `keywords`
  // 粗判，因为条件性疾驰如「【连击_3】获得疾驰」在 `keywords` 里也含「疾驰」）。
  // 纹章 `selfDeckFollowerAll` 每次触发给**牌库**随从 +1/+1 ⇒ 激发的次数越多，
  // 场上的疾驰身材越代表「已经兑现的伤害」，故乘 `1 + trigGain × trig`。
  // `wardW` 让守护与疾驰共用同一条公式（用户口径「疾驰、守护等」），默认等权。
  // `handW` 默认 0：只在需要时把手牌也算进来（手牌疾驰有误判风险）。
  const anathemaBodyBias = Number(opts.anathemaBodyBias ?? opts.weights?.anathemaBodyBias ?? 0) || 0;
  const anathemaBodyTrigGain = Number(opts.anathemaBodyTrigGain ?? opts.weights?.anathemaBodyTrigGain ?? 0) || 0;
  const anathemaBodyWardW = Number(opts.anathemaBodyWardW ?? opts.weights?.anathemaBodyWardW ?? 1);
  const anathemaBodyHandW = Number(opts.anathemaBodyHandW ?? opts.weights?.anathemaBodyHandW ?? 0) || 0;
  // （5）回合末触发估值：**期数项**，直接给「本回合末这一次纹章触发」定价。
  //
  // 这是整轮里唯一改**信息时点**而不是改权重的做法，动机来自前面六条为什么全死的根因：
  // 叶值根本看不见纹章兑现。
  //   · `applyActionLocally(END_TURN)`（legality.js L1479 起）确实跑了完整回合末结算：
  //     `tickEmblems` 让 countdown 减 1，`onTurnEnd.buff{to:"selfDeckFollowerAll"}` 也真的
  //     执行 —— 但它改写的是**牌库内容**，而浅模拟里 `me.deck` 不存在（投影只有 `deckCount`）
  //     ⇒ 这笔收益在状态里零痕迹；Φ 又完全没有牌库维度（附二：Φ v3 加牌库维后决策点内
  //     方差 0.0%）。于是「纹章攒了几次」在叶值里恒等于 0。
  //   · 时点还错位：`rolloutTo` 遇 END_TURN「停而不应用」⇒ 非 END_TURN 候选的叶值停在
  //     本回合**中途**（纹章还没 tick），而 END_TURN 候选的叶值已经过回合末（tick 过了）。
  //     两类候选根本不在同一时点上比较。
  //
  // 本项把缺口折成一个标量：`expectTrig × (1 + deckW × deckCount)`。
  //   expectTrig 用两种时点分别判定，恰好覆盖上面两类候选：
  //     · countdown 在 rolled.state 上变小 ⇒ 模拟里已经兑现，记 1（**含最后一次** 1→0）；
  //     · countdown 没变 ⇒ 叶值停在中途，看 `counters.combo`（turn 作用域，此时还没被
  //       END_TURN 里的 resetTurnCounters 清零）是否已达门槛，达标记 1（收手就会兑现）。
  //   于是「继续打牌把连击推到 3」与「现在收手」第一次落在同一杆秤上。
  // `deckW` 默认 0 ⇒ 剂量单位就是「一次触发值多少分」，平坦、不乘任何局面量。
  // 原因见下面 RULE BODY 处的三条实测教训：`deckCount` 做乘子会**系统性反号**（推高收手）。
  const anathemaTurnEndTrigBias = Number(opts.anathemaTurnEndTrigBias ?? opts.weights?.anathemaTurnEndTrigBias ?? 0) || 0;
  const anathemaTurnEndTrigDeckW = Number(opts.anathemaTurnEndTrigDeckW ?? opts.weights?.anathemaTurnEndTrigDeckW ?? 0) || 0;
  // （3）第二个安娜提玛的进化点。
  //
  // 注意 `data/emblems.json` 里该纹章 `stacking: "ignore"` ⇒ 第二张的纹章**不会叠加**，
  // 所以这条的收益不来自「再养一次牌组」，而来自进化点本身的去向：安娜提玛进化后的
  // 身材是这条线中段唯一能换场面的实体，且它是纹章的载体（被解掉要重开）。用户口径
  // 是「第二个安娜提玛进化点的重要性」⇒ 已经有一层纹章在场上时，把进化点花在**第二张
  // 安娜提玛**上要抬价。
  const anathemaEvo2Bias = Number(opts.anathemaEvo2Bias ?? opts.weights?.anathemaEvo2Bias ?? 0) || 0;
  // 反向面：进化点只有一个来源（ruleset 的 evolution 预算），花在**别人**身上就是放弃了
  // 安娜提玛。与 deck129 的 `reserveSuperBias` 同一个理由（排除式规则才拦得住），区别是
  // 这里判的是普通进化点（`epRemaining`）而非超进化点。
  const anathemaEvoOtherPenalty = Number(opts.anathemaEvoOtherPenalty ?? opts.weights?.anathemaEvoOtherPenalty ?? 0) || 0;
  // （3'）**这条链的唯一入口**：纹章不在场时，把安娜提玛「打上场」并「进化」。
  //
  // 用户口径：「纹章不存在时安娜提玛进化，不一定要第一张」。所以门控只判
  // `anaEmb.count === 0`（纹章在不在场），**不判第几张、不判场上已有几体**：
  //   · 第一张被解、或吟唱 3 走完纹章过期后重开，走的仍是同一条规则；
  //   · 而 data/emblems.json 里该纹章是 `stacking:"ignore"` ⇒ 已有纹章时再进化
  //     第二张**不叠加**，那种情况下加价是错的 —— 老 `anathemaEvo2Bias` 的门控
  //     （`anaEmb.count >= 1`）方向正好反了，实测从未生效，不要再拿它做实验。
  //
  // 为什么必须拆成两个旋钮：纹章来自**进化时**（`grants.timing = "进化时"`），
  // 4 费 3/3 的本体不先进场就没有进化目标；而「打出」与「进化」是两个独立候选，
  // 只给其中一个加价链条仍然接不通。老的四条规则把这一段整个跳过了：过牌项管找牌、
  // 连击项管凑 3 连、回合末项管兑现、进化项管第二张 —— 缺的恰好是「第一步怎么落地」。
  // 实测（tools/train/tmp_d11_chain.mjs，24 局）：手牌持有安娜提玛 70.8%，真打出去只有
  // 35.3%，纹章在场 25%，回合末兑现 0.13 次/局（上限 3），兑满 3 次的局 0/24。
  const anathemaPlayAnaBias = Number(opts.anathemaPlayAnaBias ?? opts.weights?.anathemaPlayAnaBias ?? 0) || 0;
  const anathemaEvoMissingBias = Number(opts.anathemaEvoMissingBias ?? opts.weights?.anathemaEvoMissingBias ?? 0) || 0;
  // 【连击门】`anathemaEvoMissingBias` 是无条件常数加价 ⇒ 「combo 1 就进化安娜」与
  // 「combo 3 才进化」同分。但纹章【吟唱_3】的兑现条件是**回合末** `combo >= 3`，
  // 所以 combo 不足时进化 = 用掉本回合唯一的进化配额（`legality.js` 的
  // `quotaLeft = !me.evolvedThisTurn`）去换一个当回合兑现不了的纹章，吟唱还白烧一次。
  // 用户 20260101 审计第 1 条「T6 进化安娜但触发不够 3 次」正是这条缺失造成的。
  // 默认 0 = 不启用 ⇒ 历史行为逐位不变。
  const anathemaEvoComboGate = Number(opts.anathemaEvoComboGate ?? opts.weights?.anathemaEvoComboGate ?? 0) || 0;
  // 【落地回合下限】`anathemaPlayAnaBias` 是**无条件**加价 ⇒ 第 3 回合裸出一张 3/3 和
  // 「第 5 回合落地 + 当回合进化拿纹章」同价。用户 20260101 报的 T4 就是这个：手上明明有
  // 「虫风花的飞翔」(2 费，群体 3 伤) + 「爱意天使·艾克夏丝」(2 费) 能解对手的 纪律间谍(1/4)，
  // 却把 4 费全砸在安娜身上，只换来一个没有纹章的 3/3。
  // 默认 0 = 不设下限 ⇒ 历史行为逐位不变。
  const anathemaPlayAnaMinTurn = Number(opts.anathemaPlayAnaMinTurn ?? opts.weights?.anathemaPlayAnaMinTurn ?? 0) || 0;
  // 后手专用的落地回合下限。进化开放回合本来就按座位不同（`ruleset.evolve.fromTurn`）：
  // 先手 T4 才开、后手 T3 就开，而用户对卡组 142 的口径是「后手靠额外 PP 在 4+1 的回合
  // 进化、先手要 T5」。所以后手的加价下限该**早一回合**。
  // 0（默认）= 退回 `anathemaPlayAnaMinTurn` 单一值 ⇒ 历史读数逐位不变。
  const anathemaPlayAnaMinTurnSecond = Number(
    opts.anathemaPlayAnaMinTurnSecond ?? opts.weights?.anathemaPlayAnaMinTurnSecond ?? 0,
  ) || 0;
  // ─── 「选择自己的 1 张手牌，使其返回牌组」的目标选择（莫埃尔 `10811130`）───
  //
  // 用户口径：「莫埃尔优先塞疾驰，吸血回去」「天枪有吸血，不该卖，应该莫埃尔把天枪
  // 塞回牌库。找安娜」。此前这个动作**根本无法表达**：`core/legality.js` 不枚举手牌
  // 目标，`adapter/mock-game.js` 的 resolveReturnHandOps 一律用 `ctx.rng` 随机抽一张。
  // 补上枚举（`returnHandChoicesOf`）之后出现新问题——浅模拟看不到牌库内容，塞回与
  // 抽牌都不结算，手牌张数净不变，于是「塞哪张」在叶值上**完全同分**（实测 T1 那 6 个
  // 变体全是 −113.26）。所以这条偏好只能在动作层定价，与 `anathema*` 同族。
  //
  // `moelReturnPreferBias`：被塞的那张牌带下面任一关键词 ⇒ 加分（优先把它塞回去）。
  // 关键词集默认就是用户点名的两个：疾驰（不需要解场的回合里是死牌）、虹吸（后期资源）。
  const moelReturnPreferBias = Number(opts.moelReturnPreferBias ?? opts.weights?.moelReturnPreferBias ?? 0) || 0;
  // 无条件加价的实测是**净负**（48 seed 配对：+5 → −1.31pp CI[−2.94,0.32]；
  // +12 → −1.60pp CI[−3.09,−0.11]，显著为负），26-29 局下降。
  // 原因就是缺门控：中期手上握着疾驰/虹吸牌时也照样优先换牌，把「发展场面」让给了
  // 「过牌」。用户给的口径本来就带条件——「**如果不需要解场**，留资源」。
  // 所以门控 = 对面没有需要处理的场面（随从数 ≤ maxOppBoard），可选再加回合上限。
  // 0 / 负数 = 不设该门。
  const moelReturnPreferMaxTurn = Number(opts.moelReturnPreferMaxTurn ?? opts.weights?.moelReturnPreferMaxTurn ?? 0) || 0;
  const moelReturnPreferMaxOppBoardRaw = Number(opts.moelReturnPreferMaxOppBoard ?? opts.weights?.moelReturnPreferMaxOppBoard);
  const moelReturnPreferMaxOppBoard = Number.isFinite(moelReturnPreferMaxOppBoardRaw)
    ? moelReturnPreferMaxOppBoardRaw
    : -1;
  const moelReturnPreferKeywords = new Set(
    [].concat(
      opts.moelReturnPreferKeywords ?? opts.weights?.moelReturnPreferKeywords ?? ['疾驰', '虹吸'],
    ).map((k) => String(k)),
  );
  // ─── 塞牌的**优先序**（组内相对降分，不抬「打不打莫埃尔」的分）───
  //
  // 用户口径（第二轮）：「分情况，优先塞未来3 4回合都用不了的牌。如前期上手高费牌，
  // 优雅的虫风花。然后是没被buff过的疾驰，吸血。」
  //
  // 与上面 `moelReturnPreferBias` 是两个**不同机制，不能混用**：
  //   · `moelReturnPreferBias` 是绝对加分 ⇒ 把「打莫埃尔」这一步的整体分抬上去，
  //     中期会和「发展场面」抢预算（实测无条件 +5 = −1.31pp，+12 = −1.60pp）。
  //   · 本机制是**组内相对降分**：同一张莫埃尔的各个手牌目标按 tier 排序，tier 最高的
  //     那个变体分数不变，其余按 `(maxTier - tier) * penalty` 扣。于是莫埃尔的**最高分
  //     永远不变**，「打不打莫埃尔」完全不受影响，只重排「塞哪张」。
  //     这是当前唯一安全的改法——测量过：组内各目标叶值严格同分，任何非零惩罚都能
  //     决定排序，所以惩罚大小只影响「多强制」，不影响「打不打」。
  const moelReturnTierPenalty = Number(opts.moelReturnTierPenalty ?? opts.weights?.moelReturnTierPenalty ?? 0) || 0;
  // 高费判据：`cost > maxResource + moelReturnHighCostGap`。
  // 旧口径是 gap = 3（「未来 3 回合的 PP 上限都打不出」），实测**在 T≥4 之后恒不触发**
  // （牌库最高 7 费，T4 门槛已是 ≥8），而且抓不到用户点名的 3 费「优雅的虫风花」
  // （T1 门槛 5 / T2 门槛 6）——字面阈值与用户举例自相矛盾。所以 deck 130 用 gap = -1
  // 关掉它，改由下面的 `moelReturnTierCards` 按真实出场时机表达。`>= 0` 才启用。
  const moelReturnHighCostGap = Number(opts.moelReturnHighCostGap ?? opts.weights?.moelReturnHighCostGap ?? 3);
  // 显式塞牌优先级表：有序 cardId，第 0 位最优先。用户口径「进化回合前优先塞德斯
  // （セタス＆メイシア 10814110），然后其它疾驰，吸血」＋「优雅的虫风花（10513310）
  // 本质 8t 以后出，进化回合前抽到也可以塞回去」。
  const moelReturnTierCards = Array.isArray(opts.moelReturnTierCards)
    ? opts.moelReturnTierCards
    : (Array.isArray(opts.weights?.moelReturnTierCards) ? opts.weights.moelReturnTierCards : []);
  // **负保护名单**：这些 cardId 永远不许被塞回牌库（压过上面所有层，且不受窗口限制）。
  // 冰界鹿王 `10714120` 是 6 费核心（超进化给第二个纹章：3 回合弹药 + 3 回合 AOE），
  // 它既非疾驰也非虹吸 ⇒ 在旧三层机制里恒为 tier 0 ⇒ 与同样 tier 0 的牌同分，
  // argmax 取最低下标时会被随机选中。48 seed 实测 T7–T11 塞错 4~5 局。
  const moelReturnNeverCards = Array.isArray(opts.moelReturnNeverCards)
    ? opts.moelReturnNeverCards
    : (Array.isArray(opts.weights?.moelReturnNeverCards) ? opts.weights.moelReturnNeverCards : []);
  // 窗口：只在进化回合之前干预（先手 T1–T4 / 后手 T1–T3），门槛读 ruleset 的 fromTurn。
  // 比旧的 `moelReturnPreferMaxTurn: 2` 宽，覆盖 T3–T4 那批实测塞错的决策点。
  const moelReturnTierUntilEvolve = opts.moelReturnTierUntilEvolve
    ?? opts.weights?.moelReturnTierUntilEvolve
    ?? true;
  // **无条件层**：`turn < moelReturnForceMaxTurn` 时，这些 cardId 一律最优先塞回去，
  // 不分先后手、不看其它牌。用户口径「优雅的虫风花（10513310）如果是 5t 之前无条件塞回去」
  // ——它本质 8t 之后才出，前期在手牌里纯粹是死卡。压过优先序表与关键字层。
  const moelReturnForceCards = Array.isArray(opts.moelReturnForceCards)
    ? opts.moelReturnForceCards
    : (Array.isArray(opts.weights?.moelReturnForceCards) ? opts.weights.moelReturnForceCards : []);
  // 无条件层里**要求未被减费**的那一档，层内排在最前（用户口径「如果有没 buff 的塞德斯，
  // 优先级最高」——セタス＆メイシア被减费过就不再享受这一层）。
  const moelReturnForceUnbuffedCards = Array.isArray(opts.moelReturnForceUnbuffedCards)
    ? opts.moelReturnForceUnbuffedCards
    : (Array.isArray(opts.weights?.moelReturnForceUnbuffedCards) ? opts.weights.moelReturnForceUnbuffedCards : []);
  const moelReturnForceMaxTurn = Number(opts.moelReturnForceMaxTurn ?? opts.weights?.moelReturnForceMaxTurn ?? 0) || 0;
  // tier 1 = 没被 buff 过的疾驰/虹吸。「被 buff 过」目前只认**减费**（`cost < originalCost`）：
  // 手牌对象上没有基础攻防可比（攻防强化只发生在场上），减费是手里唯一会发生的强化形态。
  const moelReturnSkipBuffed = opts.moelReturnSkipBuffed ?? opts.weights?.moelReturnSkipBuffed ?? true;
  // （3b）**超进化配额优先给冰界鹿王**（用户口径：「鹿王超进化可以保证接下来 3 回合运转，
  // 解场能力比塞德斯强」「先保证纹章 buff，再优化打法」）。
  //
  // 冰界鹿王 `10714120` 的超进化给的是**第二个纹章**（`onSuperEvolve.emblemGain`，
  // countdown 3），它同时解决两件事：
  //   · 每回合末【连击_3】→ 手牌 +1 张 0 费『森林的奥秘』= 弹药自持，combo 3 不再靠抽牌；
  //   · `onTurnEnd.damage` 把自身攻击力分配到敌方全体随从 = 3 回合持续 AOE 解场。
  // 也就是说 1 点超进化点买到「3 回合弹药 + 3 回合解场」，这是安娜提玛纹章能每回合兑现的**前提**；
  // 而赛德斯没有 emblemGain，超进化只换来身材（4/6 → 6/8）。
  // 实测基线 32 局超进化去向：赛德斯 11、安娜提玛 9、鹿王 **1** ⇒ 配额被场面牌占满。
  // 与 `anathemaFuelNoEmb` 的分工：2e 管「要不要把鹿王打出来」，3b 管「打出来之后进化点给谁」。
  const anathemaDearSuperEvoBias = Number(opts.anathemaDearSuperEvoBias ?? opts.weights?.anathemaDearSuperEvoBias ?? 0) || 0;
  const anathemaDearSuperEvoCard = Number(opts.anathemaDearSuperEvoCard ?? 10714120) || 10714120;
  // （3c）**3b 的门控版**（用户口径：「不用倾斜给鹿王超进化，在没有鹿王纹章时优先超进化就行。
  // 有纹章后鹿王就是普通的解场卡，入场曲的 2 token 也保证 3 连击」）。
  //
  // 3b 无条件加价实测**单调为负**（+15 → −1.44pp，+50 → −2.74pp），原因与门控缺失一致：
  // 鹿王超进化的全部价值都在「**开出鹿王纹章**」那一刻（`onSuperEvolve.emblemGain`，
  // countdown 3，【吟唱_3】+【连击_3】→ 手牌 +1 张『森林的奥秘』）。纹章一旦在场，
  // 再用超进化点去强化鹿王只是换身材，而同一个点给赛德斯/安娜提玛能换来更多，
  // 3b 却在纹章之后仍然继续加价 ⇒ 把配额从真正需要它的地方抢走。
  //
  // 所以 3c 把加价限制在「**鹿王纹章不在场**」这一个前提下：
  //   · 无鹿王纹章 ⇒ 加 `anathemaDearSuperEvoBias`（flywheel 启动的最便宜一次）
  //   · 已有鹿王纹章 ⇒ 不加价，配额自然回落到赛德斯/安娜提玛的解场需求
  // 纹章识别走 `anathemaEmblemState`（`grantCardId` 为 10714120，
  // 与安娜提玛纹章的识别方式一致，见 data/emblems.json「冰界鹿王」条目）。
  // 默认 0 ⇒ 历史口径逐位不变。
  const anathemaDearSuperEvoNoEmb = Number(opts.anathemaDearSuperEvoNoEmb
    ?? opts.weights?.anathemaDearSuperEvoNoEmb ?? 0) || 0;
  // （3d）**「弹药充足且无需解场 ⇒ 不超进化」门控**（用户口径）。
  //
  // 用户口径：「如果手牌弹药充足，并且不需要解场，可以不下鹿王超进化。」
  //
  // 这条把前面几版的失败原因说清楚了：无条件加价（15/50/90）与单门/双门
  // 都只看**纹章状态**，从不看这一回合到底需不需要它。
  // 真正决定超进化鹿王有没有价值的只有两件事：
  //   · **弹药**：鹿王入场曲已白给 2 张 0 费「森林的奥秘」= 2 combo，
  //     手上若还有 2 张以内(≤2 费)的牌可打，combo≥3 的入场条件必然满足
  //     ⇒ 超进化换来的第二个纹章只是冗余的 flywheel，不值一个进化点；
  //   · **解场**：超进化把 5/5 变 7/7 并带突进解场，
  //     对面空场或没有 3 攻以上随从时，这部分价值为 0。
  //
  // 值 = 弹药阈值（手上 ≤2 费牌张数 ≥ 该值即视为「弹药充足」）。
  // 门控语义：`!(弹药充足 && 不需要解场)`。默认 0 ⇒ 关闭，历史口径逐位不变。
  const anathemaDearSuperEvoNeed = Number(opts.anathemaDearSuperEvoNeed
    ?? opts.weights?.anathemaDearSuperEvoNeed ?? 0) || 0;
  // （2g）**鹿王定向加价**：与 2e 的燃料权重表**解耦**，剂量可独立调。
  //
  // 为什么要解耦：燃料表是一张多点共用的表（魅禄2/鹿王2/萨莎妮德2/绿风1/妖精1），
  // 调它是多变量改动，而且 `10714120:2` 这一项实测 2→4 只有 +0.06pp。
  // 但用量测才发现真正的原因是**门控**不是**剂量**：
  //   121 个「鹿王在手且 PP≥6」的决策点里，中位分差 13.8 分、选中率 18.2%，
  //   而 fuel 15（=30 分）已经含在内了；把剂量拉到 100（=200 分）选中率才升到 65.8%。
  // 所以给鹿王一个**只作用于它自己**的加价旋钮，才能干净地扫剂量。
  // 门控沿用「combo 未达标」（达标后打鹿王就只是浪费 PP）。
  const anathemaDearPlayBias = Number(opts.anathemaDearPlayBias ?? opts.weights?.anathemaDearPlayBias ?? 0) || 0;
  // 【入场回合门】`anathemaPlayAnaBias` 是无条件常数加价，于是「T5 打出」和「T7 打出」
  // 同分。实测 deck130 的 17 个空转窗口里，安娜提玛有一半是在 T6/T7 才落地（甚至 T9），
  // 而纹章【吟唱_3】意味着晚一回合就等于少一次兑现机会。
  // 这里把入场加价限制在 `turn <= N`（默认 0 = 不限），让引擎把入场往前压。
  const anathemaAnaByTurn = Number(opts.anathemaAnaByTurn ?? opts.weights?.anathemaAnaByTurn ?? 0) || 0;
  // （2f）**昂贵 combo 牌的机会成本**（用户口径：纹章已在场时，出塞德斯/安娜提玛不如出鹿王或便宜燃料）。
  //
  // 为什么必须做成条件式：把「combo 效率差的大牌」直接加负燃料权重（无条件）实测崩盘。
  //   单变量 bench（deck130，32 seeds × 120 局，镜像 heur，基线 fuelX15 = 78.166 ±0.751）：
  //     赛德斯 −2 → **71.245 ±0.643（−6.92pp，t≈−6.8，极显著负）**
  //     安娜提玛 −2 → 77.250 ±0.757（−0.92pp，不显著）
  //     鹿王 2→4  → 78.222 ±0.729（+0.06pp，等于零 ⇒ 燃料权重已饱和）
  // 原因：赛德斯 7 費 4/6【疾驰】【守护】本身承担解场与斩杀，与连击无关；一刀切降权会
  // 让引擎普遍不打它，场面直接崩。所以只在「有替代品」时才罚。
  //
  // combo 效率（费/每点连击，来自卡表实测 + tools/audit_combo.mjs 核准）：
  //   token 妖精 1/1 = 1.00、根差 2/2 = 1.00、ミロク 3/3 = 1.00、发芽 1/1 = 1.00、
  //   鹿王 6/3 = 2.00、安娜提玛 4/2 = 2.00、枝叶 2/1 = 2.00、赛德斯 7/1 = 7.00。
  // 注意鹿王是**6 费**（随 2 张 0 费森林的奥秘共 3 连击），不是便宜牌；此前误记为 2 费，
  // 才得出「鹿王最廉价 0.67」的错误结论。
  // 拐点取 3.0：只有赛德斯这类「贵且低产」的牌被罚，鹿王/安娜提玛（2.00）一并豁免。
  const anathemaCostEffBias = Number(opts.anathemaCostEffBias ?? opts.weights?.anathemaCostEffBias ?? 0) || 0;
  // **combo 效率加价**（`--gain-eff`）：与 `anathemaCostEffBias`（罚贵牌）方向相反的正向杠杆。
  // 动机：combo3 的门槛是**牌数**，所以每点 combo 花得越少越划算。效率 = gain / max(1, cost)：
  //   森林的奥秘(0费 gain1) ∞ · 根差/ミロク/妖精/发芽 1.00 · 鹿王(6费 gain3) 0.50
  //   · 安娜提玛(4费 gain2) 0.50 · 枝叶(2费 gain1) 0.50 · 赛德斯(7费 gain1) 0.14
  // 与 `anathemaFuelBias` 的分工：燃料表（ANATHEMA_FUEL_DEFAULT）是**手工权重**且缺根延，
  // 只覆盖「生弹药」的牌；这里是**统一按效率**，覆盖全部 combo 牌，不需要维护表。
  // 门控与 2e/2f 一致（纹章在世 + 本回合 combo 不足），默认 0 ⇒ 历史行为逐字节不变。
  const anathemaGainEffBias = Number(opts.anathemaGainEffBias ?? opts.weights?.anathemaGainEffBias ?? 0) || 0;
  // 每张牌的「打出去能贡献几点连击」= 本回合能因此多打出几张牌。
  // **引擎事实（data/rulesets/svwb.json + mock-game.js 的 PLAY_CARD 分支）**：`combo` 是
  // `scope:'turn'`、`inc:{on:'PLAY_CARD'}`，由引擎自动累加，且**累加在入场曲之前** ——
  // 所以打出第 N 张时，效果侧读到的连击就是 N（本卡算进自己的连击）。
  // 本条尤其重要：所有用 `state.me.counters.combo` 和门槛相减来算「还差几点」的地方，
  // `state` 是**动作前**的计数（不含本卡），缺口按 `min - combo - 1` 才对；
  // 写成 `min - combo` 会系统性高估缺口 1 点，表现为过度垫脚。
  // 任何牌打出都记 1 点，与卡面文字无关。唯一能多记的是卡自带 `counter:[{name:'combo'}]`
  // op 的牌（结算后再 +amount）。
  // 全库 982 张里只有 3 张：`10011120` ストレイビーストマン / `10712120` 弓兵の采配者 / `10714110` アナテマ。
  // 所以这张表记的是「这张牌 + 它顺带生成的 0~N 张可打出的 token」，
  // 表里没有的牌一律视为 1（本体那 1 点），但只在需要**比较同回合多张牌**时才用到，
  // 缺项不会让它变成「非 combo 牌」。审计脚本：tools/audit_combo.mjs。
  // （表 `ANATHEMA_COMBO_GAIN` 已上移到模块作用域 —— `rolloutTo` 的内层连击兑现项
  //   也要用它，而函数内的局部常量出不了这个作用域。见文件顶部的定义与注释。）
  const ANATHEMA_COST_EFF_KNEE = 3.0;
  // （2e）**需求侧的解法：纹章在世、还差连击时，优先打「生弹药」的牌**。
  //
  // 24 局逐回合拆解（tools/train/tmp_ana_timing.mjs，对手 0/2/11/62 各 6 局）给出的真瓶颈
  // 不是「愿不愿意打便宜的」，而是**手里没牌可打了**：
  //   · 80% 的收手回合 PP 被花光（剩 PP = 0），combo 均值只有 2.03；
  //   · 剩 PP >= 3 的收手回合里，手里平均只剩 0.62 张牌；
  //   · T6 达成率 72.7%，T7 塌到 29.4%，同时手里 <=1 费牌从 0.73 掉到 **0.59** 张。
  // 前四条旋钮（2c 便宜牌 / 2d 留弹 / 2b 收手罚 / 过牌定价）全都在**花弹药或省弹药**，
  // 没有一条去**造弹药**。这条补的就是供给侧：把「打出后手上会多出牌」的牌提前。
  //
  // 卡表（data/cards/sv-cards.json 实读，非推测）：
  //   · 10514120 虫風花・ミロク 3 费 —— 模式(1) 加 2 张妖精 90011110（1 费 1/1 突进），
  //     `onEvolve.replayOnPlay` 使其进化后再来一次 ⇒ 权重 2；
  //   · 10714120 氷界の鹿王 6 费 —— 入场曲加 2 张森林的奥秘 90011310（**0 费**），
  //     deck 11 唯一的 0 费弹 ⇒ 权重 2；
  //   · 10503210 大遊戯世界 1 费护符 —— 谢幕曲抽 2（延迟但净 +2 张）⇒ 权重 2；
  //   · 10913310 緋岸橙酔 4 费法术 —— 破坏随从 + 抽 1；且 `handActive.onTurnEnd` 在
  //     combo>=3 时自降 1 费，越早握在手上越便宜 ⇒ 权重 1；
  //   · 10911110 発芽の組員 1 费 1/1 突进 —— **它的 `onPlay.draw` 带 `gate combo>=3`，
  //     在本条门控（combo<3）里抽不到牌**。保留权重 1 的理由只是「最低费用档的连击填充 +
  //     突进能换掉对手小随从」，与抽牌无关（初版注释写成「抽 1」，属误读，此处更正）。
  //
  // 三条边界：
  //   · 门控取 `anaEmb.count >= 1`（**纹章真的在世**）。没有纹章就没有回合末 buff，
  //     造弹药毫无意义，这条不能像 2c/2d 那样放宽到 `hasAna`；
  //   · 只在 `combo < anathemaComboMin`（还没兑现）时加分 —— 兑现之后该问的是「留不留」，
  //     那是 2d 的活；
  //   · 外层 `Math.abs(sc) < ROLLOUT.lethal` 已豁免斩杀候选，加分插不了斩杀的队。
  //
  // 剂量单位是「一张弹药值多少分」，乘卡表权重。默认 0 ⇒ 不进热路径。
  const anathemaFuelBias = Number(opts.anathemaFuelBias ?? opts.weights?.anathemaFuelBias ?? 0) || 0;
  // （2e-0）**纹章前置**：默认 0 = 燃料加分只在安娜提玛纹章已在场时生效（历史行为）。
  // 置 1 则无纹章时也给造弹药牌加分。
  //
  // 为什么需要它：冰界鹿王 `10714120` 是**唯一能自供弹药**的牌 ——
  //   onPlay 给 2 张 0 费『森林的奥秘』，onSuperEvolve 给冰界鹿王纹章
  //   （countdown 3，每回合末【连击_3】再加 1 张 0 费奥秘，且 onTurnEnd 把自身
  //   攻击力分配到敌方全体随从 = 3 回合持续解场）。
  // 它的正确打出时机是**纹章还没建立时**的 T6，正是要用它把 combo 3 的弹药
  // 自持起来、再去喂安娜提玛纹章的每回合爆发。但历史门控要求 `anaEmb.count >= 1`，
  // 因果倒置：鹿王 32 局里进手 21 次、只打出 5 次、被进化 0 次，
  // 而把它的燃料权重 2→4 实测 +0.06pp（等于零）—— 因为那 4 分压根加不上。
  const anathemaFuelNoEmb = Number(opts.anathemaFuelNoEmb ?? opts.weights?.anathemaFuelNoEmb ?? 0) === 1;
  // 卡号 → 弹药张数的权重表。默认用上面实读的 5 张；`anathemaFuelCards` 可整体覆盖
  // （格式 `id:weight,id:weight` 或纯 `id` 列表，纯列表时权重取 1），便于做 A/B。
  // `90011310`『森林的奥秘』是**冰界鹿王入场曲白给**的 0 费牌（效果只是回复主战者 1 点），
  // 0 费换 1 点 combo，是全场最廉价的弹药。它原先不在表里，导致「纹章在世、combo 差 1~2、
  // 手里正好躺着两张 0 费奥秘」时引擎按叶值收手、白白空转掉一格纹章 —— 40 局探针实测
  // 12 次该类失误，其中 10 次靠这 2 张就能兑现。补齐后交叉 +1.64pp(t=3.93,p=0.0004)、
  // 镜像 +1.13pp(t=3.55,p=0.0012)，40 局探针兑现率 52.3%→64.8%。
  // 权重取 2 与鹿王同档；剂量 1/2/4 实测 77.60/77.67/77.64，差异在噪声内。
  //
  // 【补漏 2 张】用户口径：「过牌连击收益和纹章不冲突」+「有纹章必须 3 连击」。
  // 手工表原先只收了「生 token」的牌，漏掉两张**同样是弹药**的牌：
  //   · `10811130` グルーミーガール・モエル：1 费、`onPlay.draw 1` **无条件**。
  //     打出即记 1 点 combo，且打出 1 张抽回 1 张 ⇒ **净手牌不变**的纯 combo 填充器。
  //     这正是「过牌」与「凑连击」同源的那张牌（两者不是竞争关系，是同一笔 PP）。
  //     它是 deck 130 里**唯一**能这么做的牌 —— 另外 5 张带抽牌的卡里，
  //     発芽の組員/枝葉の舎弟頭/緋岸橙酔 都 gate 在 combo>=3（过牌是 combo3 的奖励，不是手段），
  //     優雅なる虫風花 按 `countSpec: combo` 缩放（combo=0 时抽 0），
  //     大遊戯世界是 countdown 护符、要靠 lastWords 才抽 2（延迟，不能当回合用）。
  //   · `10912110` 根差の刺客：2 费本体 + 手牌妖精 1 张 = 2 点，效率 2/2 与ミロク并列第一。
  const ANATHEMA_FUEL_DEFAULT = {
    10514120: 2,   // 虫風花・ミロク：本体 + 妖精 x2 = 3 点
    10714120: 2,   // 氷界の鹿王：本体 + 0 费森の神秘 x2 = 3 点（注意是 6 费牌）
    10503210: 2,   // 大遊戯世界：1 费护符，长期抽 2
    10913310: 1,   // 緋岸橙酔
    10911110: 1,   // 発芽の組員
    90011310: 2,   // 森の神秘：0 费，全场最廉价的一点
    10811130: 2,   // グルーミーガール・モエル：1 费过牌 + 1 点，净手牌不变
    10912110: 2,   // 根差の刺客：2 费 2 点
  };
  const anathemaFuelMap = (() => {
    const raw = opts.anathemaFuelCards ?? opts.weights?.anathemaFuelCards;
    const items = Array.isArray(raw)
      ? raw.map((x) => String(x).trim()).filter(Boolean)
      : (typeof raw === 'string' && raw.trim() ? raw.split(',').map((s) => s.trim()).filter(Boolean) : []);
    if (items.length === 0) return new Map(Object.entries(ANATHEMA_FUEL_DEFAULT).map(([k, v]) => [Number(k), v]));
    const out = new Map();
    for (const it of items) {
      const [idRaw, wRaw] = it.split(':');
      const id = Number(String(idRaw).trim());
      if (!Number.isFinite(id)) continue;
      const w = wRaw === undefined ? 1 : Number(String(wRaw).trim());
      out.set(id, Number.isFinite(w) ? w : 1);
    }
    return out;
  })();
  // 【弹药模式门】2e 的卡表只按卡号加权，但**同一张卡的几个【模式】产出的弹药完全不同**：
  // 虫風花・ミロク(10514120) 的模式 0 给 2 张妖精、模式 1 只是回 2PP、模式 2 是分配 3 伤。
  // 实测 deck130 打出ミロク 36 次里模式 0 只占 5.6%（模式 1 50%、模式 2 44%），也就是
  // 「2e 认为补了 2 张弹药」拿到满分的那一击，实际有 94% 一张妖精都没给。
  // 打开这个开关后，卡表里出现的卡**只在指定模式**才计入 2e。
  const anathemaFuelModeStrict = Number(opts.anathemaFuelModeStrict ?? opts.weights?.anathemaFuelModeStrict ?? 0) === 1;
  const ANATHEMA_FUEL_MODE = new Map([[10514120, 0]]);
  // 【弹药可行性门】声明见 (1f) 块。放在这里是因为 `anathemaOn` 快速路径要读它。
  const anathemaAmmoGate = Number(opts.anathemaAmmoGate ?? opts.weights?.anathemaAmmoGate ?? 0) === 1;
  const ANATHEMA_AMMO_MAXCOST = (() => {
    const raw = Number(opts.anathemaAmmoMaxCost ?? opts.weights?.anathemaAmmoMaxCost ?? 1);
    return Number.isFinite(raw) && raw >= 0 ? raw : 1;
  })();
  // 以上任一为 0 且无开关 ⇒ 整段不进热路径。
  const anathemaOn = anathemaCards !== null
    && (anathemaDrawBias !== 0 || anathemaDrawTrigGain !== 0
      || anathemaCombo3Bias !== 0 || anathemaCombo3CrossBias !== 0 || anathemaCombo3EndBias !== 0
      || anathemaCheapBias !== 0 || anathemaFillHoldBias !== 0
      || anathemaCostEffBias !== 0 || anathemaFeasibleBias !== 0
      || anathemaFindBias !== 0 || anathemaBodyBias !== 0 || anathemaTurnEndTrigBias !== 0
      || anathemaEvo2Bias !== 0 || anathemaEvoOtherPenalty !== 0
      || anathemaPlayAnaBias !== 0 || anathemaEvoMissingBias !== 0
      || anathemaDearSuperEvoBias !== 0 || anathemaDearPlayBias !== 0
      || anathemaFuelBias !== 0 || anathemaAmmoGate || anathemaGainEffBias !== 0);
  // 【Request-C】门控感知的两步排序开关。默认 0 ⇒ 逐位不变（不枚举第二层）。
  const twoPlyUnlock = opts.twoPlyUnlock === true
    || Number(opts.twoPlyUnlock ?? opts.weights?.twoPlyUnlock ?? 0) === 1;
  // 原局面的动作签名集合（循环外算一次）。两步前瞻要用它判断「这一步开了什么新门」。
  // 签名**不含 handIndex**：打出牌后手牌下标会整体前移，含下标会把同名牌判成「新动作」。
  const baseSigs = twoPlyUnlock ? new Set(actions.map(actionSigOf)) : null;
  // ─── P3「差距门控的混合」（默认关 ⇒ 逐位不变）───
  //
  // 动机：λ 的作用是**单峰**的（deck130 上 λ0.1 +1.41、λ3 +5.76、λ30 +1.43pp），
  // 而单峰意味着「V 有帮助也有伤害」——它同时在做两件相反的事。一个自然假设是：
  // 当局面上最好的两个候选**分差很大**时，V 的噪声只会把本来正确的选择打翻；
  // 只有当分差很小、Φ 自己分不清时，V 携带的跨回合信息才值得咨询。
  //
  // 实现方式刻意做到「不重跑 rollout」：叶值分成两段 ——
  //   纯 Φ 段（`valueFnPure`）与混合段（`opts.valueFn`）。主循环只算**纯 Φ**，
  //   把叶状态留下；循环后若 top1−top2 差距 < `mixGate`，只对前 `mixTopK` 个候选
  //   补上 `valueFn − valueFnPure` 的差额（即 λ·V 那一项）再重新取 argmax。
  // 这样 V 的调用次数从「每个候选一次」降到「门控触发时 top-K 各一次」，
  // 且 rollout 的 12 步模拟成本完全不变（这是成本的大头，翻倍会直接毁掉可用性）。
  //
  // 口径由调用方给：本函数不解释 λ 和 V，只负责「什么时候该用差额」。
  const mixGate = Number(opts.mixGate ?? 0) || 0;
  const valueFnPure = typeof opts.valueFnPure === 'function' ? opts.valueFnPure : null;
  const mixGating = mixGate > 0 && valueFnPure !== null
    && typeof opts.valueFn === 'function' && opts.valueFn !== valueFnPure;
  const mixTopK = Math.max(1, Number(opts.mixTopK ?? 3) || 3);
  // 门控触发时才需要叶状态；不触发时不留引用（避免长局里把 12 步中间态钉在内存里）。
  const gateLeaves = mixGating ? new Array(actions.length) : null;
  // 叶上已分胜负、因而**已经**用混合估值算过的候选。这些不能再补差额（会算两遍）。
  const gateSkip = mixGating ? new Uint8Array(actions.length) : null;

  // 本回合攻击分配（`allocator.js`）：按显式战术公式算出最优分配，取它的首步。
  //
  // 为什么必须放在**动作层**而不是叶值层：分配打分里那一项 `killGain` 是非线性的
  // ——只有真把对方随从打死才拿得到，打成残血而活着，它的攻击力一分没少，收益就是 0。
  // 而叶值里的 `positionValue` 与 `Φ+λV` 都是逐项线性求和，任何系数组合都表达不了
  // 这个「要么全拿要么不拿」。实测（`tools/train/tmp_trade_probe.mjs`，deck 130 的 V 表）：
  // 把 `x.myBoardAtk` 从 4.315 一路扫到 0，C/D/F/G 在 ≤2 时就翻转成攻击，但
  // A（2 妖精杀不死 3/3）与 E（3 妖精能杀死 3/3）**每一个取值都同步翻转**，永远分不开。
  //
  // 语义：`firstAction` 非空 ⇒ 本回合存在净收益为正的分配，给它的首步加价；
  // 为空 ⇒ 最优解就是一个都不攻击，反过来给所有 ATTACK 扣价。必须双向，否则
  // allocator 说「别打」时压不过 rollout 对 END_TURN 的既有高估（见上文 L254 起的诊断）。
  // 出错时保持「没有意见」，逐位退回原行为。
  //
  // ⚠️ 作用域刻意收窄到「打哪个随从」：只对 `targetKind === 'UNIT'` 的候选做加减价，
  // 绝不碰打脸、出牌、收手三类的分数。这条边界是 A/B 实测改出来的：
  //   · 无限制地双向加罚（含「allocator 说别打 ⇒ 所有 ATTACK 扣分」）时，bias=25 是
  //     −5.69±5.23、bias=60 是 −20.65±4.29（t −4.82）。病因在于那笔「别打」的罚款会把
  //     候选整体推向 END_TURN —— 变差的不是目标选择，而是**不打**了；
  //   · 只留「纯攻击回合才生效」也不行：6 seed×30 局实测与基线逐位相同，说明真实对局
  //     里几乎总有牌可出，该条件形同关掉。
  // 收窄后它管的正是它看得懂的一段：既然已经决定要打随从，就打最划得来的那只。
  // 「该不该打」「该不该抢脸」仍然完全归 rollout。
  // 击杀奖励（`killBonus`）：只有真把对方随从打死才加分，加的量是那只随从的攻击力。
  //
  // 为什么必须是这个形状：`killBonus × 敌攻 × [打死为真]` 里的方括号是**非线性**的，
  // 而叶值 `positionValue` / `Φ+λV` 全是逐项线性求和。于是「打成残血但没死」在任何
  // 线性系数下都被算成收益（对方的攻击力一分没少），2 妖精 vs 3/3（打不死）与 3 妖精
  // vs 3/3（打得死）被赋了同样的单步分数 —— 离线探针扫遍 V 的系数都分不开这两者。
  // 加一项乘性指示函数，才第一次把这个差别写进打分层。
  //
  // 与两个失败前身的区别：
  //   · `earlyAtkTradeWeight` 按攻差线性折算（没有击杀指示），48-seed 四档全为负；
  //   · `attackPlanBias` 用一步战术解覆盖 rollout 的十二步选择，bias=60 时 −12.30±4.64。
  // 本项**只加分、不扣分**，不改变任何候选的可达性，也不覆盖 rollout 已有的判断。
  const killBonus = Number(opts.killBonus ?? 0) || 0;
  const myBoardRef = killBonus !== 0 ? (state?.me?.board ?? []) : [];
  const foeBoardRef = killBonus !== 0 ? (state?.opponent?.board ?? []) : [];

  // 「解不掉就别浪费」的叶面罚分 —— 用户 20260101 三条反馈的共同口径。
  //
  // 用户原话：
  //   · 「如果本回合的决策，当前出牌加本回合后续出牌解不掉某个怪，就解其他的，
  //      或者空过，或者出随从不送。」
  //   · 「t5 …就算是 77，也应该解掉 77。解场没做好。」
  //   · 「t7，有鹿王，需要解场，不要超进化塞德斯。」
  //   · 本轮纠偏方向：「t5 解法不应该是给大怪加权重，而是给解不掉大怪加罚分，
  //      解一半更要罚，因为浪费资源还留了对方场面。」
  //
  // 所以判据放在**叶面**，不放在动作层。动作层加权（`threatTargetBias`）实测 32 seeds
  // 配对 −1.53±0.35（CI [−2.22,−0.84]）—— 它让 bot 到处去碰大怪，而不是把大怪解掉。
  // 这里比的是「决策点在场的大怪，到我方回合结束还剩什么」：
  //   · 叶面已死 ⇒ 解掉了，不罚；
  //   · 叶面仍活、血量没变 ⇒ 完全没动（可能是有意留着去做别的事）⇒ 轻罚；
  //   · 叶面仍活、血量变少 ⇒ 解了一半：资源花了、威胁还在 ⇒ **重罚**（用户强调的重点）。
  // 用 `uid` 认同一个随从：`core/summon.js` 的 `nextUid()` 生成，受伤/进化都不换 uid
  // （`core/damage.js` L573 的注释），所以决策点与叶面能直接对上。
  // `resolveThreatMin` 是「值不值得当大怪」的威胁度门（`threatOfFoe` 口径，1/1 白板 = 2），
  // 三个值全为 0 时整块关闭 ⇒ 逐位退回原行为。
  const unresolvedThreatPenalty = Number(opts.unresolvedThreatPenalty ?? opts.weights?.unresolvedThreatPenalty ?? 0) || 0;
  const halfResolvedThreatPenalty = Number(opts.halfResolvedThreatPenalty ?? opts.weights?.halfResolvedThreatPenalty ?? 0) || 0;
  const resolveThreatMin = Number(opts.resolveThreatMin ?? opts.weights?.resolveThreatMin ?? 0) || 0;
  // `turnEndSwing`（默认 0=关）：叶面判威胁时要不要先做「回合末投影」。
  // 见 projectTurnEndState 的说明——叶面常停在回合中间，「自己的回合结束时」的时点效果
  // 还没结算，对手场面是满的，于是靠回合末 AOE 解场的候选被判成必死、吃 −1000。
  const turnEndSwing = Number(opts.turnEndSwing ?? opts.weights?.turnEndSwing ?? 0) || 0;
  const resolveThreatTargets = [];
  if (resolveThreatMin > 0
      && (unresolvedThreatPenalty !== 0 || halfResolvedThreatPenalty !== 0)) {
    const baseBoard = Array.isArray(state?.opponent?.board) ? state.opponent.board : [];
    for (let k = 0; k < baseBoard.length; k += 1) {
      const u = baseBoard[k];
      if (!u || !u.uid) continue;
      const hp = Number(u.health ?? 0) || 0;
      if (hp <= 0) continue;
      const th = threatOfFoe(state, k);
      if (th < resolveThreatMin) continue;
      resolveThreatTargets.push({
        uid: u.uid,
        hp,
        threat: th,
        killable: reachDamageUpperBound(state, k) >= hp,
      });
    }
  }

  // 解场分配（`allocator.js`）：枚举最优攻击序列，只有当这份序列**确实打死了对方的
  // 随从**（`kills > 0`）时，才采纳它的首步。
  //
  // 这个门不是保守，是精确的分界线：A（2妖 vs 3/3）与 C（2妖 vs 2/2+3/3）的最优序列
  // 都是「一个都不攻击」（打不死/换了亏），`kills` 就是 0，于是这里完全不发言，
  // rollout 的 END_TURN 维持原样；而 E（3妖 vs 3/3）与 F（3妖 vs 2/2+3/3）的序列
  // 真能打死 3/3，`kills` 是 1，于是采纳首步 —— 这两类局面只差「3 只够不够打死」这一个
  // 布尔，任何线性权重都分不开（etpa 剂量扫描已实测：C 在 -3 就先坏，而 E 要 -6 才生效，
  // 没有窗口），只有这种带指示函数的判断才分得开。
  //
  // 强度标定：bias=10 在 6 seed×30 局上 −2.12±2.56（CI 跨 0），bias=60 才显著负
  // （−12.59±4.68），所以取最小的 10 —— 只买决策正确性，不靠剂量推胜率。
  const attackPlanBias = Number(opts.attackPlanBias ?? 0) || 0;
  // 「打死的东西够不够值」的最小威胁阈值。`kills` 分不出「换掉 2/2」与「换掉 3/3」，
  // 但成本一样（妖精全灭 + 连击材料烧掉），用户判定前者亏、后者值 ⇒ 按被击杀随从的
  // 开局攻击力之和设门。默认 0 = 只看 kills，保持既有行为。
  const minKillAtk = Number(opts.allocMinKillAtk ?? 0) || 0;
  let planFirst = null;
  if (attackPlanBias !== 0) {
    try {
      const pl = bestAttackPlan(state, ruleset, {
        myLossWeight: opts.allocMyLossWeight,
        faceWeight: opts.allocFaceWeight,
        maxNodes: opts.allocMaxNodes,
      });
      if (Number(pl.kills ?? 0) > 0 && Number(pl.killAtk ?? 0) >= minKillAtk) {
        planFirst = pl.firstAction ?? null;
      }
    } catch {
      planFirst = null;
    }
  }

  for (let i = 0; i < actions.length; i += 1) {
    const action = actions[i];
    // 「收手不模拟」（默认关 ⇒ 逐位不变）。
    //
    // 动机：END_TURN 是**唯一**立刻翻转手方的候选，而 `applyActionLocally` 的每个分支
    // 都硬编码作用在 `s.me` 上（见 `rolloutTo` 里 `stopAtFoeTurn` 的注释）。于是
    // END_TURN 候选的 12 步 rollout 会在「对手回合」里替**我方**继续出牌：我方白得
    // 场面、白得土印、白得 spellboost 计数。`stopAtFoeTurn` 想修这件事，但它是在
    // **已经 apply 过**之后才停 ⇒ 返回的是翻转后的状态，`ensembleValue` 用 `cur.me`
    // 读到的是**对手**的场面/血量当自己的，口径更错（实测 81.67 → 70.00，−11.67pp）。
    //
    // 打开本开关后：END_TURN 候选不 apply、不 rollout，叶值就是「我方收手那一刻」——
    // 与「再打几张再收手」的候选**同量纲**（后者同样止步于 END_TURN）。对手反击统一
    // 交给下面那段 `opponentSwing` 计价，不再由模拟虚构。
    const isEnd = endType !== null && action?.type === endType;
    const skipRoll = endTurnNoApply && isEnd;
    let next;
    if (skipRoll) {
      next = state;
    } else {
      try {
        next = applyActionLocally(state, action, ruleset);
      } catch {
        next = state; // 浅模拟失败退化为零分候选，与 search.js 的既有处理一致
      }
    }
    nexts[i] = next;

    const rolled = skipRoll ? { state: next, steps: 0 } : rolloutTo(next, ruleset, opts);
    depths[i] = rolled.steps;

    let sc;
    if (mixGating) {
      gateLeaves[i] = rolled.state;
      // 叶上已经分出胜负（有人血量 ≤0）⇒ 直接走混合估值，让终局的 ±lethal 硬信号
      // 照原样生效。**这一步不能省**：纯 Φ 下的「直接赢」和「普通好局面」差别没那么大，
      // 若把它推给门控，斩杀候选可能连 top-K 都进不去，等于门控把将杀挡掉了。
      if (isDecidedLeaf(rolled.state)) {
        sc = ensembleValue(rolled.state, opts);
        gateSkip[i] = 1;
      } else {
        sc = valueFnPure(rolled.state);
      }
    } else {
      sc = ensembleValue(rolled.state, opts);
    }
    if (Math.abs(sc) < ROLLOUT.lethal) {
      const swingState = turnEndSwing !== 0 ? projectTurnEndState(rolled.state, ruleset) : rolled.state;
      const swing = opponentSwing(swingState);
      // DBG_SWING=1：专治「这个旋钮到底开火没有」。把原始叶面与投影后叶面的
      // (activePlayer, lethal, gain, 双方血量/场面) 并排打出来——只有 activePlayer
      // 仍是 me 的叶面才会被投影，若两者恒等就说明投影一次都没跑（或跑了但无事可做）。
      if (typeof process !== 'undefined' && process.env?.DBG_SWING === '1') {
        const raw = opponentSwing(rolled.state ?? {});
        const r = rolled.state ?? {};
        const s = swingState ?? {};
        console.error(
          `[swing] te=${turnEndSwing} sc=${Number(sc).toFixed(2)} ap=${r.activePlayer}->${s.activePlayer}` +
            ` raw(lethal=${raw.lethal},gain=${Number(raw.gain).toFixed(2)}) te(lethal=${swing.lethal},gain=${Number(swing.gain).toFixed(2)})` +
            ` meHp=${r.me?.health}->${s.me?.health} opN=${(r.opponent?.board ?? []).length}->${(s.opponent?.board ?? []).length}` +
            ` opEvo=[${(r.opponent?.board ?? []).map((u) => `${u.attack ?? u.atk}/${u.health}`).join(',')}]->[${(s.opponent?.board ?? []).map((u) => `${u.attack ?? u.atk}/${u.health}`).join(',')}]`,
        );
      }
      sc = swing.lethal ? sc - ROLLOUT.lethal : sc - swing.gain * threatWeight;
    }
    // DBG_LEAF=1：把每个候选的叶面打出来。专治「某个候选被打了 ±1000 的必输/必胜标」——
    // 这类极端值会跳过下面全部计价（`Math.abs(sc) < ROLLOUT.lethal` 为假），所以只能
    // 在叶面上看是谁死了、回合数走到几。默认关闭，不影响任何行为。
    if (typeof process !== 'undefined' && process.env?.DBG_LEAF === '1') {
      const rs = rolled.state ?? {};
      const myB = Array.isArray(rs.me?.board) ? rs.me.board : [];
      const opB = Array.isArray(rs.opponent?.board) ? rs.opponent.board : [];
      const sw = opponentSwing(rs);
      let teNote = '';
      try {
        const cpy = JSON.parse(JSON.stringify(rs));
        cpy.activePlayer = 'me';
        const after = applyActionLocally(cpy, { type: 'END_TURN' }, ruleset);
        const teOp = (after.opponent?.board ?? []).filter((u) => (u?.health ?? 0) > 0);
        teNote =
          ` TEop=[${teOp.map((u) => `${u.attack}/${u.health}`).join(',')}]` +
          ` TEmeHp=${after.me?.health} TElethal=${opponentSwing({ ...after, me: after.me, opponent: after.opponent }).lethal}` +
          ` TEmy=[${(after.me?.board ?? [])
            .filter((u) => (u?.health ?? 0) > 0)
            .map((u) => {
              const te = effectsOf(u)?.onTurnEnd;
              return `${u.cardId}:${u.attack}/${u.health}:${te ? Object.keys(te).join('+') : 'NOTURNE'}`;
            })
            .join(',')}]`;
      } catch (e) {
        teNote = ` TEerr=${e?.message ?? e}`;
      }
      const fmt = (b) =>
        b
          .filter((u) => (u?.health ?? 0) > 0)
          .map((u) => `${u.attack}/${u.health}${u.grants?.length ? `[${u.grants.join('|')}]` : ''}`)
          .join(',');
      console.log(
        `[leaf] sc=${sc.toFixed(2)} swing.gain=${sw.gain.toFixed(2)} lethal=${sw.lethal} steps=${rolled.steps} ` +
          `meHp=${rs.me?.health} oppHp=${rs.opponent?.health} my=[${fmt(myB)}] op=[${fmt(opB)}] ` +
          `act=${action?.type}:${action?.cardId ?? ''}:${action?.targetIndex ?? ''}${teNote}`,
      );
    }
    if (oppAtkW !== 0 && Math.abs(sc) < ROLLOUT.lethal) {
      const rb = Array.isArray(rolled.state?.opponent?.board) ? rolled.state.opponent.board : [];
      let oa = 0;
      for (let u = 0; u < rb.length; u += 1) {
        if ((Number(rb[u]?.health) || 0) <= 0) continue;
        oa += Number(rb[u]?.attack ?? rb[u]?.atk ?? 0) || 0;
      }
      if (oa > 0) sc -= oa * oppAtkW;
    }
    // 致死地平线（见 `deathHorizonN` 声明处）：只在半径内放大**已有的**那笔
    // `- swing.gain * threatWeight`，不改半径外的任何行为。
    // 之所以复用同一笔 `swing.gain` 再乘 `(boost - 1)`，而不是另加一项新税：这样
    // boost=1 时数学上严格退化为原式（可逐位对照），boost=2 时总威胁权重恰好翻倍，
    // 剂量可解释、可扫。
    if (deathHorizonN > 0 && Math.abs(sc) < ROLLOUT.lethal) {
      const dhHp = Number(rolled.state?.me?.health ?? 0);
      const dhBoard = Array.isArray(rolled.state?.opponent?.board) ? rolled.state.opponent.board : [];
      let dhAtk = 0;
      for (let u = 0; u < dhBoard.length; u += 1) {
        if ((Number(dhBoard[u]?.health) || 0) <= 0) continue;
        dhAtk += Number(dhBoard[u]?.attack ?? dhBoard[u]?.atk ?? 0) || 0;
      }
      if (dhAtk > 0 && dhHp > 0 && dhHp <= dhAtk * deathHorizonN) {
        const dhSwing = opponentSwing(rolled.state);
        if (!dhSwing.lethal) sc -= dhSwing.gain * threatWeight * (deathHorizonBoost - 1);
      }
    }
    // 「解得掉就必须解」：用 `next`（本步应用后的局面）判这一步有没有朝它动手。
    //
    // 「解不掉的敌方大怪」罚分：**按削掉的血量单调递减**，不是二分强制项。
    //
    // 为什么不用「本回合每个决策点都必须动手」：实测那样等于把「打脸 / 结束回合 /
    // 换别的目标」全部禁掉 —— 剂量 3 就掉 8.28 点（vs39 76.78→68.49），剂量 12 掉
    // 10.10，剂量越小也救不回来，说明它是硬约束而非权重。用户口径是「加罚分」。
    //
    // 为什么不能只判叶面「死没死」：叶面由内层贪心续手生成，续手走不出跨两三步的组合
    // 击杀（进化那步不掉目标血），于是它在**所有**候选叶面里都活着 ⇒ 罚分齐平失效
    // （实测 100/200 剂量下「打米乌」−3273 vs「打 3/1」−1670，罚分反向）。
    //
    // 所以取中间量：叶面里它的血量比例 `factor = 剩余HP / 决策点HP`。
    //   factor = 1 ⇒ 一点没碰，罚满 `unresolvedThreatPenalty × 威胁度`
    //   factor = 0 ⇒ 死了，不罚
    // 「多解一点」永远比「少解一点」分高 ⇒ 保留解场压力，又不封杀其他动作。
    // `halfResolvedThreatPenalty` 是额外项（默认 0），只对 0 < factor < 1 生效，
    // 单独用来检验用户那句「解一半更要罚」；它为正时会把「解一半」罚得比「不碰」还重，
    // 实测那会直接导致瘫痪，所以默认关着。
    if (resolveThreatTargets.length > 0 && Math.abs(sc) < ROLLOUT.lethal) {
      const leafBoard = Array.isArray(rolled.state?.opponent?.board) ? rolled.state.opponent.board : [];
      const leafHp = new Map();
      for (let k = 0; k < leafBoard.length; k += 1) {
        const u = leafBoard[k];
        if (!u || !u.uid) continue;
        const hp = Number(u.health ?? 0) || 0;
        if (hp > 0) leafHp.set(u.uid, hp);
      }
      for (let k = 0; k < resolveThreatTargets.length; k += 1) {
        const t = resolveThreatTargets[k];
        const now = leafHp.get(t.uid);
        const factor = now === undefined || now <= 0
          ? 0
          : Math.min(1, now / Math.max(1, t.hp));
        if (factor > 0) sc -= unresolvedThreatPenalty * t.threat * factor;
        if (halfResolvedThreatPenalty !== 0 && factor > 0 && factor < 1) {
          sc -= halfResolvedThreatPenalty * t.threat * (1 - factor);
        }
      }
    }
    // 已判死（±lethal 之外）的局面不再加税：那一步的胜负已经定了。
    if (idlePenalty > 0 && action?.type === endType && Math.abs(sc) < ROLLOUT.lethal) {
      const left = Math.max(0, Number(state?.me?.resource ?? 0) || 0);
      if (left > 0) sc -= left * idlePenalty;
    }
    // 外层连击兑现：用**动作前**的 `state`，因为问的是「这一步本身跨没跨过门槛」。
    // 跨过之后叶面已经含着抽到的牌，再按叶值算一遍会重复计价。
    if (comboCrossBiasDose !== 0 && Math.abs(sc) < ROLLOUT.lethal) {
      sc += comboCrossBias(state, action, comboCrossBiasDose);
    }
    if (comboFiredDose !== 0 && Math.abs(sc) < ROLLOUT.lethal) {
      sc += comboFiredBias(rolled.state, comboFiredDose);
    }
    // 纹章连击达标：与 `comboFiredBias` 互补 —— 那条要求「场上有兑现随从」，
    // 这条只要求「回合末 combo>=3 且我方有安娜/鹿王纹章」。见 `emblemComboBonus` 注释。
    if (emblemComboDose !== 0 && Math.abs(sc) < ROLLOUT.lethal) {
      sc += emblemComboBonus(rolled.state, emblemComboDose);
    }
    // ─── 返回牌组的**手牌目标**偏好（`moelReturnPreferBias` 为 0 时不进热路径）───
    //
    // 为什么必须在这里、而不能靠叶值：浅模拟不结算「塞回牌库 + 抽 N 张」，两者互相
    // 抵消后手牌张数净不变，Φ 也没有「手牌质量」这一维 ⇒ 所有目标在叶值上同分。
    // 唯一能表达「塞疾驰/虹吸，别塞安娜」的地方就是动作层。
    if (moelReturnPreferBias !== 0
      && Math.abs(sc) < ROLLOUT.lethal
      && action?.type === 'PLAY_CARD'
      && Number.isInteger(action.targetHandIndex)
      && (moelReturnPreferMaxTurn <= 0 || (Number(state?.turn) || 0) <= moelReturnPreferMaxTurn)
      && (moelReturnPreferMaxOppBoard < 0
        || (Array.isArray(state?.opponent?.board) ? state.opponent.board.length : 0) <= moelReturnPreferMaxOppBoard)) {
      const hcRet = Array.isArray(state?.me?.hand) ? state.me.hand[action.targetHandIndex] : null;
      if (hcRet) {
        const kwsRet = [].concat(hcRet?.keywords ?? []).map((k) => String(k));
        if (kwsRet.some((k) => moelReturnPreferKeywords.has(k))) sc += moelReturnPreferBias;
      }
    }
    // ─── 連撃妖四条条件化权重（`anathemaOn` 为假时整段不进热路径）───
    //
    // 一律做「已判死豁免」：斩杀线上过牌/连击都不该插队，与上面 `siphonBias` 同理。
    if (anathemaOn && Math.abs(sc) < ROLLOUT.lethal) {
      const hasAna = handHasAnyOf(state, anathemaCards);
      // 纹章状态只遍历一次，三条规则共用（trig=已激发次数，count=层数）。
      const anaEmb = anathemaEmblemState(state, anathemaCards, anathemaMaxTrig);
      // （1）+（4）过牌权重：手上没有安娜提玛 ⇒ 抬价；纹章已激发的次数越多 ⇒ 再叠一层。
      // 两笔分开相加（不是相乘）：`anathemaDrawTrigGain` 要能单独做 A/B，就得是独立项。
      if ((anathemaDrawBias !== 0 || anathemaDrawTrigGain !== 0) && !hasAna
        && action?.type === 'PLAY_CARD') {
        const hc = playedCard(state, action);
        if (hc && typeof hc.text === 'string' && RESOURCE_TEXT.test(hc.text)) {
          sc += anathemaDrawBias + anathemaDrawTrigGain * anaEmb.trig;
        }
      }
      // （0）**这条链的入口**：纹章不在场时「打上场」+「进化」，两个动作各一项。
      // 门控只判纹章在不在场（见上方 `anathemaPlayAnaBias` 的定义处）。
      if ((anathemaPlayAnaBias !== 0 || anathemaEvoMissingBias !== 0) && anaEmb.count === 0) {
        const anaTurnOk = anathemaAnaByTurn <= 0 || (Number(state?.turn) || 0) <= anathemaAnaByTurn;
        // 下限门（`anathemaPlayAnaMinTurn`）：0 = 不限；>0 时只给「回合数已达下限」的落地加价，
        // 拦的是进化回合之前「裸出安娜但不进化」的纯烧费行为（用户 20260101 的 T4）。
        //
        // **必须按座位分开**（`anathemaPlayAnaMinTurnSecond`）：进化开放回合是
        // `fromTurn[seat]`，先手 T4、后手 T3 就开放，但用户口径是「后手靠额外 PP 在
        // 4+1 的回合进化、先手 T5」——也就是说后手该更早落地。用一个统一值 5 会把
        // 后手也压到 T5，等于把「后手多 1 PP」这半张牌白送掉。
        // 未给 `anathemaPlayAnaMinTurnSecond` 时退回单一值 ⇒ 与历史读数逐位一致。
        const anaMinTurn = (state?.mySeat === 'second' && anathemaPlayAnaMinTurnSecond > 0)
          ? anathemaPlayAnaMinTurnSecond
          : anathemaPlayAnaMinTurn;
        const anaTurnOkMin = anaMinTurn <= 0
          || (Number(state?.turn) || 0) >= anaMinTurn;
        if (anathemaPlayAnaBias !== 0 && anaTurnOk && anaTurnOkMin && action?.type === 'PLAY_CARD') {
          const hcp = playedCard(state, action);
          const cidp = hcp ? String(hcp.cardId ?? hcp.id ?? '') : '';
          if (cidp !== '' && anathemaCards.has(cidp)) sc += anathemaPlayAnaBias;
        } else if (anathemaEvoMissingBias !== 0 && action?.type === 'EVOLVE'
          && (anathemaEvoComboGate <= 0 || (Number(state?.me?.combo) || 0) >= anathemaEvoComboGate)) {
          const aip = Number(action.attackerIndex ?? action.index ?? 0) || 0;
          const bup = Array.isArray(state?.me?.board) ? state.me.board[aip] : null;
          const cidp = bup ? String(bup.cardId ?? bup.id ?? '') : '';
          if (cidp !== '' && anathemaCards.has(cidp)) sc += anathemaEvoMissingBias;
        }
      }
      // （0b）进化配额守门 —— **已判死，默认 0，不要再花 bench 预算试它**。
      // 设计意图：纹章未得时，把这一回合唯一的进化配额留给安娜提玛（`legality.js` 里
      // `quotaLeft = !me.evolvedThisTurn` ⇒ 一回合只有一次），压「进化别的随从」。
      // 门控取两个形态的并集：① 场上已有未进化的安娜提玛；② 手上握着它且 PP 够打
      // （`me.resource` 是**剩余** PP）。
      //
      // 实测结论（tools/train/tmp_ana_timing.mjs --probe 1，逐决策点探针）：
      // **这个窗口在实战里不存在**，所以剂量 -60/-200 与锚点 79.673±0.870 逐位相同。
      // 原因是 PP 预算与进化配额是错位的两个资源：
      //   · 想打安娜提玛的那一刻（4 费）手上 PP 够，但那时场上常常**没有可进化的随从**
      //     （探针里 `evoActs=0` 密集出现，第 4-5 回合往往只能靠刚打出的牌站场）；
      //   · 等场上有可进化的随从、真去点 EVOLVE 时，PP 已被前面的牌花到 0-2 费，
      //     **安娜提玛打不出来** ⇒ ② 恒假；
      //   · ① 也几乎不成立：安娜提玛一旦落地通常当回合就进化拿到纹章（漏掉的 5/15 局里
      //     4 局是上场后被解掉，评分救不了）。
      // 真正的瓶颈因此不是配额，而是「4 费落地时机由 PP 曲线决定」+「纹章 0.75 回合就到期」，
      // 两者都不是给 EVOLVE 候选加减分能改的。保留这段代码只是为了留下否定证据。
      if (anathemaEvoGuardBias !== 0 && anaEmb.count === 0 && action?.type === 'EVOLVE') {
        const gbd = Array.isArray(state?.me?.board) ? state.me.board : [];
        const ghand = Array.isArray(state?.me?.hand) ? state.me.hand : [];
        const gpp = Number(state?.me?.resource) || 0;
        const isAnaUnit = (u) => Boolean(u) && anathemaCards.has(String(u.cardId ?? u.id ?? ''));
        const anaReadyBoard = gbd.some((u) => u && !u.evolved && isAnaUnit(u));
        const anaPlayableHand = ghand.some((c) => isAnaUnit(c) && (Number(c?.cost) || 0) <= gpp);
        if (anaReadyBoard || anaPlayableHand) {
          const gidx = Number(action.attackerIndex ?? action.index ?? 0) || 0;
          if (!isAnaUnit(gbd[gidx])) sc += anathemaEvoGuardBias;
        }
      }
      // （1f）【弹药可行性门】用户口径：「实在没有弹药，根据场面选择不用触发的」。
      //
      // combo≥3 的收益（安娜提玛纹章 buff 牌库 / 鹿王纹章送 0 费森の神秘 / 8 张门控
      // 收益牌）全部压在同一个阈值上，但**这一回合能不能到 3 取决于手里还剩几张便宜
      // 填充弹**：森の神秘 90011310 是 0 费（鹿王纹章每回合末 combo≥3 送 1 张），
      // 妖精 90011110 / 神域的物证 90001210 是 1 费。0 费那张意味着从 combo=1 起
      // 只要自己再出 2 张即可达标。
      //
      // 弹药不足时继续给「推 combo」的候选抬价，等于把节奏花在一个注定落空的纹章格上，
      // 还赔掉本回合该做的事（解场/铺场）。打开开关后，当「这张 + 手上剩余可打便宜牌」
      // 凑不够缺口时，(2) 连击门槛与 (2c) 便宜牌倾向**一律不加分**，让叶值按场面说话。
      // 只 gate 这两条 + (2e) 造弹药 —— 用户口径是「实在没有弹药就按场面走」，
      // 意味着凑不够时也不要再把 PP 花在造弹药上。
      let ammoOk = true;
      if (anathemaAmmoGate && (hasAna || anaEmb.count >= 1) && action?.type === 'PLAY_CARD') {
        const cbA = Number(state?.me?.counters?.combo ?? 0) || 0;
        const gapA = anathemaComboMin - cbA;
        if (gapA > 0) {
          const gppA = Number(state?.me?.resource) || 0;
          const hdA = Array.isArray(state?.me?.hand) ? state.me.hand : [];
          const skipA = Number(action.handIndex);
          let nA = 0;
          for (let iA = 0; iA < hdA.length; iA += 1) {
            if (iA === skipA) continue;
            const ccA = Number(hdA[iA]?.cost);
            if (Number.isFinite(ccA) && ccA >= 0 && ccA <= ANATHEMA_AMMO_MAXCOST && ccA <= gppA) nA += 1;
          }
          // 「这张」算 1 格；手上还要能再出 `gapA - 1` 张。
          ammoOk = (1 + nA) >= gapA;
        }
      }
      // （2）连击门槛：把连击推到门槛的候选抬价；跨过门槛的那一步再加一份。
      //
      // 门控是「安娜提玛体系已经启动」而不是字面的「手上有安娜提玛」—— 探针
      // （tools/train/tmp_probe_shape.mjs，8 局）量出来的：若只认 `hasAna`，命中机会
      // 只有 0.75 次/局，因为手上有安娜提玛时它几乎立刻就被打出去了（同一局里它作为
      // PLAY_CARD 候选出现 83 次），打出去之后手上就没有它了。真正被「连击不到 3」卡住
      // 的时刻是**纹章已经在场、而这一回合还差几张牌**：纹章的门控是
      // `combo >= 3`（data/emblems.json gate.src=counter/key=combo/min=3），不到 3
      // 就白走一格吟唱。故门控放宽成「手上有（准备开）或场上已有纹章（已开）」。
      //
      // 读的是**浅模拟一步之后**的计数（`next.me.counters.combo`）—— 已确认
      // `applyActionLocally` 在 PLAY_CARD 上会 `bumpCounters(me,'PLAY_CARD',card,ruleset)`
      // （core/legality.js），所以手上没有安娜提玛时打别的牌也能到 3 连击；安娜提玛
      // 自己的入场曲额外 +1，所以打它本身通常就跨过门槛。
      if (ammoOk && (anathemaCombo3Bias !== 0 || anathemaCombo3CrossBias !== 0)
        && (hasAna || anaEmb.count >= 1) && action?.type === 'PLAY_CARD') {
        const cb = Number(state?.me?.counters?.combo ?? 0) || 0;
        const ca = Number(next?.me?.counters?.combo ?? cb) || 0;
        if (ca >= anathemaComboMin) {
          sc += anathemaCombo3Bias;
          if (cb < anathemaComboMin && anathemaCombo3CrossBias !== 0) sc += anathemaCombo3CrossBias;
        }
      }
      // （2b）差 1~2 张就到门槛却要结束回合 ⇒ 等于主动放弃这一格吟唱，罚。
      // 外层已有 `Math.abs(sc) < ROLLOUT.lethal` 门控，所以「结束回合能斩杀」时不受影响。
      if (anathemaCombo3EndBias !== 0 && isEnd && anaEmb.count >= 1) {
        const cbEnd = Number(state?.me?.counters?.combo ?? 0) || 0;
        if (cbEnd < anathemaComboMin && cbEnd + 2 >= anathemaComboMin) sc += anathemaCombo3EndBias;
      }
      // （2c）还没达标时偏好便宜牌：用小费牌把这一回合的张数挤上去，回合末才够 3 连击。
      // `cost` 取当前手牌上的实际费用（已被降费修正过），所以这条也会奖励先打降费牌。
      //
      // **与 2b 成对使用**：只开 2c 不开 2b 时，「结束回合」拿 0 分而打贵牌拿负分，
      // 引擎会退化成「什么都不做」，把整回合的节奏全丢掉。用户口径「有纹章必须 3 连击」
      // 是「该花 PP 凑满 3 张」，不是「别出牌」。
      //
      // **门控只认「纹章已在场」（`anaEmb.count >= 1`），不认 `hasAna`**：
      // 用户口径是「**有纹章**必须 3 连击，除非能斩杀」。若把 `hasAna`（手上有安娜提玛、
      // 还没打出去）也算进来，就等于「开纹章之前不许打任何贵牌」，开局直接被摁死 ——
      // 实测该宽门控在 120 局里把镜像胜率从 79.17 砸到 50.00。
      if (ammoOk && anathemaCheapBias !== 0 && action?.type === 'PLAY_CARD'
        && anaEmb.count >= 1) {
        const cbCheap = Number(state?.me?.counters?.combo ?? 0) || 0;
        if (cbCheap < anathemaComboMin) {
          const hcc = playedCard(state, action);
          const cidCheap = hcc ? String(hcc.cardId ?? hcc.id ?? '') : '';
          const cost = Number(hcc?.cost);
          // 豁免安娜提玛自身：它自带 counter op +1，是连击来源，不该被「罚贵牌」误伤。
          if (cidCheap === '' || !anathemaCards.has(cidCheap)) {
            if (Number.isFinite(cost) && cost > 0) sc += anathemaCheapBias * cost;
          }
        }
      }
      // （2c2）**只奖励「打完这张还能凑满 3 张」的路线**，不给任何牌负分。
      // 依据 ana_log 实测（deck 130 vs 11，30 局，纹章在世 47 回合 / 达标 36 = 76.6%）：
      //   巨牌回合 6 个只达标 1（16.7%），逐条看 PP 结构是 ——
      //     起始 7 PP 出 1 张（7+0=7）  ⇒ 结构不可能
      //     起始 8 PP 出 2 张（7+1=8）  ⇒ 结构不可能（要 3 张需 7+1+1=9）
      //     起始 9 PP 出 2 张（7+1=8）  ⇒ **可行却没打**，这才是真失误
      // 所以缺口的主体是「PP 不够」，不是「主动放弃」；真正的杠杆只该抬可行性，不该压不可行性。
      // 判据：`ppLeft >= need` 且 `handLeft >= need`（need = 3 - 打完这张后的 combo）。
      // 这张牌本身跨过门槛（need <= 0）时直接给分 —— 那是最理想的动作。
      if (anathemaFeasibleBias !== 0 && anaEmb.count >= 1 && action?.type === 'PLAY_CARD') {
        const fbCombo = Number(state?.me?.counters?.combo ?? 0) || 0;
        if (fbCombo < anathemaComboMin) {
          const fbCard = playedCard(state, action);
          const fbId = Number(fbCard?.cardId ?? fbCard?.id);
          const fbGain = (Number.isFinite(fbId) ? ANATHEMA_COMBO_GAIN.get(fbId) : undefined) || 1;
          const fbNeed = anathemaComboMin - (fbCombo + fbGain);
          const fbCost = Math.max(0, Number(fbCard?.cost) || 0);
          // `state.me.resource` 是**当前剩余 PP**（与 2g 的 costEff 同一读取点）。
          const fbPpLeft = (Number(state?.me?.resource ?? 0) || 0) - fbCost;
          const fbHand = Array.isArray(state?.me?.hand) ? state.me.hand : [];
          const fbHandLeft = Math.max(0, fbHand.length - 1);   // 打出这张后手里还剩几张
          // need <= 0：这张牌自己就跨过门槛。else：保守要求「每补一张至少 1 PP」——
          // 本套牌还有 0 费的森の神秘，真能 0 费补牌时会被低估，方向是**宁可不给分**，不会误伤。
          if (fbNeed <= 0 || (fbPpLeft >= fbNeed && fbHandLeft >= fbNeed)) {
            sc += anathemaFeasibleBias;
          }
        }
      }
      // （2d）**达标之后别把填充弹花掉**：`combo >= 3` 之后压制填充弹的打出，把它们留到
      // 下一回合当连击填充。与 2c 门控互补（2c 只在 `combo < 3` 生效），两条同开不冲突。
      // 读 `state`（动作前）的 combo：正在从 2→3 的那一张**不压**，否则会把达标本身挡住。
      // 填充弹默认按「原始费用 <= `anathemaFillMaxCost`」判定；给了 `anathemaFillCards`
      // （卡号白名单，如妖精 90011110 + 森林的奥秘 90011310）则精确到卡，不误伤 1 费引擎牌。
      if (anathemaFillHoldBias !== 0 && action?.type === 'PLAY_CARD'
        && (hasAna || anaEmb.count >= 1)) {
        const cbFill = Number(state?.me?.counters?.combo ?? 0) || 0;
        if (cbFill >= anathemaComboMin) {
          const hcfill = playedCard(state, action);
          // 有卡号白名单就只认卡号；否则回落「原始费用 <= 上限」的粗判据。
          const hitFill = anathemaFillCardSet
            ? anathemaFillCardSet.has(Number(hcfill?.cardId ?? hcfill?.id))
            : (() => {
              const cstFill = Number(hcfill?.originalCost ?? hcfill?.cost);
              return Number.isFinite(cstFill) && cstFill >= 0 && cstFill <= anathemaFillMaxCost;
            })();
          if (hitFill) {
            sc += anathemaFillHoldBias;
          }
        }
      }
      // （2e）**造弹药**：纹章在世且还没兑现时，优先打出会往手上塞牌的牌。
      // 与 2c/2d 的分工：2c 抬「便宜的」、2d 压「该留的」、2e 抬「能生牌/抽牌的」。
      // 门控严格取 `anaEmb.count >= 1`（见上方定义处的理由）。
      if (ammoOk && anathemaFuelBias !== 0 && (anaEmb.count >= 1 || anathemaFuelNoEmb) && action?.type === 'PLAY_CARD') {
        const cbFuel = Number(state?.me?.counters?.combo ?? 0) || 0;
        if (cbFuel < anathemaComboMin) {
          const hcfuel = playedCard(state, action);
          const fuelId = Number(hcfuel?.cardId ?? hcfuel?.id);
          const fuelW = Number.isFinite(fuelId) ? anathemaFuelMap.get(fuelId) : undefined;
          // 模式门：卡表里的卡只有在指定【模式】下才真的产弹药（见 anathemaFuelModeStrict 定义处）。
          const wantMode = Number.isFinite(fuelId) ? ANATHEMA_FUEL_MODE.get(fuelId) : undefined;
          const modeOk = !anathemaFuelModeStrict || wantMode === undefined
            || Number(action.modeIndex) === wantMode;
          if (fuelW && modeOk) sc += anathemaFuelBias * fuelW;
        }
      }
      // （2h）**combo 效率加价**（详见声明处）。用来回答「不能斩杀就优先 3 连击」
      // 这个诉求里唯一还站得住的一半：不罚巨牌（实测罚了只会空过），而是奖励
      // 「每费换到的 combo 多」的牌，让鹿王/根延/ミロク排在前面。
      if (anathemaGainEffBias !== 0 && anaEmb.count >= 1 && action?.type === 'PLAY_CARD') {
        const cbGE = Number(state?.me?.counters?.combo ?? 0) || 0;
        if (cbGE < anathemaComboMin) {
          const hcGE = playedCard(state, action);
          const geId = Number(hcGE?.cardId ?? hcGE?.id);
          const geGain = Number.isFinite(geId) ? ANATHEMA_COMBO_GAIN.get(geId) : undefined;
          if (geGain) {
            const geCost = Math.max(1, Number(hcGE?.cost) || 0);
            sc += anathemaGainEffBias * (geGain / geCost);
          }
        }
      }
      // （2g）**鹿王定向加价**（详见声明处：与燃料表解耦，仅作用于 `10714120`）。
      if (anathemaDearPlayBias !== 0 && action?.type === 'PLAY_CARD') {
        const hcd = playedCard(state, action);
        const did = Number(hcd?.cardId ?? hcd?.id);
        const cbd = Number(state?.me?.counters?.combo ?? 0) || 0;
        if (did === anathemaDearSuperEvoCard && cbd < anathemaComboMin) sc += anathemaDearPlayBias;
      }
      // （2f）**昂贵 combo 牌的机会成本**（条件式，定义见 anathemaCostEffBias 处）。
      // 四层门控全满足才扣分：
      //   ① 纹章已在场（`anaEmb.count >= 1`）—— 还没拿到纹章时安娜提玛是必需品，不能罚；
      //   ② 本回合 combo 仍不足（否则 combo 已兑现，没有替代动机）；
      //   ③ 手上**确实**有更便宜且当前 PP 打得出的 combo 牌 —— 没有替代品时罚分等于逼引擎空过；
      //   ④ **「先凑满 combo 再打这枚牌」在费用上真的可行**（本层为 2026-02 修正）。
      //      原版只有 ①②③，于是 8 PP 回合里「7 费巨牌」与「3 张便宜牌」这对**互斥**选项
      //      也被罚，引擎不会转去凑 combo，而是直接空过：实测兑现率 74.1%→70.0%、
      //      胜率 53.3%→50.0%，且剂量 20 起就饱和。互斥时选巨牌更优（它同时给 1 combo
      //      和 7 费的解场+身材），所以只在**兼得可行**时才罚——即手里最便宜的那几张
      //      凑满缺口所需的总费 + 这枚牌的费 ≤ 本回合 PP。
      if (anathemaCostEffBias !== 0 && anaEmb.count >= 1 && action?.type === 'PLAY_CARD') {
        const cbCE = Number(state?.me?.counters?.combo ?? 0) || 0;
        if (cbCE < anathemaComboMin) {
          const hcCE = playedCard(state, action);
          const ceId = Number(hcCE?.cardId ?? hcCE?.id);
          const ceGain = Number.isFinite(ceId) ? ANATHEMA_COMBO_GAIN.get(ceId) : undefined;
          if (ceGain) {
            const ceCost = Math.max(0, Number(hcCE?.cost) || 0);
            const eff = ceCost / ceGain;
            if (eff > ANATHEMA_COST_EFF_KNEE) {
              const ppLeft = Number(state?.me?.resource ?? 0) || 0;
              const handCE = Array.isArray(state?.me?.hand) ? state.me.hand : [];
              let cheaper = 0;
              const altEff = [];   // 替代品：每点 combo 的费用，用于算「凑满缺口」的最低价
              for (let hi = 0; hi < handCE.length; hi += 1) {
                const cid = Number(handCE[hi]?.cardId ?? handCE[hi]?.id);
                const g = Number.isFinite(cid) ? ANATHEMA_COMBO_GAIN.get(cid) : undefined;
                if (!g) continue;
                const cc = Math.max(0, Number(handCE[hi]?.cost) || 0);
                if (cc > ppLeft) continue;
                altEff.push({ cc, g });
                if (cc < ceCost) cheaper += 1;
              }
              // ④ 费用可行性：把替代品按「每点 combo 最便宜」排序，贪心累加到补足缺口，
              //    总费 + 这枚牌的费 ≤ PP 才算「兼得可行」，此时才值得把顺序让给便宜牌。
              // 缺口要减 1：本卡打出时自己也记 1 点连击（累加在入场曲之前，
              // 见 L805 注）。所以真正需要靠替代品补齐的是 `min - cbCE - 1`。
              let need = Math.max(0, anathemaComboMin - cbCE - 1);
              altEff.sort((a, b) => a.cc / a.g - b.cc / b.g);
              let fillCost = 0;
              for (const alt of altEff) {
                if (need <= 0) break;
                fillCost += alt.cc;
                need -= alt.g;
              }
              const feasible = need <= 0 && fillCost + ceCost <= ppLeft;
              // 每「多贵 1 费/连击」扣 1 点倍率，最多按 3 倍封顶避免赛德斯（7.0）被过度惩罚。
              // —— 实测存档（2026-02，ana_log 30 局 deck130 vs 11）——
              // 门控 ①②③（无 ④）时剂量 20/40/80/160 输出逐字节相同（早已饱和），
              // 兑现率 74.1%→70.0%、胜率 53.3%→50.0%：罚巨牌不会让引擎转去凑 combo，
              // 而是让它空过。加了 ④ 之后四档剂量全部与基线**完全一致**，因为
              // 「起始 PP ≥10 的纹章回合」全程只有 3 个且已全部兑现——combo3 至少要
              // 3 张牌（≥3 PP），再加 7 费巨牌需 10 PP，这套卡组不存在能兼得且未兑现的回合。
              // 也就是说：这枚旋钮在当前卡组下恒不触发，不是剂量问题，是选项不存在。
              // 保留实现是为了将来卡组费用曲线变便宜后能直接复用，不要当它是活旋钮。
              if (feasible && cheaper > 0) sc -= anathemaCostEffBias * Math.min(3, eff - ANATHEMA_COST_EFF_KNEE);
            }
          }
        }
      }
      // （1'）「尽快找到一张安娜提玛」= 按牌库命中概率给过牌定价（非常数加价）。
      // p 随牌库变薄而上升：第 3 回合 3/35 ≈ 0.086，第 8 回合 2/12 ≈ 0.167。
      // `anathemaFindBias` 的量纲因此是「命中一次值多少分」，而不是「过一张牌值多少分」。
      if (anathemaFindBias !== 0 && !hasAna && action?.type === 'PLAY_CARD') {
        const hcf = playedCard(state, action);
        if (hcf && typeof hcf.text === 'string' && RESOURCE_TEXT.test(hcf.text)) {
          const pFind = anathemaDeckHitProb(state, anathemaCards, anathemaAnaTotal);
          if (pFind > 0) sc += anathemaFindBias * pFind;
        }
      }
      // （2'）纹章激发过之后，叶值里给「身材 × 疾驰/守护」加价。
      // 读的是 `rolled.state`（这一步 rollout 之后的局面），所以不同候选拿到不同的分，
      // 这是唯一能让用户口径「大身材疾驰/守护更值钱」真正改变选择的位置。
      // 倍率 `1 + trigGain × trig`：纹章每触发一次，牌库随从就 +1/+1，疾驰身材的含金量随之上升。
      if (anathemaBodyBias !== 0 && anaEmb.trig >= 1) {
        const bodyScore = stormWardBodyScore(rolled.state, anathemaBodyWardW, anathemaBodyHandW);
        if (bodyScore > 0) {
          const mult = 1 + anathemaBodyTrigGain * anaEmb.trig;
          sc += anathemaBodyBias * bodyScore * (mult > 0 ? mult : 0);
        }
      }
      // （5）期数项：本回合末这一次纹章触发值多少（改时点信息，不改权重）。
      // 与上面所有项的区别：它把「END_TURN 候选已过回合末结算 / 其它候选停在中途」
      // 这个时点错位显式对齐，于是「继续打牌凑连击」与「现在收手」第一次同量纲可比。
      //
      // 三条实测教训（batches 9/9b，见 logs/train/paired_d11s9*.txt）：
      //  · v1 用 `bias × deckCount` 做乘子：te025 就 −3.36pp（SE 0.72, t=−4.67, 14/16 降），
      //    剂量加到 1 只更差（−4.26）。原因是 deckCount 在候选间**系统性反号**：
      //    END_TURN 候选的叶值停在刚落完回合末（还没抽下回合的牌），deckCount 更大；
      //    其它候选多走 12 步会抽掉 1~2 张 ⇒ 这个乘子实际是在**抬高 END_TURN**（推向保守收手）。
      //  · v1 的 `leftTrig > 0` 前置条件漏掉了**最后一次触发**：实战终局 countdown 大多停在 1，
      //    也就是说最常发生的那一次（1 → 0）恰好被 `leftTrig > 0` 挡在门外。
      //  · 目标本身是对的：探针 probe_s6b 按终局触发次数分组，触发≥1 的胜率 62.5%(n=32)
      //    对未触发 39.3%(n=28)，差 +23.2pp（t=1.84）⇒ 「多触发」确实更常赢。
      // 所以 v2 默认改成**平坦期数项**（`deckW` 默认 0 = 不乘 deckCount），剂量单位就是「一次触发值多少分」。
      // 与 `combo3Bias` 的关键差异（那项无效的原因）：combo3Bias 读的是「应用动作后的 combo」，
      // 而 END_TURN 应用后 combo 被重置为 0 ⇒ 它系统性**惩罚**收手；本项相反，奖励能兑现的收手。
      if (anathemaTurnEndTrigBias !== 0) {
        const embAfter = anathemaEmblemState(rolled.state, anathemaCards, anathemaMaxTrig);
        const leftBefore = Math.max(0, anathemaMaxTrig - anaEmb.trig);
        if (embAfter.count > 0) {
          let expectTrig = 0;
          if (embAfter.trig > anaEmb.trig) expectTrig = 1;          // 模拟里已兑现，含最后一次
          else if (leftBefore > 0) {                                // 尚未兑现，看是否已攒够
            const ca = Number(rolled.state?.me?.counters?.combo ?? 0) || 0;
            if (ca >= anathemaComboMin) expectTrig = 1;
          }
          if (expectTrig !== 0) {
            const deckN = Math.max(0, Number(rolled.state?.me?.deckCount ?? 0) || 0);
            sc += anathemaTurnEndTrigBias * (1 + anathemaTurnEndTrigDeckW * deckN);
          }
        }
      }
      // （3）进化点的去向：已有纹章时抬价「第二张安娜提玛的进化」，并抑制把它花在别人身上。
      if ((anathemaEvo2Bias !== 0 || anathemaEvoOtherPenalty !== 0) && action?.type === 'EVOLVE') {
        const aie = Number(action.attackerIndex ?? action.index ?? 0) || 0;
        const bue = Array.isArray(state?.me?.board) ? state.me.board[aie] : null;
        const cide = bue ? String(bue.cardId ?? bue.id ?? '') : '';
        const isAnaEvo = cide !== '' && anathemaCards.has(cide);
        if (anathemaEvo2Bias !== 0 && isAnaEvo && anaEmb.count >= 1) sc += anathemaEvo2Bias;
        if (anathemaEvoOtherPenalty !== 0 && !isAnaEvo && (anaEmb.count >= 1 || hasAna)) {
          sc += anathemaEvoOtherPenalty;
        }
      }
    }
    // （3b）**超进化配额优先给冰界鹿王**（详见声明处）。
    // `anathemaDearSuperEvoNoEmb` 为 1 时改用 3c 的门控：只有鹿王纹章不在场才加价。
    if (anathemaDearSuperEvoBias !== 0 && action?.type === 'EVOLVE'
      && String(action.mode ?? '') === 'super') {
      const aidx = Number(action.attackerIndex ?? action.index ?? 0) || 0;
      const bunit = Array.isArray(state?.me?.board) ? state.me.board[aidx] : null;
      const cidd = bunit ? String(bunit.cardId ?? bunit.id ?? '') : '';
      if (cidd !== '' && cidd === String(anathemaDearSuperEvoCard)) {
        let gate = true;
        if (anathemaDearSuperEvoNoEmb !== 0) {
          const deerEmb = anathemaEmblemState(
            state, new Set([String(anathemaDearSuperEvoCard)]), anathemaMaxTrig || 3,
          );
          // 双重门 = 用户的优先级顺序本身：
          //   · 先保证**主纹章**（安娜提玛）已经在场 —— 这是 buff 的根；
          //   · 再看**鹿王纹章**还没开 —— 这才是超进化鹿王的唯一增量。
          // 只开后者（单门版）实测 −8.40pp / −9.32pp：无鹿王纹章的时点通常也还没安娜提玛纹章，
          // 那一门恰好把进化点从主纹章抢走，直接踩翻「先保证纹章 buff」。
          // 注意：`anaEmb` 在 `anathemaOn` 块内声明、此作用域不可见（引用会抛 ReferenceError，
          // 被 bench 的 try/catch 吞成 END_TURN fallback ⇒ 整臂胜率假性暴跌），故就地重算。
          const anaEmb2 = anathemaEmblemState(state, anathemaCards, anathemaMaxTrig || 3);
          gate = deerEmb.count === 0 && anaEmb2.count >= 1;
        }
        // （3d）弹药/解场门：弹药充足且无需解场 ⇒ 不加价。
        if (gate && anathemaDearSuperEvoNeed !== 0) {
          // 「弹药充足」的正确判法不是「手上有几张便宜牌」，而是**本回合还打得出几张**。
          // combo 是「本回合已打出张数」（`me.counters.combo`），纹章在回合末要求 ≥3，
          // 故缺口 = 3 − combo；可支付张数按费用升序贪心累加剩余资源得出。
          // 第一版用「手牌 ≤2 费牌 ≥ 阈值」当代理，忽略了 PP：PP=0 时手上五张 1 费牌
          // 一张也打不出，却被判成「弹药充足」⇒ 把该加价的时点全砍掉了。
          const comboNow = Number(state?.me?.counters?.combo ?? 0) || 0;
          const gap = Math.max(0, 3 - comboNow);
          const hand = Array.isArray(state?.me?.hand) ? state.me.hand : [];
          const costs = [];
          for (let i = 0; i < hand.length; i += 1) {
            const c = Number(hand[i]?.cost ?? NaN);
            if (Number.isFinite(c) && c >= 0) costs.push(c);
          }
          costs.sort((x, y) => x - y);
          let res = Number(state?.me?.resource ?? 0) || 0;
          let playable = 0;
          for (let i = 0; i < costs.length; i += 1) {
            if (costs[i] > res) break;
            res -= costs[i];
            playable += 1;
          }
          const ammoEnough = gap === 0 || playable >= gap;
          const ob = Array.isArray(state?.opponent?.board) ? state.opponent.board : [];
          let threat = 0;
          let needClear = false;
          for (let i = 0; i < ob.length; i += 1) {
            const u = ob[i];
            if (!u || typeof u !== 'object') continue;
            threat += 1;
            const atk = Number(u.attack ?? u.atk ?? 0) || 0;
            if (atk >= 3) needClear = true;
          }
          if (threat >= 2) needClear = true;
          gate = !(ammoEnough && !needClear);
          // 诊断钩子：门控到底判成了什么（默认无副作用，探针才会传）。
          if (typeof opts.onDearSepGate === 'function') {
            opts.onDearSepGate({
              comboNow, gap, playable, ammoEnough, threat, needClear, gate,
            });
          }
        }
        if (gate) sc += anathemaDearSuperEvoBias;
      }
    }
    if (evolveBias !== 0 && action?.type === 'EVOLVE') sc += evolveBias;
    if (evolveNormalBias !== 0 && action?.type === 'EVOLVE' && String(action.mode ?? '') !== 'super') {
      sc += evolveNormalBias;
    }
    // 「定向进化」加价：目标随从属于 key 牌才加（默认两键均 0 ⇒ 不进循环）。
    if (keyCardSet && action?.type === 'EVOLVE'
      && (superKeyBias !== 0 || evolveKeyBias !== 0 || superHpHighBias !== 0 || superHpLowBias !== 0)) {
      const ai = Number(action.attackerIndex ?? action.index ?? 0) || 0;
      const bu = Array.isArray(state?.me?.board) ? state.me.board[ai] : null;
      const cid = bu ? String(bu.cardId ?? bu.id ?? '') : '';
      if (cid && keyCardSet.has(cid)) {
        const isSuper = String(action.mode ?? '') === 'super';
        if (isSuper && (superKeyBias !== 0 || superHpHighAt > 0 || superHpLowAt > 0)) {
          // 「能抢到多少血就多不急着超进化武皇」：按对手剩余血量给白名单超进化分档定价。
          // 用户口径（规则 6）：抢不到血 ⇒ 武皇超进化优先级提高；能抢越多 ⇒ 优先级越低。
          // 线性插值：oppHp ≥ highAt 用 highBias（抢不到），oppHp ≤ lowAt 用 lowBias（能抢）。
          let spb = superKeyBias;
          if (superHpHighAt > 0 && superHpLowAt > 0 && superHpHighAt > superHpLowAt) {
            const ohp = Number(state?.opponent?.health ?? 0) || 0;
            if (ohp >= superHpHighAt) spb = superHpHighBias;
            else if (ohp <= superHpLowAt) spb = superHpLowBias;
            else {
              const t = (ohp - superHpLowAt) / (superHpHighAt - superHpLowAt);
              spb = superHpLowBias + t * (superHpHighBias - superHpLowBias);
            }
          }
          if (spb !== 0) sc += spb;
        } else if (!isSuper && evolveKeyBias !== 0) sc += evolveKeyBias;
      }
    }
    // 「超进化只给白名单」的排除面：非白名单目标的超进化罚分。
    if (superOtherBias !== 0 && action?.type === 'EVOLVE' && String(action.mode ?? '') === 'super') {
      const aio = Number(action.attackerIndex ?? action.index ?? 0) || 0;
      const buo = Array.isArray(state?.me?.board) ? state.me.board[aio] : null;
      const cido = buo ? String(buo.cardId ?? buo.id ?? '') : '';
      if (!keyCardSet || !cido || !keyCardSet.has(cido)) sc += superOtherBias;
    }
    // 超进化 target 没有超进化效果 ⇒ 那一点超进化点只换到身材，按 `superNoEffectBias` 计价。
    // 判据用卡面 `onSuperEvolve`（引擎已有信息），不依赖白名单，见 flag 定义处的标定说明。
    if (superNoEffectBias !== 0 && action?.type === 'EVOLVE'
      && String(action.mode ?? '') === 'super') {
      const aine = Number(action.attackerIndex ?? action.index ?? 0) || 0;
      const bune = Array.isArray(state?.me?.board) ? state.me.board[aine] : null;
      const eff = bune ? effectsOf(bune)?.onSuperEvolve : null;
      const hasEff = !!eff && typeof eff === 'object' && Object.keys(eff).length > 0;
      if (!hasEff) sc += superNoEffectBias;
    }
    // 超进化还没解锁时打出 key 牌 ⇒ 按 `holdKeyUntilSuperBias` 劝留（负值）。
    // `me.superEvolveUnlocked` 由适配器每回合物化（mock-game.js 开回合算一次），
    // 未物化（undefined）时不触发，避免老口径被静默改动。
    if (holdKeyUntilSuperBias !== 0 && keyCardSet && action?.type === 'PLAY_CARD') {
      if (state?.me?.superEvolveUnlocked === false) {
        const hch = playedCard(state, action);
        const cidh = hch ? String(hch.cardId ?? hch.id ?? '') : '';
        if (cidh && keyCardSet.has(cidh)) sc += holdKeyUntilSuperBias;
      }
    }
    // （1）护符启动分档计价：手牌里有热卡（表里侦探）时按「叠身材 + 翻形态」定价，    // 否则按「剩余费用的去处」定价。两档都以 `activateBias` 为基准。
    if (action?.type === 'ACTIVATE' && (activateBias !== 0 || (activateHotBias !== 0 && activateHotCards))) {
      let hot = false;
      if (activateHotCards) {
        const hd = Array.isArray(state?.me?.hand) ? state.me.hand : [];
        for (let h = 0; h < hd.length; h += 1) {
          if (activateHotCards.has(String(hd[h]?.cardId ?? hd[h]?.id ?? ''))) { hot = true; break; }
        }
      }
      if (hot) sc += activateBias + activateHotBias;
      else if (activateBias !== 0) sc += activateBias;
    }
    // （2）表里侦探的形态偏好：虹吸支（攻<血，打脸回血）与疾驰支（攻>血）各自独立计价。
    // 判死局面不加 —— 能斩杀时疾驰才是对的，回血毫无意义。
    if ((siphonBias !== 0 || hasteBias !== 0) && siphonCards && action?.type === 'PLAY_CARD'
      && Math.abs(sc) < ROLLOUT.lethal) {
      const hc = playedCard(state, action);
      const cid = hc ? String(hc.cardId ?? hc.id ?? '') : '';
      if (cid && siphonCards.has(cid)) {
        const pa = Number(hc.attack ?? hc.atk ?? 0) || 0;
        const pl = Number(hc.health ?? hc.life ?? 0) || 0;
        if (pa > 0 && pl > 0) {
          if (pa < pl) sc += siphonBias;
          else if (pa > pl) sc += hasteBias;
        }
      }
    }
    // （3）超进化保留：手里还捏着关键牌、且只剩最后一个超进化点时，抑制把这个点花在
    // 别人身上。`sepRemaining` 是引擎投影（mock-game.js 的 project 里有），不自己推算。
    if (reserveSuperBias !== 0 && reserveSuperCards && action?.type === 'EVOLVE'
      && String(action.mode ?? '') === 'super'
      && (reserveSuperMinTurn <= 0 || (Number(state?.turn) || 0) >= reserveSuperMinTurn)) {
      const left = Number(state?.me?.sepRemaining ?? 0) || 0;
      // 规则 6 第三条「无论留不留，只要能斩杀就不省」：这一手已经是斩杀就不罚。
      const noHold = reserveLethalExempt !== 0 && Math.abs(sc) >= ROLLOUT.lethal;
      // 规则 6 第一条：对手血已经薄（抢得到）就不留，正常打场面。
      const hpThick = reserveSuperHpAt <= 0
        || (Number(state?.opponent?.health ?? 0) || 0) >= reserveSuperHpAt;
      if (!noHold && hpThick && left > 0 && left <= reserveSuperWhenLeft) {
        const hd2 = Array.isArray(state?.me?.hand) ? state.me.hand : [];
        for (let h2 = 0; h2 < hd2.length; h2 += 1) {
          if (reserveSuperCards.has(String(hd2[h2]?.cardId ?? hd2[h2]?.id ?? ''))) {
            sc += reserveSuperBias;
            break;
          }
        }
      }
    }
    // （4）超进化的价值随「一回合攻击次数」放大 + 结构版保留。
    // 与 `superKeyBias` 的区别：那个按卡 id 白名单加分，这个按结构（attacksPerTurn）判断，
    // 不需要预先知道是哪张牌 —— 全卡库只有 6 张卡 attackTimes>1，条件天然稀缺。
    if ((superAtkTimesBias !== 0 || (reserveSuperStructural && reserveSuperBias !== 0))
      && action?.type === 'EVOLVE' && String(action.mode ?? '') === 'super'
      && (reserveSuperMinTurn <= 0 || (Number(state?.turn) || 0) >= reserveSuperMinTurn)) {
      const ai4 = Number(action.attackerIndex ?? action.index ?? 0) || 0;
      const bu4 = Array.isArray(state?.me?.board) ? state.me.board[ai4] : null;
      const per4 = Math.max(1, Number(bu4?.attacksPerTurn ?? bu4?.attackTimes ?? 1) || 1);
      if (superAtkTimesBias !== 0 && per4 > 1) {
        const atk4 = Number(bu4?.atk ?? bu4?.attack ?? 0) || 0;
        sc += superAtkTimesBias * (per4 - 1) * Math.max(1, atk4);
      }
      // 「最后一个点不留残余」的反面：只配给多打随从，否则罚。
      if (reserveSuperStructural && reserveSuperBias !== 0 && per4 <= 1
        && !(reserveLethalExempt !== 0 && Math.abs(sc) >= ROLLOUT.lethal)
        && (reserveSuperHpAt <= 0
          || (Number(state?.opponent?.health ?? 0) || 0) >= reserveSuperHpAt)) {
        const left4 = Number(state?.me?.sepRemaining ?? 0) || 0;
        if (left4 > 0 && left4 <= reserveSuperWhenLeft) sc += reserveSuperBias;
      }
    }
    // 指定卡「该打就打」：叶值看不见 attackTimes 这类关键词，只能在动作层补价。
    if (playBias !== 0 && playBiasCards && action?.type === 'PLAY_CARD') {
      const hc0 = playedCard(state, action);
      const cid0 = hc0 ? String(hc0.cardId ?? hc0.id ?? action.cardId ?? '') : String(action.cardId ?? '');
      if (cid0 && playBiasCards.has(cid0)) sc += playBias;
    }
    if (endTurnBias !== 0 && action?.type === endType) sc += endTurnBias;
    if (endTurnBiasPerAtk !== 0 && action?.type === endType) {
      const ob = Array.isArray(state?.opponent?.board) ? state.opponent.board : [];
      let oppAtk = 0;
      for (let k = 0; k < ob.length; k += 1) oppAtk += Number(ob[k]?.atk ?? ob[k]?.attack ?? 0) || 0;
      if (oppAtk > 0) sc += endTurnBiasPerAtk * oppAtk;
    }
    if (endTurnBiasEarly !== 0 && action?.type === endType
      && (Number(state?.turn) || 0) <= endTurnBiasEarlyTurns) sc += endTurnBiasEarly;
    // 「闲置突进」：收手那一刻还站着没动过的【突进】随从，每个罚一份。
    //
    // 只认突进、不认全部可攻单位，是为了不跟用户那条「如果不需要解场，发芽，妖精也可以
    // 看情况不打」打架：普通随从留着还能下回合打，突进留着就是纯蒸发。
    // 判「能不能动」宁可多判一层（四道门），也不能把「已经打过的」误算成浪费 ——
    // 误罚会把正确行为（该打的已经打了）也压下去。
    if (rushIdlePenalty !== 0 && action?.type === endType) {
      const mbIdle = Array.isArray(state?.me?.board) ? state.me.board : [];
      let idleRush = 0;
      for (let ki = 0; ki < mbIdle.length; ki += 1) {
        const ukIdle = mbIdle[ki];
        if (!ukIdle) continue;
        if ((Number(ukIdle.health) || 0) <= 0) continue;
        if (ukIdle.hasAttackedThisTurn === true || ukIdle.hasAttacked === true) continue;
        if (ukIdle.canAttack === false) continue;
        if (ukIdle.attacksLeft !== undefined && Number(ukIdle.attacksLeft) === 0) continue;
        const kwsIdle = Array.isArray(ukIdle.keywords) ? ukIdle.keywords : [];
        // ⚠ 只认**卡面自带**的「突进」（`keywords`），不用 `grants` 兜底。
        // 快照实测：`grants` 里的 `rush` 是「本回合可攻击」的运行时标记，操量的安纳提玛
        // （卡面 `["入场曲","连击"]`、无突进）在刚落地那一帧也带 `grants:["rush"]`
        // ⇒ 用 grants 判会把它当突进罚，等于逼着把安娜送进交换，正好是用户反复纠正的
        // 「前期无意义卖安娜」。`keywords` 是渲染层解析后的卡面口径
        // （`knowledge/ruleset.js` L106：带 canHitLeader 的 rush 译作「疾驰」，否则「突进」），
        // 发芽组员这类「突进能换掉对手小随从」的单位在这里是干净的。
        // 代价：超进化/进化**临时授予**的突进（走 `tempGrants`）不在 keywords 里，
        // 本项抓不到 —— 那条留给别的旋钮，不在这里用会误伤安娜的判据硬凑。
        if (kwsIdle.includes('突进')) {
          // 卡牌门：非空时只罚点名的单位（见 decl 处注释）。
          if (rushIdlePenaltyCardSet) {
            const cidIdle = String(ukIdle.cardId ?? '');
            if (!rushIdlePenaltyCardSet.has(cidIdle)) continue;
          }
          idleRush += 1;
        }
      }
      if (idleRush > 0) sc -= idleRush * rushIdlePenalty;
    }
    // ─── 回合结束**任意可攻单位**没动（按攻击力罚，`idleAttackPenalty`）───
    //
    // 与上面 `rushIdlePenalty` 的关键差别：那项只认**卡面突进**，而用户 20260101 报的
    // 真正的最大损失是**普通单位**：T8 冰界鹿王超进化成 8/8「可攻」、对面空场，
    // 却一次都没打（`tmp_dump_turns.mjs` 逐帧可见：出鹿王→超进化→森林的奥秘×2→枝叶，
    // 收手时 8/8 仍站场，下回合开场即被解），白丢 8 点伤害。鹿王卡面无突进 ⇒ 老项抓不到。
    //
    // 为什么按**攻击力**而不是按只数：用户口径「打脸1和解1攻在血量分上应该相等」，
    // 8/8 不打和 1/1 不打显然不是同一笔损失，按只数罚等于让大单位免费站桩。
    //
    // 与「发芽、妖精也可以看情况不打」不冲突的保证：攻击**不消耗 PP**，不打只可能是
    // 「打了会亏」——那种局面下叶值已经把出手的候选压低，本项只是把「白白收手」这条路
    // 的价格从 0 抬起来，不强制交换（真正的坏交换仍由叶值裁决）。
    // 默认 0 ⇒ 整块不进，历史行为逐位不变。
    if (idleAttackPenalty !== 0 && action?.type === endType) {
      const mbAtk = Array.isArray(state?.me?.board) ? state.me.board : [];
      let idleAtkSum = 0;
      for (let ka = 0; ka < mbAtk.length; ka += 1) {
        const ua = mbAtk[ka];
        if (!ua) continue;
        const hpA = Number(ua.health) || 0;
        if (hpA <= 0) continue;
        const atkA = Number(ua.attack) || 0;
        if (atkA <= 0) continue;
        if (ua.canAttack === false) continue;
        if (ua.attacksLeft !== undefined && Number(ua.attacksLeft) === 0) continue;
        if (ua.hasAttackedThisTurn === true || ua.hasAttacked === true) continue;
        idleAtkSum += atkA;
      }
      if (idleAtkSum > 0) sc -= idleAtkSum * idleAttackPenalty;
    }
    if (wastePenalty !== 0 && Math.abs(sc) < ROLLOUT.lethal && action?.type === 'PLAY_CARD'
      && isWastePlay(state, action, next, opts)) sc -= wastePenalty;
    // 击杀奖励：本步把目标随从打死 ⇒ 按它的攻击力加分（非线性指示项，见上文说明）。
    // 只在「一步就能打死」时触发；多步合力打死由后续 rollout 步继续累加，不会漏。
    if (killBonus !== 0 && Math.abs(sc) < ROLLOUT.lethal && action?.type === 'ATTACK'
      && action.targetKind === 'UNIT') {
      const aAtk = Number(myBoardRef[Number(action.attackerIndex ?? -1)]?.attack ?? 0) || 0;
      const aHp = Number(myBoardRef[Number(action.attackerIndex ?? -1)]?.health ?? 0) || 0;
      const tHp = Number(foeBoardRef[Number(action.targetIndex ?? -1)]?.health ?? 0) || 0;
      const tAtk = Number(foeBoardRef[Number(action.targetIndex ?? -1)]?.attack ?? 0) || 0;
      // 目标必须当前还活着；攻击力够打死；且自己不会同时被打死（1/1 撞 3/3 是送死，不算解场）。
      if (tHp > 0 && aAtk >= tHp && aHp > tAtk) sc += killBonus * tAtk;
    }
    // 解场分配一致性：与枚举出的最优序列首步对齐 / 背离（仅当该序列真打死了随从）。
    if (planFirst !== null && Math.abs(sc) < ROLLOUT.lethal
      && action?.type === 'ATTACK' && action.targetKind === 'UNIT') {
      const sameAsPlan = Number(action.attackerIndex ?? -1) === Number(planFirst.attackerIndex ?? -2)
        && Number(action.targetIndex ?? -1) === Number(planFirst.targetIndex ?? -2);
      sc += sameAsPlan ? attackPlanBias : -attackPlanBias;
    }
    // (a) 攻击分工 ——「T4 我方 42 不打脸而解场 11」（用户报的第 2 条）。
    //
    // 判据是**分工**，不是**溢出**：第一版按「攻击力 − 目标血量」线性罚，实测
    // −15.0pp（aof2）。原因很清楚——那样会连「唯一能解的随从」一起罚，等于逼着
    // 卡组放着场面不换，直接把血差让给对手。真正白丢的是另一种情形：**另一个攻击力
    // 更小、还没攻击的随从本来就能杀掉它**，此时用大随从去解，丢掉的正是
    // `atkU − alt` 点脸伤。
    if (attackOverflowPenalty !== 0 && Math.abs(sc) < ROLLOUT.lethal
      && action?.type === 'ATTACK' && action.targetKind === 'UNIT') {
      const aiSplit = Number(action.attackerIndex ?? 0) || 0;
      const tiSplit = Number(action.targetIndex ?? 0) || 0;
      const mineSplit = Array.isArray(state?.me?.board) ? state.me.board : [];
      const defSplit = state?.opponent?.board?.[tiSplit];
      const atkSplit = Number(mineSplit[aiSplit]?.atk ?? mineSplit[aiSplit]?.attack ?? 0) || 0;
      const hpSplit = Number(defSplit?.health ?? defSplit?.hp ?? 0) || 0;
      if (hpSplit > 0 && atkSplit > hpSplit) {
        let altSplit = Infinity;
        for (let ks = 0; ks < mineSplit.length; ks += 1) {
          if (ks === aiSplit) continue;
          const uk = mineSplit[ks];
          if (!uk || uk.canAttack === false || uk.hasAttackedThisTurn === true) continue;
          const ak = Number(uk.atk ?? uk.attack ?? 0) || 0;
          if (ak >= hpSplit && ak < altSplit) altSplit = ak;
        }
        // 没有更省的单位能解（`Infinity`）⇒ 不罚：这一手就是唯一解。
        if (Number.isFinite(altSplit) && altSplit < atkSplit) {
          sc -= (atkSplit - altSplit) * attackOverflowPenalty;
        }
      }
    }
    // (a2) 「打不死还撞」惩罚 —— 见 flag 定义处的探针数据（26/26 白送都属此类）。
    // 门控用 `sc < ROLLOUT.lethal * 0.5`（而不是 `Math.abs(sc) < ROLLOUT.lethal`）：
    // rollout 12 步后输局叶值收敛到 −1130~−1160，绝对值**大于** lethal，
    // 旧的写法会把整段跳过 —— 实测 BTP=6 时标准1 的 26 次白送一格没变，就是这个原因。
    // 只有「这一手直接赢」（sc 接近 +lethal）才该豁免。
    // ⚠ 必须自建 board 引用：`myBoardRef` / `foeBoardRef`（L1253-1254）只在
    // `killBonus !== 0` 时才装真数组，否则恒为 `[]`。deck 130 没配 killBonus，
    // 所以第一版读它们时 `dHpBad` 恒为 0、整段永不触发 —— 24 局探针逐位不变即由此而来。
    if (badTradePenalty !== 0 && sc < ROLLOUT.lethal * 0.5
      && action?.type === 'ATTACK' && action.targetKind === 'UNIT') {
      const aiBad = Number(action.attackerIndex ?? -1);
      const tiBad = Number(action.targetIndex ?? -1);
      const uBad = (state?.me?.board ?? [])[aiBad];
      const dBad = (state?.opponent?.board ?? [])[tiBad];
      const aAtkBad = Number(uBad?.atk ?? uBad?.attack ?? 0) || 0;
      const aHpBad = Number(uBad?.hp ?? uBad?.health ?? 0) || 0;
      const dHpBad = Number(dBad?.hp ?? dBad?.health ?? 0) || 0;
      const dAtkBad = Number(dBad?.atk ?? dBad?.attack ?? 0) || 0;
      if (dHpBad > 0 && aAtkBad < dHpBad) {
        // ① 没打掉的血量：这笔伤害完全没转化成「解场」。
        let loss = dHpBad - aAtkBad;
        // ② 自己还会被打死：白搭一个随从，再送对方一次攻击节奏。
        if (aHpBad > 0 && aHpBad <= dAtkBad) loss += aHpBad;
        sc -= loss * badTradePenalty;
      }
    }
    // (a3) 目标威胁度（`threatTargetBias`）—— 用户 T5/T7 口径，见常量处说明。
    //
    // 只对「出牌时选敌方随从」生效：那是入场曲破坏 / 减血的目标槽（赛德斯、安纳提玛）。
    // 攻击目标不在这里处理，因为「打随从还是打脸」是另一个决策，由 (a5) 负责。
    if (threatTargetBias !== 0 && Math.abs(sc) < ROLLOUT.lethal
      && action?.type === 'PLAY_CARD'
      && Number.isFinite(Number(action.targetIndex))
      && String(action.targetZone ?? '') !== 'own') {
      sc += threatTargetBias * (threatOfFoe(state, action.targetIndex) - 1);
    }
    // (a4) 「打了也打不动」（`futileBarrierPenalty`）—— 用户 T3 口径，见常量处说明。
    // 屏障完全抵消一次伤害 ⇒ 目标带屏障时这一手必然杀不掉，也打不掉任何血量。
    if (futileBarrierPenalty !== 0 && sc < ROLLOUT.lethal * 0.5
      && action?.type === 'ATTACK' && action.targetKind === 'UNIT') {
      const dBarr = (state?.opponent?.board ?? [])[Number(action.targetIndex)];
      const grantsBarr = Array.isArray(dBarr?.grants) ? dBarr.grants : [];
      const kwBarr = Array.isArray(dBarr?.keywords) ? dBarr.keywords : [];
      if (grantsBarr.includes('barrier') || kwBarr.includes('屏障')) sc -= futileBarrierPenalty;
    }
    // (a5) 「必须解场」（`mustClearBias`）—— 用户 T7 口径，见常量处说明。
    //
    // 濒死（敌方现有场攻 ≥ 我方血量）时：打脸付代价，解敌方随从按威胁度相对占优。
    // 解场那一侧按 `threatOfFoe − 1` 加权，避免「随便撞一个最不危险的」也算解场。
    if (mustClearBias !== 0 && sc < ROLLOUT.lethal * 0.5 && action?.type === 'ATTACK') {
      const myHpMc = Number(state?.me?.health ?? 0) || 0;
      const foeBdMc = Array.isArray(state?.opponent?.board) ? state.opponent.board : [];
      let foeAtkMc = 0;
      for (let km = 0; km < foeBdMc.length; km += 1) {
        const um = foeBdMc[km];
        if (!um) continue;
        if ((Number(um.health ?? um.hp ?? 0) || 0) <= 0) continue;
        foeAtkMc += Number(um.attack ?? um.atk ?? 0) || 0;
      }
      if (myHpMc > 0 && foeAtkMc >= myHpMc) {
        if (action.targetKind === 'LEADER') sc -= mustClearBias;
        else if (action.targetKind === 'UNIT') {
          sc += mustClearBias * (threatOfFoe(state, action.targetIndex) - 1) * 0.5;
        }
      }
    }
    // (b) 连击抽牌法术：现在打少抽几张，罚「本回合还能再堆的连击数」。
    //
    // 豁免条件为什么是 `sc < ROLLOUT.lethal * 0.5` 而不是 `Math.abs(sc) < ROLLOUT.lethal`：
    // rollout 12 步后大多数候选都收敛到**同一个**终局叶值——输局约 −1130~−1160，
    // 其绝对值**大于** lethal，于是旧的 `Math.abs(sc) < lethal` 把整段 gate 全跳过了。
    // 这就是 `comboZeroSkip`(默认开) 一直没生效、48 seed 里任何连击 gate 都是 0 变化的原因。
    // 只有「这一手直接赢」（sc 接近 +lethal）才该豁免；输局、平局都该受 gate 约束。
    if ((comboDrawWaitPenalty !== 0 || comboZeroSkip || comboDrawMinCombo > 0 || comboGateDrawWait !== 0
      || comboBlankPenalty !== 0)
      && sc < ROLLOUT.lethal * 0.5
      && action?.type === 'PLAY_CARD') {
      const hcDraw = playedCard(state, action);
      const onPlayDraw = effectsOf(hcDraw)?.onPlay?.draw;
      const comboSpec = Array.isArray(onPlayDraw)
        && onPlayDraw.some((d) => d && d.countSpec
          && String(d.countSpec.counter ?? d.countSpec.ref ?? '') === 'combo');
      if (comboSpec) {
        const comboNow = Number(state?.me?.counters?.combo ?? 0) || 0;
        // 【连击】口径：**含这张牌自身**。裸出 = 1 连击。
        //   · 引擎侧一致：`bumpCounters('PLAY_CARD')` 排在入场曲结算之前
        //     （mock-game.js `hand.splice` 之后那块），所以抽牌结算读到的是含本卡的值。
        //   · 所以 `comboNow` 是**打出前**的张数，打完变成 `comboNow + 1`。
        // `comboDrawMinCombo` = 打完至少要有的连击数 N ⇒ 打出前需要 comboNow >= N−1。
        // 例：优雅的虫风花 3 费抽 X 张，要抽到 3 张才值这个费 ⇒ N=3 ⇒ 打出前要 ≥2 张。
        const needBefore = Math.max(0, comboDrawMinCombo - 1);
        if (comboZeroSkip && comboNow <= 0) {
          // 旧口径（保持原样，基线就是按这个测的）：连击 0 ⇒ 抽 0 张。
          sc -= ROLLOUT.lethal * 0.9;
        } else if (comboDrawMinCombo > 0 && comboNow < needBefore) {
          // 抽得太少＝白扔费。这里必须**绝对剔除**，不能像上面那样只减 0.9·lethal：
          // 实测减 900 时，−26 的虫风花变成 −926，仍高于同一步里 −1100 量级的其它候选，
          // 结果照样被选中（48 seed 里 N=3 完全没改变行为）。终局输的叶值在 −1000~−1200
          // 量级，所以任何「减法」都可能压不住，直接置地板值。
          // 安全性：`Math.abs(sc) < ROLLOUT.lethal` 已把斩杀手排除在外，且 END_TURN
          // 不进这段，所以永远存在合法候选被选中。
          sc = -1e9;
        } else if (comboDrawWaitPenalty !== 0) {
          const ppLeft = (Number(state?.me?.resource ?? 0) || 0)
            - (Number(hcDraw?.cost ?? 0) || 0);
          if (ppLeft > 0) {
            const hiDraw = Number(action.handIndex ?? -1);
            const handDraw = Array.isArray(state?.me?.hand) ? state.me.hand : [];
            let playable = 0;
            for (let jd = 0; jd < handDraw.length; jd += 1) {
              if (jd === hiDraw) continue;
              if ((Number(handDraw[jd]?.cost ?? 0) || 0) <= ppLeft) playable += 1;
            }
            // 每张牌至少吃掉 1 点 PP（0 费牌例外，所以用 playable 与 ppLeft 取小兜底）。
            const gapDraw = Math.min(playable, ppLeft);
            if (gapDraw > 0) sc -= gapDraw * comboDrawWaitPenalty;
          }
        }
      }
      // (b0'') 卡面「连击N」门槛过牌：门槛没到，这一手的抽牌段白扔。
      // 外层门必须同时认 `comboBlankPenalty`，否则只开后者时整块不执行。
      if (comboGateDrawWait !== 0 || comboBlankPenalty !== 0) {
        const gateInfoDraw = comboDrawGateInfoOf(hcDraw);
        const gateMinDraw = gateInfoDraw?.min ?? null;
        if (gateMinDraw != null) {
          // 分档口径（用户：抽1可以卖、抽2尽量触发）：默认等权 ×1 ⇒ 与已采用的基线逐位一致。
          const drawCountDraw = Math.max(1, Number(gateInfoDraw.count) || 1);
          const drawWeight = comboGateDrawWaitPerDraw !== 0 ? drawCountDraw : 1;
          // 抽 1 张的牌不罚：白打只亏 1 张，而 1 费牌本身是很好的垫连击料，堵住它反而伤节奏。
          const skipThis = comboGateDrawWaitSkip1 !== 0 && drawCountDraw < 2;
          if (!skipThis) {
            const comboPre = Number(state?.me?.counters?.combo ?? 0) || 0;
            // 【连击】含本卡自身 ⇒ 打出后是 comboPre+1（引擎侧 gatePasses 读的正是这个值，
            // 因为 bumpCounters 排在入场曲结算之前）。缺口还要再垫几张。
            const missDraw = gateMinDraw - comboPre - 1;
            if (missDraw > 0) {
              // 可行性按 PP 预算判（见 (b1) 里那段「按张数判会恒真」的教训）。
              const ppNow = Number(state?.me?.resource ?? 0) || 0;
              const hiNow = Number(action.handIndex ?? -1);
              const handNow = Array.isArray(state?.me?.hand) ? state.me.hand : [];
              const costsNow = [];
              for (let jn = 0; jn < handNow.length; jn += 1) {
                if (jn === hiNow) continue;
                const cn = Number(handNow[jn]?.cost ?? 0) || 0;
                if (cn >= 0 && cn <= ppNow) costsNow.push(cn);
              }
              costsNow.sort((a, b) => a - b);
              let spentNow = Number(hcDraw?.cost ?? 0) || 0;
              let fillNow = 0;
              for (let kn = 0; kn < costsNow.length; kn += 1) {
                if (spentNow + costsNow[kn] > ppNow) break;
                spentNow += costsNow[kn];
                fillNow += 1;
              }
              if (fillNow >= missDraw) sc -= comboGateDrawWait * drawWeight;
              // 补不上缺口 ⇒ 打出去就是纯亏（白板 + 烧掉一张连击子弹），按同一档权重罚。
              else if (comboBlankPenalty !== 0) sc -= comboBlankPenalty * drawWeight;
            }
          }
        }
      }
      // (b0'''b) 无安娜纹章时烧「森林的奥秘」垫连击 = 净零（见 decl 处注释）。
      // 豁免与 (b) 同一条斩杀手豁免；只在打完仍凑不到连击 3 时罚。
      if (bulletNoAnaEmbSet && sc < ROLLOUT.lethal * 0.5 && action?.type === 'PLAY_CARD') {
        const hcBul = playedCard(state, action);
        const cidBul = String(hcBul?.id ?? hcBul?.cardId ?? '');
        if (bulletNoAnaEmbSet.has(cidBul)) {
          const anaEmbBul = anathemaEmblemState(state, anathemaCards, anathemaMaxTrig || 3);
          const anaCntBul = Number(anaEmbBul?.count ?? 0) || 0;
          if (anaCntBul === 0) {
            const comboPreBul = Number(state?.me?.counters?.combo ?? 0) || 0;
            // 【连击】含本卡自身 ⇒ 打完是 comboPreBul + 1。溢出连击 3 才是纯浪费。
            if (comboPreBul + 1 > 3) sc -= bulletNoAnaEmbPenalty;
          }
        }
      }
      // (b0''b) 卡面「连击N」门槛**伤害**段：门槛没到，这一手的伤害段白扔（曲千代全场 4 伤）。
      // 判据、豁免与 (b0'') 逐条对齐；`gateDmgWait` 默认 0 ⇒ 逐位不变。
      if (gateDmgWait !== 0) {
        const gateInfoDmg = comboDmgGateInfoOf(hcDraw);
        const gateMinDmg = gateInfoDmg?.min ?? null;
        if (gateMinDmg != null) {
          const comboPreDmg = Number(state?.me?.counters?.combo ?? 0) || 0;
          const missDmg = gateMinDmg - comboPreDmg - 1;
          if (missDmg > 0) {
            const ppDmg = Number(state?.me?.resource ?? 0) || 0;
            const hiDmg = Number(action.handIndex ?? -1);
            const handDmg = Array.isArray(state?.me?.hand) ? state.me.hand : [];
            const costsDmg = [];
            for (let jd2 = 0; jd2 < handDmg.length; jd2 += 1) {
              if (jd2 === hiDmg) continue;
              const cd2 = Number(handDmg[jd2]?.cost ?? 0) || 0;
              if (cd2 >= 0 && cd2 <= ppDmg) costsDmg.push(cd2);
            }
            costsDmg.sort((a, b) => a - b);
            let spentDmg = Number(hcDraw?.cost ?? 0) || 0;
            let fillDmg = 0;
            for (let kd = 0; kd < costsDmg.length; kd += 1) {
              if (spentDmg + costsDmg[kd] > ppDmg) break;
              spentDmg += costsDmg[kd];
              fillDmg += 1;
            }
            if (fillDmg >= missDmg) sc -= gateDmgWait;
          }
        }
      }
    }
    // (c) 抽牌溢出防护 + (b0''c) 正向垫连击。这两条**不能**塞进上面那个大 gate 块里：
    // 那块的外层条件是 `comboDrawWaitPenalty/comboZeroSkip/comboDrawMinCombo/comboGateDrawWait`
    // 任一非零，单独打开 overflowGuard 或 comboPrepBias 时根本不会进入。
    if (sc < ROLLOUT.lethal * 0.5 && action?.type === 'PLAY_CARD') {
      const hcAny = playedCard(state, action);
      // --- (c) 溢出防护：手牌上限读 ruleset，缺省 9 ---
      if (overflowGuard !== 0) {
        const drawSeg = effectsOf(hcAny)?.onPlay?.draw;
        if (Array.isArray(drawSeg) && drawSeg.length) {
          const comboOv = Number(state?.me?.counters?.combo ?? 0) || 0;
          let drawN = 0;
          for (let od = 0; od < drawSeg.length; od += 1) {
            const seg = drawSeg[od];
            if (!seg) continue;
            const gOv = seg.gate;
            // 门槛没到 ⇒ 这段根本不抽，不算进溢出。
            if (gOv && String(gOv.src ?? '') === 'counter'
              && String(gOv.key ?? '') === 'combo'
              && comboOv + 1 < (Number(gOv.min) || 0)) continue;
            drawN += Number(seg.count) || 0;
          }
          if (drawN > 0) {
            const hmaxOv = Number(opts.handMax ?? 9) || 9;
            const handOv = Array.isArray(state?.me?.hand) ? state.me.hand.length : 0;
            // 打出这张牌本身占掉 1 张，先出后抽。
            const overflowN = Math.max(0, Math.max(0, handOv - 1) + drawN - hmaxOv);
            if (overflowN > 0) sc -= overflowN * overflowGuard;
          }
        }
      }
      // --- (b0''c) 正向垫连击：本手是便宜的非 payoff 牌，且垫完下一手 payoff 就能兑现 ---
      if (comboPrepBias !== 0) {
        const cidAny = String(hcAny?.cardId ?? hcAny?.id ?? action.cardId ?? '');
        const selfGate = comboDmgGateInfoOf(hcAny) || comboDrawGateInfoOf(hcAny);
        const ppPrep = Number(state?.me?.resource ?? 0) || 0;
        const hiPrep = Number(action.handIndex ?? -1);
        const comboPrep = Number(state?.me?.counters?.combo ?? 0) || 0;
        const handPrep = Array.isArray(state?.me?.hand) ? state.me.hand : [];
        if (cidAny && !selfGate) {
          const costPrep = Number(hcAny?.cost ?? 0) || 0;
          // 本手打完 ⇒ comboPrep+1；payoff 紧随其后打出算第 comboPrep+2 张。
          let bestGap = 99;
          for (let jp = 0; jp < handPrep.length; jp += 1) {
            if (jp === hiPrep) continue;
            const hp2 = handPrep[jp];
            if (!hp2) continue;
            const info = comboDmgGateInfoOf(hp2) || comboDrawGateInfoOf(hp2);
            if (!info) continue;
            const gmin = Number(info.min) || 0;
            if (gmin <= 0) continue;
            const costPayoff = Number(hp2?.cost ?? 0) || 0;
            // PP 必须够：本手 + payoff。
            if (costPrep + costPayoff > ppPrep) continue;
            const gap = gmin - (comboPrep + 2);
            if (gap < bestGap) bestGap = gap;
          }
          // gap<=0：本手垫完，payoff 立刻兑现 ⇒ 满额奖励。
          // gap==1：还差一张，本手是必要的一步 ⇒ 半额（避免把「差两张」的幻觉也奖励了）。
          if (bestGap <= 0) sc += comboPrepBias;
          else if (bestGap === 1) sc += comboPrepBias * 0.5;
        } else if (selfGate) {
          // ── 自己就是 payoff，而且现在打出去连击不够 ──
          //
          // 第一版在这里直接 `continue`（只奖励垫子），结果曲千代**永远**学不会先垫：
          // 它自己带 gate，被 skip 掉，于是「t9 手9 PP6 连击1 直接打曲千代」这类白打
          // 完全不受约束 —— 探针里曲千代触发率 48% 卡住不动就是这个原因。
          // 【连击】含这张牌自身，所以打出后连击 = comboPrep + 1，还差 `need` 张。
          const gminNeed = Number(selfGate.min) || 0;
          const need = gminNeed - (comboPrep + 1);
          if (gminNeed > 0 && need > 0) {
            // 手里（排除自己）还有没有足够便宜的牌能在本回合补齐？
            const costSelf = Number(hcAny?.cost ?? 0) || 0;
            const leftPp = ppPrep - costSelf;
            const cheap = [];
            for (let jq = 0; jq < handPrep.length; jq += 1) {
              if (jq === hiPrep) continue;
              const hq = handPrep[jq];
              if (!hq) continue;
              cheap.push(Number(hq?.cost ?? 0) || 0);
            }
            cheap.sort((a, b) => a - b);
            const enough = cheap.length >= need
              && cheap.slice(0, need).reduce((a, b) => a + b, 0) <= leftPp;
            // 能补齐却现在就打 ⇒ 罚（劝它先垫）。补不齐 ⇒ 一手解场，不罚。
            if (enough) sc -= comboPrepBias * 0.5;
          }
        }
      }
    }
    // (b1) 连击窗口调度：自带 combo gate 的牌，晚打（cb >= min）加分、打早扣分。
    // 门控与说明见上方 flag 定义处。`Math.abs(sc) < ROLLOUT.lethal` ⇒ 能斩杀时豁免，
    // 否则「先垫两张再打 payoff」的洁癖会挡掉制胜手。
    if ((comboWindowBias !== 0 || comboWindowMissBias !== 0)
      && Math.abs(sc) < ROLLOUT.lethal && action?.type === 'PLAY_CARD') {
      const hcWin = playedCard(state, action);
      const winMin = comboGateMinOf(hcWin);
      if (winMin != null) {
        const cbWin = Number(state?.me?.counters?.combo ?? 0) || 0;
        // 【连击】**含这张牌自身** —— 引擎里 `bumpCounters(..., 'PLAY_CARD', ...)` 排在
        // 入场曲结算之前（mock-game.js），所以下面 gatePasses 读到的是「打出前 + 1」。
        // 因此这里判定达标必须写 `cbWin + 1`。旧代码只写 `cbWin`，等于要求先垫够 N 张
        // 才认达标（差一档），是 `comboWindow` 系列一直偏保守的隐藏原因之一。
        // 该分支默认 0（关），所以这个差一从未影响过基线。
        if (cbWin + 1 >= winMin) {
          sc += comboWindowBias;
        } else if (comboWindowMissBias !== 0) {
          // 「还补得上」的判据必须按**费用预算**，不能按张数。
          //
          // 第一版按张数（手上付得起的牌数 >= 缺口）判，360 局实测从 70.71 砸到 33.04，
          // 且对剂量完全不敏感（m30/m60/m100 都是 33 上下）—— 因为手上永远有 4~5 张牌、
          // 缺口永远只有 1~3，判据恒真，等于**对每一次「combo 未达标时出牌」都罚**。
          // payoff 卡本身就是 1~2 费的主力垫脚，罚它 = 连垫脚都不许出，引擎退化到不出牌。
          //
          // 正确的可行性判据：把这副牌「本牌费用 + 缺口张数的垫脚费用」一次付清还需要
          // 多少 PP。付不起 ⇒ 这个窗口物理上开不了，「打早」不是错误，不罚。
          const ppWin = Number(state?.me?.resource ?? 0) || 0;
          const hiWin = Number(action.handIndex ?? -1);
          const handWin = Array.isArray(state?.me?.hand) ? state.me.hand : [];
          const costsWin = [];
          for (let jw = 0; jw < handWin.length; jw += 1) {
            if (jw === hiWin) continue;
            const cw = Number(handWin[jw]?.cost ?? 0) || 0;
            if (cw >= 0 && cw <= ppWin) costsWin.push(cw);
          }
          costsWin.sort((a, b) => a - b);
          let spentWin = Number(hcWin?.cost ?? 0) || 0;
          let fillWin = 0;
          for (let kw = 0; kw < costsWin.length; kw += 1) {
            if (spentWin + costsWin[kw] > ppWin) break;
            spentWin += costsWin[kw];
            fillWin += 1;
          }
          // 缺口减 1：本卡自己也算 1 点连击（见 L805 注）。
          if (fillWin >= winMin - cbWin - 1) sc -= comboWindowMissBias;
        }
      }
    }
    // (c) 超进化授纹章的随从优先超进化（纹章已拿过就不再加价）。
    if (emblemSuperEvoBias !== 0 && action?.type === 'EVOLVE'
      && String(action.mode ?? '') === 'super') {
      const aiEmb = Number(action.attackerIndex ?? action.index ?? 0) || 0;
      const buEmb = Array.isArray(state?.me?.board) ? state.me.board[aiEmb] : null;
      const gains = buEmb ? effectsOf(buEmb)?.onSuperEvolve?.emblemGain : null;
      if (Array.isArray(gains) && gains.length > 0) {
        const mine = Array.isArray(state?.me?.emblems) ? state.me.emblems : [];
        const dup = gains.every((g) => {
          const nm = String(g?.name ?? '');
          return nm !== '' && mine.some((e) => String(e?.name ?? '') === nm);
        });
        if (!dup) sc += emblemSuperEvoBias;
      }
    }
    // 【Request-C】门控感知的两步排序（默认关 ⇒ 逐位不变）。
    //
    // 病灶：「先铺土之印（当场 Φ 几乎不变）→ 再打土之秘术」这类**两步组合**，
    // 第一步的单步叶值看不出价值，被 END_TURN 压掉——与 `wastePenalty` 注释里描述的
    // 是同一个结构缺陷，只是方向相反：那边的空过要罚，这边的铺垫要抬。
    //
    // 做法：若这一步**打开了原本不存在的可选动作**（规则级判据 = `after1` 上能枚举出、
    // 原局面上枚举不到的动作签名），就把叶值提升为「再走那一步之后的局面 Φ」，即两步
    // 前瞻，并**取 max**。两者同量纲（都是回合末局面的 Φ − 对手反击下界），所以 max
    // 只会在「续打那一步确实更好」时生效，不会凭空加分。
    //
    // 判据只认「可枚举集合变大」这一可观测事实：不认卡名、不认门槛字段、不做任何
    // Φ 比较来判定是不是开门。所以土之印 / 魔力增幅 / EP / 召唤出新合法目标
    // 一视同仁。代价是对每个候选多一次 `enumerateActions`，只在开关打开时付。
    if (twoPlyUnlock && Math.abs(sc) < ROLLOUT.lethal && next && next !== state
      && action?.type !== endType) {
      TWO_PLY_STATS.eligible += 1;
      let afterActs = null;
      try {
        afterActs = enumerateActions(next, ruleset);
      } catch {
        afterActs = null;
      }
      if (Array.isArray(afterActs) && afterActs.length > 0) {
        const fresh = afterActs.filter((a2) => a2?.type !== endType && !baseSigs.has(actionSigOf(a2)));
        if (fresh.length > 0) {
          TWO_PLY_STATS.unlocked += 1;
          let best2 = -Infinity;
          for (const a2 of fresh) {
            let nx2;
            try {
              nx2 = applyActionLocally(next, a2, ruleset);
            } catch {
              continue;
            }
            if (!nx2) continue;
            let s2 = ensembleValue(nx2, opts);
            if (Math.abs(s2) < ROLLOUT.lethal) {
              const sw2 = opponentSwing(nx2);
              s2 = sw2.lethal ? s2 - ROLLOUT.lethal : s2 - sw2.gain * threatWeight;
            }
            if (s2 > best2) best2 = s2;
          }
          if (best2 > sc) {
            sc = best2;
            TWO_PLY_STATS.improved += 1;
          }
        }
      }
    }
    scores[i] = sc;
  }

  // ─── P3 收尾：差距门控 ───
  // 到这一步 `scores[i]` 是**纯 Φ**（含全部动作层 bias）的完整排序。
  // 只有当 Φ 自己分不清前两名时，才把 λ·V 的差额补给前 `mixTopK` 个候选。
  if (mixGating) {
    let b1 = -Infinity;
    let b2 = -Infinity;
    for (let i = 0; i < scores.length; i += 1) {
      const v = scores[i];
      if (!Number.isFinite(v)) continue;
      if (v > b1) { b2 = b1; b1 = v; } else if (v > b2) { b2 = v; }
    }
    // 只有一个候选（或全是非有限值）⇒ 没有「差距」可言，也不值得为它咨询 V。
    if (Number.isFinite(b2) && Number.isFinite(b1)) {
      // 采样分差分布：门控的 τ 该取多少，只能靠这张分布定，不能靠猜。
      if (MIX_GATE_STATS.gaps.length < 400) MIX_GATE_STATS.gaps.push(b1 - b2);
    }
    if (Number.isFinite(b2) && b1 - b2 < mixGate) {
      let consulted = 0;
      // **必须对全部候选补差额**，不能只补 top-K。
      // 首次实现只补前 K 个，结果把「纯 Φ 分」和「纯 Φ+λV」两种量纲混在一个数组里比较：
      // λV 为负的候选补完后反而掉到未补分的候选之下，排序被系统性扭曲（实测 78.69→12.50）。
      // V 本身只是 32 维点积，比 12 步 rollout 便宜两三个数量级，全量补没有成本问题。
      for (let i = 0; i < scores.length; i += 1) {
        if (!Number.isFinite(scores[i])) continue;
        const leaf = gateLeaves[i];
        if (!leaf || gateSkip[i]) continue;
        let mixed;
        let pure;
        try {
          mixed = Number(opts.valueFn(leaf));
          pure = Number(valueFnPure(leaf));
        } catch {
          continue; // 估值器异常就保持纯 Φ 分，不抛穿整条决策
        }
        if (!Number.isFinite(mixed) || !Number.isFinite(pure)) continue;
        // 只补差额：动作层 bias、威胁折扣、空过税等都在纯 Φ 分里，不能重复计。
        scores[i] += mixed - pure;
        consulted += 1;
      }
      MIX_GATE_STATS.gated += 1;
      MIX_GATE_STATS.consulted += consulted;
    } else {
      MIX_GATE_STATS.skipped += 1;
    }
    MIX_GATE_STATS.points += 1;
  }

  // ─── 同分候选：**不做**次级排序（已实测否决）───
  // 观测到的事实：12 步 rollout 的叶值对本回合「具体先打哪张牌」常常完全不敏感，
  // 42.8% 的决策步 top1 与 top2 浮点严格相等，同一回合内甚至连续多步全同分。
  // 这看起来像缺陷——但试图修复它的做法（对同分组按「走这一步之后的局面值」排序）
  // 在 48 seed 配对上把胜率从 77.23 打到 73.39（−3.84pp，SE 0.73，5.3 个标准误）。
  //
  // 为什么修反而更差：一步之后的 valueFn 是**短视**的，而 12 步 rollout 的叶值虽然
  // 收敛到同一个数，却包含了「这回合还能继续出牌」的潜力。用一步值去挑，等于系统性
  // 偏好「立刻看起来好」的动作（例如先卖高费、先打脸），把本回合的资源节奏打乱。
  // 也就是说：在这些局面上，**候选枚举顺序本身就比一步值更像对的**。
  //
  // 因此这里刻意留空。要动「同分」这件事，必须先找到能表达「本回合剩余潜力」的
  // 次级键，而不是拿一步局面顶上。

  // ─── 塞牌优先序（组内相对降分，见 `applyMoelReturnTiers`）───
  // 放在同分处理**之后**：它不依赖次级排序，而是靠 tier 直接改组内相对分数。
  if (moelReturnTierPenalty > 0) {
    try {
      applyMoelReturnTiers(state, actions, scores, {
        penalty: moelReturnTierPenalty,
        gap: moelReturnHighCostGap,
        skipBuffed: moelReturnSkipBuffed !== false,
        cardTiers: moelReturnTierCards,
        neverCards: moelReturnNeverCards,
        forceCards: moelReturnForceCards,
        forceUnbuffedCards: moelReturnForceUnbuffedCards,
        forceMaxTurn: moelReturnForceMaxTurn,
        untilEvolve: moelReturnTierUntilEvolve !== false,
        ruleset,
        maxTurn: moelReturnPreferMaxTurn,
        maxOppBoard: moelReturnPreferMaxOppBoard,
        keywords: moelReturnPreferKeywords,
      });
    } catch {
      // 优先序只是启发式；任何形状异常都退化为原分数，不能拖垮决策。
    }
  }

  return { actions, scores, nexts, depths };
}

/**
 * 终局估值。`opts.tables` 给出多张权重表时对这些表取平均（估值集成），否则等价于
 * `positionValue(state, opts)`。
 *
 * 为什么「集成」可能有用而「策略混合」没用：对手固定时，混合策略的收益不可能超过
 * 池内最好的纯策略（博弈论事实，混合只对会适应的对手有优势）。但**估值**噪声能靠
 * 平均压低——多张表对同一个终局面给出的分歧是噪声，平均后方差更小，单步排序更稳。
 *
 * 前提是各表之间真的存在分歧。只差一个旋钮的两张表在绝大多数局面上排序一致，
 * 平均后几乎不变，别指望它涨分。
 */
function ensembleValue(state, opts) {
  // 外部估值器（R3：学到的 V(PhiVec)）。给了就完全接管，不再读权重表——
  // 混用两种尺度没有意义，±lethal 的判定要靠 valueFn 自己保证同尺度。
  if (typeof opts.valueFn === 'function') return Number(opts.valueFn(state));
  const tables = opts.tables;
  if (!Array.isArray(tables) || tables.length === 0) return positionValue(state, opts);
  if (tables.length === 1) return positionValue(state, { ...opts, weights: tables[0] });
  const kw = opts.keywords;
  let sum = 0;
  for (let i = 0; i < tables.length; i += 1) sum += positionValue(state, { weights: tables[i], keywords: kw });
  return sum / tables.length;
}

/**
 * 一张法术的卡面自己换资源的措辞（抽牌/检索/回收）。这类牌即使 Φ 上暂时没有差分，
 * 换来的也是资源，不是空过 —— 用户口径里的「刷空气」专指什么也没换来的那种。
 *
 * 为什么必须按卡面判、不能看浅模拟后的手牌数：浅模拟**故意不落抽到的卡**
 * （见 core/legality.js 的 simDraw）——它看不到牌库内容，也不知道抽到什么，
 * 所以 `after.me.hand` 对抽牌法术只会少一张。靠手牌数判会把所有抽牌法术误伤成空过。
 */
const RESOURCE_TEXT = /抽取|加入手牌|加入自己的手牌|从牌组|从牌库|洗回/;

/**
 * 这一步打出的牌，在打出前的手牌里是什么类型（`'spell'` / `'follower'` / `'amulet'`）。
 * 手牌投影上带 `type` 字段（见 mock-game.js 的 toHandCard），直接读，不回卡库。
 */
function playedCardType(state, action) {
  const hand = Array.isArray(state?.me?.hand) ? state.me.hand : [];
  const hc = hand[Number(action?.handIndex)] ?? null;
  return hc?.type ?? null;
}

/** 打出前的手牌里，被打出的那一张（拿不到就 null）。 */
function playedCard(state, action) {
  const hand = Array.isArray(state?.me?.hand) ? state.me.hand : [];
  return hand[Number(action?.handIndex)] ?? null;
}

/**
 * 一张卡自带的**连击门槛**（`{src:'counter', key:'combo', min:N}` 里最小的一档），
 * 没有就返回 `null`。卡效果是静态的，按 id 缓存。
 *
 * 用途见 `comboWindowBias` 的说明：只有自带 combo gate 的牌才存在「打早了浪费 payoff」
 * 这个损失，垫脚牌（妖精/根差/鹿王…）不受影响。
 */
const COMBO_GATE_MIN_CACHE = new Map();
function comboGateMinOf(card) {
  const id = String(card?.cardId ?? card?.id ?? '');
  if (id === '') return null;
  if (COMBO_GATE_MIN_CACHE.has(id)) return COMBO_GATE_MIN_CACHE.get(id);
  const mins = [];
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) { for (const x of o) walk(x); return; }
    if (o.src === 'counter' && String(o.key ?? '') === 'combo' && Number.isFinite(Number(o.min))) {
      mins.push(Number(o.min));
    }
    const vals = Object.values(o);
    for (let i = 0; i < vals.length; i += 1) walk(vals[i]);
  };
  walk(effectsOf(card) ?? {});
  const out = mins.length ? Math.min(...mins) : null;
  COMBO_GATE_MIN_CACHE.set(id, out);
  return out;
}

/**
 * 一张卡的**入场曲抽牌**是否被【连击_N】门槛挡住时，那档 N（多档取最小）。没有就 `null`。
 *
 * 与 `comboGateMinOf` 的分工：那个扫整张卡（连「疾驰」「4 伤」等非抽牌段都算），
 * 用在 `comboGateDrawWait` 上会误罚 緑風のレイピア使い（疾驰门槛）、曲千代（伤害门槛），
 * 那两张的 combo 门槛跟「白抽」无关。这里只认 `onPlay.draw[*].gate`。
 *
 * deck130 命中两张：発芽の組員（抽 1，N=3）、枝葉の舎弟頭（抽 2，N=3）。
 */
const COMBO_DRAW_GATE_INFO_CACHE = new Map();
/**
 * 同 `comboDrawGateMinOf`，但同时给出那一档**抽几张**。
 *
 * 为什么要张数：用户口径「抽1可以卖，抽2尽量触发」。発芽の組員 抽 1 张，白打只亏 1 张牌、
 * 且 1 费本身就是很好的垫连击料；枝葉の舎弟頭 抽 2 张，白打一次亏 2 张。
 * 同罚会让 bot 在两者之间无差别地取舍 —— 实测 24 局白打率 44.8%(抽1) vs 42.9%(抽2)，
 * 完全没有区分度。按张数加权后，抽 2 的「等待价值」自然高于抽 1。
 *
 * 返回 `{ min, count }`；没有连击门槛过牌就 `null`。
 */
function comboDrawGateInfoOf(card) {
  const id = String(card?.cardId ?? card?.id ?? '');
  if (id === '') return null;
  if (COMBO_DRAW_GATE_INFO_CACHE.has(id)) return COMBO_DRAW_GATE_INFO_CACHE.get(id);
  const arr = effectsOf(card)?.onPlay?.draw;
  let out = null;
  if (Array.isArray(arr)) {
    for (const d of arr) {
      const g = d?.gate;
      if (!g || String(g.src ?? '') !== 'counter' || String(g.key ?? '') !== 'combo') continue;
      const min = Number(g.min);
      if (!Number.isFinite(min) || min <= 0) continue;
      const count = Number(d.count) || 0;
      // 多档时取「最容易达标」的那档（min 最小）；同 min 取抽得多的那档。
      if (out == null || min < out.min || (min === out.min && count > out.count)) out = { min, count };
    }
  }
  COMBO_DRAW_GATE_INFO_CACHE.set(id, out);
  return out;
}

const COMBO_DRAW_GATE_MIN_CACHE = new Map();
function comboDrawGateMinOf(card) {
  const id = String(card?.cardId ?? card?.id ?? '');
  if (id === '') return null;
  if (COMBO_DRAW_GATE_MIN_CACHE.has(id)) return COMBO_DRAW_GATE_MIN_CACHE.get(id);
  const out = comboDrawGateInfoOf(card)?.min ?? null;
  COMBO_DRAW_GATE_MIN_CACHE.set(id, out);
  return out;
}

const COMBO_DMG_GATE_INFO_CACHE = new Map();
/**
 * `onPlay.damage` 里带「连击N」门槛的那一段 ⇒ `{ min, amount, to }`；没有就 `null`。
 *
 * 与 `comboDrawGateInfoOf` 同构，但读的是**伤害**段。deck130 命中一张：
 * 曲千代（`to:'enemyFollowerAll', amount:4, min:3`）—— 连击不够时这段白扔。
 * 多段时取「最容易达标」的那档（min 最小），并记下该段的伤害量与目标。
 */
function comboDmgGateInfoOf(card) {
  const id = String(card?.cardId ?? card?.id ?? '');
  if (id === '') return null;
  if (COMBO_DMG_GATE_INFO_CACHE.has(id)) return COMBO_DMG_GATE_INFO_CACHE.get(id);
  const arr = effectsOf(card)?.onPlay?.damage;
  let out = null;
  if (Array.isArray(arr)) {
    for (const d of arr) {
      const g = d?.gate;
      if (!g || String(g.src ?? '') !== 'counter' || String(g.key ?? '') !== 'combo') continue;
      const min = Number(g.min);
      if (!Number.isFinite(min) || min <= 0) continue;
      const amount = Number(d.amount) || 0;
      if (out == null || min < out.min || (min === out.min && amount > out.amount)) {
        out = { min, amount, to: String(d.to ?? '') };
      }
    }
  }
  COMBO_DMG_GATE_INFO_CACHE.set(id, out);
  return out;
}

/**
 * 手牌里有没有 id 集合中的牌（連撃妖判「安娜提玛在不在手上」）。
 *
 * 读手牌投影而不读卡组：卡组内容**故意不投影**（只有 `deckCount`/`deckUnique`），
 * 手牌是唯一能可靠观察的牌面信息。
 */
function handHasAnyOf(state, idSet) {
  const hand = Array.isArray(state?.me?.hand) ? state.me.hand : null;
  if (!hand || !idSet) return false;
  for (let i = 0; i < hand.length; i += 1) {
    const cid = String(hand[i]?.cardId ?? hand[i]?.id ?? '');
    if (cid !== '' && idSet.has(cid)) return true;
  }
  return false;
}

/**
 * 场上纹章的「已存在层数」与「已激发次数」（連撃妖的操量的安纳提玛纹章）。
 *
 * 投影里只有 `countdown`（剩余吟唱）一个可读量，已激发次数 = 满吟唱 − 剩余。
 * `grantCardId` 是纹章挂靠的卡 id（该纹章为 10714110，即安娜提玛本体），比名字稳。
 * 该纹章在 data/emblems.json 里是 `stacking: "ignore"` ⇒ 层数最多 1，第二张不叠加；
 * 这条规则因此不用层数做乘法，只用它当「第一张已经开了」的开关。
 */
function anathemaEmblemState(state, idSet, maxTrig) {
  const zone = Array.isArray(state?.me?.emblems) ? state.me.emblems
    : (Array.isArray(state?.me?.emblemZone) ? state.me.emblemZone : null);
  if (!zone || !idSet) return { count: 0, trig: 0 };
  let count = 0;
  let trig = 0;
  for (let i = 0; i < zone.length; i += 1) {
    const e = zone[i];
    if (!e || typeof e !== 'object') continue;
    const gid = String(e.grantCardId ?? e.cardId ?? '');
    if (gid === '' || !idSet.has(gid)) continue;
    count += 1;
    const cd = Number(e.countdown);
    if (Number.isFinite(cd)) trig += Math.max(0, (Number(maxTrig) || 0) - cd);
  }
  return { count, trig };
}

/**
 * 牌库里「下一张抽到安娜提玛」的概率（用户口径：手牌没有它时，过牌的真正价值）。
 *
 * 牌库内容不投影，但「已经见过几张」全部可读：
 *   手上（`me.hand[i].cardId`）、场上（`me.board[i].cardId`）、墓地（`me.cemetery.entries[i].cardId`）。
 * 于是 剩余 = 牌表张数 − 已见，概率 = 剩余 / `deckCount`。
 * 该值随对局推进单调上升（牌库变薄）⇒ 让「过牌找安娜提玛」的定价自动前轻后重，
 * 这是常数加价表达不了的东西。
 */
function anathemaDeckHitProb(state, idSet, total) {
  const tot = Number(total) || 0;
  if (!idSet || tot <= 0) return 0;
  let seen = 0;
  const zones = [
    Array.isArray(state?.me?.hand) ? state.me.hand : null,
    Array.isArray(state?.me?.board) ? state.me.board : null,
    Array.isArray(state?.me?.cemetery?.entries) ? state.me.cemetery.entries : null,
  ];
  for (const zone of zones) {
    if (!zone) continue;
    for (let i = 0; i < zone.length; i += 1) {
      const cid = String(zone[i]?.cardId ?? zone[i]?.id ?? '');
      if (cid !== '' && idSet.has(cid)) seen += 1;
    }
  }
  const deckCount = Number(state?.me?.deckCount ?? 0) || 0;
  const rem = Math.max(0, tot - seen);
  if (deckCount <= 0 || rem <= 0) return 0;
  return rem / deckCount;
}

/**
 * 「身材 × 疾驰/守护」打分（用户口径：纹章触发过之后，大身材的疾驰/守护更值钱）。
 *
 * 为什么必须新写一项，而不是调 Φ 的权重：Φ 的 `myBoardAttack`/`myBoardHealth` 只汇总
 * 数值，**完全不区分随从能不能打脸**。连击妖的收头手段就是被纹章养大的疾驰随从，
 * 同等身材的突进/白板在对手有墙时兑现不了伤害。
 *
 * 数据来源（已用 tools/train/tmp_probe_dump.mjs 核对投影）：
 *   场上：`grants` 是**已生效**的关键词数组，真疾驰 = 含 `canHitLeader`（含 `rush` 只能打随从）；
 *   手牌：只有 `keywords`（condition 型也会出现，如「【连击_3】获得【疾驰】」），故默认不计入手牌。
 * 身材取 `attack + health`（手牌没有 `maxHealth`，用 `health`）。
 */
function stormWardBodyScore(state, wardW, handW) {
  let score = 0;
  const sum = (zone, isBoard, weight) => {
    if (!zone || weight === 0) return;
    for (let i = 0; i < zone.length; i += 1) {
      const u = zone[i];
      if (!u || typeof u !== 'object') continue;
      const hp = Number(u.health ?? u.maxHealth ?? u.life ?? 0) || 0;
      const atk = Number(u.attack ?? u.atk ?? 0) || 0;
      if (isBoard && hp <= 0) continue;
      if (atk <= 0 && hp <= 0) continue;
      const gr = Array.isArray(u.grants) ? u.grants : null;
      const kw = Array.isArray(u.keywords) ? u.keywords : null;
      const storm = (gr && gr.includes('canHitLeader')) || (kw && kw.includes('疾驰'));
      const ward = (gr && gr.includes('ward')) || (kw && kw.includes('守护'));
      if (!storm && !ward) continue;
      const mult = (storm ? 1 : 0) + (ward ? wardW : 0);
      if (mult === 0) continue;
      score += (atk + hp) * mult * weight;
    }
  };
  sum(Array.isArray(state?.me?.board) ? state.me.board : null, true, 1);
  sum(Array.isArray(state?.me?.hand) ? state.me.hand : null, false, handW);
  return score;
}

/**
 * 手里有没有吃【魔力增幅】的卡。有 ⇒ 打法术涨的是计数，属于真收益，不算刷空气。
 *
 * 判据取「已累积计数」+「卡面文本含魔力增幅」两条并集：前者是引擎投影（
 * `counters.spellboost` 只给带该关键词的卡打），后者覆盖计数还没起来的时刻。
 * 卡面文本在手牌投影上就有，不需要回卡库。
 */
function hasSpellboostPayoff(hand) {
  if (!Array.isArray(hand)) return false;
  for (let i = 0; i < hand.length; i += 1) {
    const hc = hand[i];
    if (!hc) continue;
    if (Number(hc?.counters?.spellboost) > 0) return true;
    if (typeof hc?.text === 'string' && hc.text.includes('魔力增幅')) return true;
  }
  return false;
}

/**
 * 一方战场上可以被「看见」的痕迹：随从的攻/血、护符的存在与耐久、领袖血量。
 * 只取**不因打牌本身而变化**的量——PP 消耗与手牌减少是打出动作的代价，不是效果。
 */
function traceOf(side) {
  const b = Array.isArray(side?.board) ? side.board : [];
  const a = Array.isArray(side?.amulets) ? side.amulets : [];
  const board = b
    .map((u) => `${u?.uid ?? u?.cardId}:${u?.attack ?? u?.atk ?? 0}:${u?.health ?? u?.hp ?? 0}`)
    .join('|');
  const amulets = a
    .map((x) => `${x?.uid ?? x?.cardId}:${x?.health ?? 0}:${x?.stack ?? 0}:${x?.counters?.earthSigil ?? 0}`)
    .join('|');
  return `${side?.health ?? 0}#${board}#${amulets}#${side?.maxResource ?? 0}`;
}

/**
 * 打了这张牌之后，局面在「看得见的地方」变了没有。
 *
 * 为什么用这个当空过判据，而不是 Φ（`positionValue`/`ensembleValue`）的差分：
 * Φ 的差分里混着**手牌价值下降**（打出去就少一张）和学到的 V 的偏好。实战统计里
 * 「暴风破打死对面 2/2」被 Φ 差分判成空过 4 次——手写 Φ 涨了 +3.96，是学到的 V
 * 把它抵消了。空过是「规则层什么都没发生」，不该由值函数的偏好否决。
 * 反过来，观测量全等就一定什么都没发生，这条与 rollout 内部的评分口径也自洽。
 */
function observableChanged(state, after) {
  if (!after || !state) return false;
  if (traceOf(after.me) !== traceOf(state.me)) return true;
  if (traceOf(after.opponent) !== traceOf(state.opponent)) return true;
  return false;
}

/**
 * 「刷空气」判定的命中计数器，供 bench / 探针读取（只写不读，不影响决策）。
 *
 * 为什么需要：`wastePenalty` 的实战效果只能靠计数解释。胜率差 1 pp 到底是惩罚生效，
 * 还是别的噪声，得看命中次数与命中的是哪张牌。
 */
export const WASTE_STATS = { hits: 0, samples: [] };

/** 【Request-C】两步前瞻的计数。`eligible`=参与判定的候选数，`unlocked`=其中「开门」的，
 *  `improved`=两步叶值真的更优、因而改写了分数的。门开了却不变好，说明那步续打
 *  本来就会被内层贪心走到 —— 这不是失败，是「无需额外帮忙」。 */
export const TWO_PLY_STATS = { eligible: 0, unlocked: 0, improved: 0 };

/** P3 差距门控的计数。`points`=决策点总数，`gated`=分差 < 门限因而真的咨询了 V 的，
 *  `skipped`=分差够大所以纯 Φ 就定案的，`consulted`=累计补算 V 的候选数。
 *  用来看门控率：若 gated/points 接近 1，「门控」实际上就是原版 r12mix，白付了遍历成本；
 *  若接近 0，说明 Φ 自己的分辨力已经足够，V 的贡献本来就只落在少数决策点上。 */
export const MIX_GATE_STATS = { points: 0, gated: 0, skipped: 0, consulted: 0, gaps: [] };

/** 叶上是否已经分出胜负。用于 P3 门控：终局候选必须走完整混合估值，
 *  否则纯 Φ 分不出「将杀」与「普通好局面」，门控会把斩杀候选挡在 top-K 之外。 */
function isDecidedLeaf(st) {
  const meHp = Number(st?.me?.health);
  const opHp = Number(st?.opponent?.health);
  return (Number.isFinite(meHp) && meHp <= 0) || (Number.isFinite(opHp) && opHp <= 0);
}

/** 动作签名：用于「这一步是否打开了新动作」的比较。刻意**不含** handIndex（会漂移），
 *  也不含任何运行时对象（同一动作在同一局面下必须得到同一个签名）。 */
function actionSigOf(a) {
  if (!a || typeof a !== 'object') return String(a);
  const t = Array.isArray(a.targetIndex) ? a.targetIndex.join(',') : (a.targetIndex ?? '');
  return `${a.type ?? ''}|${a.cardId ?? ''}|${a.modeIndex ?? ''}|${a.playMode ?? ''}|${t}`;
}

/**
 * 这一步是不是「刷空气」：法术打出去、手牌净少一张，而局面在观测量上一动没动。
 *
 * @param {object} state 打出前的局面
 * @param {object} action PLAY_CARD 候选
 * @param {object} after 浅模拟一步后的局面（`applyActionLocally` 的结果）
 * @param {object} opts 同一份评分选项（目前未参与判定，保留签名以便解读权重）
 */
export function isWastePlay(state, action, after, opts) {
  if (!after || after === state) return false;
  // 只针对法术。随从/护符打出去就留在场上，入场曲落空它本身也是实体资产——
  // 「霜寒冰晶·艾琳 空场打出」正是这类，不能被当成空过。
  if (playedCardType(state, action) !== 'spell') return false;
  const hand = Array.isArray(state?.me?.hand) ? state.me.hand : [];
  const hc = playedCard(state, action);
  // 卡面自己换资源（抽牌/检索/回收）的，换来的是牌，不是空过。
  if (hc && typeof hc.text === 'string' && RESOURCE_TEXT.test(hc.text)) return false;
  // 手牌没有净减少（例如检索直接在模拟里落了手牌）⇒ 不是纯亏一张。
  const handAfter = Array.isArray(after?.me?.hand) ? after.me.hand.length : 0;
  if (handAfter >= hand.length) return false;
  // 打的是法术、且手里有吃【魔力增幅】的卡 ⇒ 涨的是计数，是真收益（用户口径的
  // 「手上没有增幅收益卡」正是这个前提）。
  if (hasSpellboostPayoff(hand)) return false;
  // 局面在血量/战场/护符上有任何可观测变化 ⇒ 有效果，不是空过。
  if (observableChanged(state, after)) return false;
  WASTE_STATS.hits += 1;
  if (WASTE_STATS.samples.length < 60) {
    WASTE_STATS.samples.push(`t${state?.turn ?? '?'} ${hc?.name ?? action?.cardId ?? '?'}`
      + ` 我HP${state?.me?.health ?? '?'} 敌HP${state?.opponent?.health ?? '?'}`);
  }
  return true;
}

/**
 * 一次到位：枚举 → rollout → 选择。`policy` 的语义与 `search.js` 的 `chooseIndex` 相同。
 */
export function decideRollout(state, ruleset, opts = {}) {
  const { actions, scores } = scoreCandidatesRollout(state, ruleset, opts);
  const index = chooseIndex(scores, { policy: opts.policy ?? POLICIES.argmax, temperature: opts.temperature, rng: opts.rng });
  return { action: actions[index] ?? null, index, actions, scores, mode: 'rollout' };
}

export const BEAM_STATS = { nodes: 0, calls: 0, ms: 0 };

/**
 * 回合内束搜索（R5/D 路线的落地形态）。
 *
 * 与两边的关系：
 *   - `scoreCandidatesRollout`（A4）对每个首步候选各跑一条**贪心**续打（`rolloutTo`），
 *     广度 = 首层动作数，深度 = 12，但每个分支只有一条序列。
 *   - `solveTurn`（A6）对整个回合做**穷举**，广度无限、深度受预算限制；实测 38% 的
 *     决策点直接超预算回退，能解开的那些平均只到深度 2（叶值是静态 Φ，比 12 步
 *     贪心的叶值更短视）——这就是 A6 打不过 A4 的原因（logs/tmp_d_diag.json）。
 *
 * 这里取中间：对每个首步候选维护 **width 条**前缀，每层扩展后按叶值剪枝。width=1
 * 退化成 A4 的贪心口径，width→∞ 逼近穷举。叶值与 A4 完全同源
 * （`ensembleValue` − `opponentSwing`·threatWeight），所以两者可以直接比大小。
 *
 * END_TURN 与 A4 同规则：只有在 `endTurnNoApply` 时不 apply（叶值 = 收手那一刻）；
 * 否则 END_TURN 就是普通候选，叶值仍取「收手那一刻」——跨进对手回合的模拟在
 * 束里没有意义（束只在我方回合内展开）。
 *
 * @returns {{actions: Array, scores: number[]}}
 */
export function scoreCandidatesBeam(state, ruleset, opts = {}) {
  const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
  const width = Math.max(1, Math.trunc(Number(opts.beamWidth ?? 4) || 4));
  const depth = Math.max(1, Math.trunc(Number(opts.beamDepth ?? opts.steps ?? ROLLOUT.maxSteps) || 0));
  const threatWeight = Number(opts.threatWeight ?? ROLLOUT.threatWeight);
  const endType = endTurnType(ruleset);

  const leafVal = (st) => {
    let v = ensembleValue(st, opts);
    if (Math.abs(v) < ROLLOUT.lethal) {
      const swing = opponentSwing(st);
      v = swing.lethal ? v - ROLLOUT.lethal : v - swing.gain * threatWeight;
    }
    return v;
  };

  let actions;
  try {
    actions = enumerateActions(state, ruleset);
  } catch {
    return { actions: [], scores: [] };
  }
  if (!Array.isArray(actions) || actions.length === 0) return { actions: actions ?? [], scores: [] };

  const scores = new Array(actions.length).fill(-Infinity);
  const beams = []; // { i, nodes: [{ st, v }] }

  for (let i = 0; i < actions.length; i += 1) {
    const action = actions[i];
    if (action?.type === endType) {
      scores[i] = leafVal(state);
      continue;
    }
    let nx;
    try {
      nx = applyActionLocally(state, action, ruleset);
    } catch {
      continue;
    }
    const v = leafVal(nx);
    scores[i] = v;
    beams.push({ i, nodes: [{ st: nx, v }] });
  }

  let expanded = 0;
  for (let d = 1; d < depth && beams.length; d += 1) {
    let live = 0;
    for (const beam of beams) {
      const cand = [];
      for (const node of beam.nodes) {
        let sub;
        try {
          sub = enumerateActions(node.st, ruleset);
        } catch {
          continue;
        }
        if (!Array.isArray(sub)) continue;
        for (const a2 of sub) {
          if (a2?.type === endType) continue;
          let nx2;
          try {
            nx2 = applyActionLocally(node.st, a2, ruleset);
          } catch {
            continue;
          }
          expanded += 1;
          const v2 = leafVal(nx2);
          if (v2 > scores[beam.i]) scores[beam.i] = v2;
          cand.push({ st: nx2, v: v2 });
        }
      }
      if (!cand.length) {
        beam.nodes = [];
        continue;
      }
      cand.sort((x, y) => y.v - x.v);
      beam.nodes = cand.slice(0, width);
      live += 1;
    }
    if (!live) break;
  }

  BEAM_STATS.nodes += expanded;
  BEAM_STATS.calls += 1;
  if (t0) BEAM_STATS.ms += performance.now() - t0;
  return { actions, scores };
}

/**
 * 「回合末投影」：把叶面推进到本回合真正结束的那一刻，再拿去判对手威胁。
 *
 * 为什么需要：rollout 的叶面常常停在回合**中间**（内部贪心步数用尽，或者还剩 PP 没花完），
 * 此时「自己的回合结束时」这类时点效果还没结算。最典型的就是冰界鹿王 10714120 的
 * 「对对手战场所有随从分配X点伤害」（X=自身攻击力）：拿这个半成品场面去问 `opponentSwing`，
 * 对手场面还是满的，直接被判成必死吃 −1000，于是「出鹿王解场」永远输给出个守护硬挡。
 *
 * 只在 activePlayer 仍是我方时才投影——已经翻到对手说明回合末结算早就跑过了，
 * 再跑一遍等于把时点效果重复结算两次，方向是凭空变强。任何异常都退回原状态：
 * 这一层只是把已知会发生的回合末效果补上，不该引入新的乐观偏差。
 */
function projectTurnEndState(state, ruleset) {
  try {
    if (!state || state.activePlayer !== 'me') return state;
    const cpy = JSON.parse(JSON.stringify(state));
    cpy.activePlayer = 'me';
    return applyActionLocally(cpy, { type: 'END_TURN' }, ruleset) ?? state;
  } catch {
    return state;
  }
}
