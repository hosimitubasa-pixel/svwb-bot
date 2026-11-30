/**
 * 连击妖（deck 142）的「80% 最优解场」叶端打分器 + 规划器。
 *
 * ============ 为什么是叶端打分，而不是动作加分 ============
 * 用户口径（逐字）：「t5 解法不应该是给大怪加权重，而是给解不掉大怪加罚分，解一半更要罚，
 * 因为浪费资源还留了对方场面。」
 * ⇒ 所有信号都落在「这个回合的结局长什么样」上，不落在「这一步动作贵不贵」上。
 * 动作层面的加分在历史上全部被证否（STATUS §8.3：rv3/rv6/rv12、r14a3/a6、r16a3 全负），
 * 根因是同一个局面可以用很多条动作路径达到，动作加分只是在给路径打补丁。
 *
 * ============ 为什么可以只靠规则拿到 80% ============
 * 用户口径（逐字）：「在你已经能搜到所有解场方式的前提下，80% 情况下根据上面的标准就是最优解。」
 * `enumerateTurnEnds`（A7，`kind:'ends'`）已经把整棵回合内决策树里**每个节点**都当候选取手点。
 * 所以「所有解场方式」已经在候选集合里了。剩下的唯一问题就是**怎么把这些终局面排序**。
 * 本文件就是那个排序函数，读的全是叶端可观测字段，不依赖 Φ / V。
 *
 * ============ 排序标准的优先级（严格按用户给出的顺序）============
 *   L0 连击基本逻辑：门槛牌必须在「含本卡时 combo ≥ 门槛」时打出，否则整条线作废。
 *   L1 解场：敌方残留加权场攻越小越好，清干净给硬奖励。
 *   L2 不多交：**按解场手段的价值榜排**——能用便宜手段达成的，就不动用贵的。
 *      用户口径（逐字）：「不多交的意思是，能用随机 3 伤打死的，就不用必杀打。按价值榜排。」
 *      落地见 `KIT_PRICE` + `kitWasteOf`：逐动作重放，算「手段价值 − 实际解掉的场攻」，
 *      差额计罚。**少出牌只是它的次要后果**（`cardPenalty`），不是它的定义。
 *   L3 鹿王：**没纹章时优先超进化鹿王**；已有纹章还超进化是白费。
 *   L4 1 攻杂鱼可留：不单列成项，而是折进 L1 的权重里（见 `trashWeight`）。
 *
 * ============ 引擎事实（写死在这里，别再从别处猜）============
 *   · `combo` 计数器：`data/rulesets/svwb.json` 里 `counters.combo.inc.on = 'PLAY_CARD'`，
 *     无 `cardType` / `to` 过滤 ⇒ **任何牌打出都 +1**；`scope: 'turn'` ⇒ 回合开始清零。
 *   · 累加时点在「本卡已离开手牌、单位尚未建出、效果尚未结算」⇒ 门槛判定读到的是
 *     **含本卡**的值（ruleset 原文：「打出第 3 张时读到的连击就是 3，【连击_3】照常触发」）。
 *     这就是用户反复纠正的「本身算 1 连击；连击 3 触发的效果，前面只用出 2 张」。
 *   · `FUSION` / `ACTIVATE` / `ATTACK` / `EVOLVE` 都**不**加 combo
 *     （`bumpCounters` 的调用点只有 PLAY_CARD / UNIT_ENTER / UNIT_DEATH / EVOLVE，
 *      且 ruleset 里 combo 只声明了 `on: 'PLAY_CARD'`）。
 *   · 超进化给【突进】（ruleset `superEvolve.grants = ["突进"]`）⇒ 超进化鹿王本身就能解场，
 *     同时 5/5 → 8/8 让它的回合末【分配 X 伤，X = 自身攻击力】从 5 变成 8。
 *   · 鹿王纹章：`me.emblems[i].grantCardId === '10714120'`（纹章挂靠的是**卡牌本体 id**）。
 */

import { enumerateTurnEnds } from './turn-ends.js';
import { applyActionLocally } from '../core/legality.js';
import { inLethalRange } from './lethal.js';

/** 冰界鹿王本体 id。超进化时它给「纹章：冰界鹿王」。 */
export const DEER_KING_ID = '10714120';

/** 连击门槛（deck 142 的 combo 收益卡全是 gate = 3）。 */
export const COMBO_GATE_MIN = 3;

/**
 * 「不能留」的敌方随从异能。
 *
 * 用户只说了「1 攻杂鱼怪可以适当留」，杂鱼 = 纯身材没威胁。下面这些异能让 1 攻怪并不便宜：
 *   · 毁灭 / 必杀 / 剧毒 —— 1 攻也能白换我方大怪；
 *   · 守护               —— 挡脸，代价直接反映在打脸上；
 *   · 吸血               —— 1 伤同时回 1 血，双向收益。
 * 灵灾 / 屏障 / 潜行不影响「留它掉几血」这笔账，所以不进表。
 */
const FOE_SCARY_KEYWORDS = ['毁灭', '必杀', '剧毒', '吸血', '守护'];

/**
 * 解场手段的价值榜（单位＝「点加权场攻」，与 `foeAtkWeight` 同标度）。
 *
 * 用户口径（逐字）：「不多交的意思是，能用随机 3 伤打死的，就不用必杀打。按价值榜排。」
 *
 * 排序的依据是**单目标能解掉的血量上限**：上限越低的手段越该先用，因为它的能力只能
 * 覆盖小怪，留着也做不了别的事；上限 ∞ 的手段（破坏 / 必杀）是万能解，必须留给大怪。
 *   · 分配伤害只能啃 3~4 血的小怪 ⇒ 0.5，最便宜；
 *   · 全场固定伤害 / 普通攻击 ⇒ 1；
 *   · 定向伤害、超进化攻击（花掉一个超进化点）⇒ 2；
 *   · 定向减血（安娜提玛，把攻击力压到 0）⇒ 4；
 *   · 定向破坏、必杀随从（1/1 毁灭妖精能白换任意身材）⇒ 5，最贵。
 *
 * deck 142 的实测对照（卡表原文）：
 *   · 便宜端：虫风花的飞翔 `10511310` `damage enemyFollowerAll 3 distribute`；
 *             魅禄模式③ `10514120` 同上；鹿王回合末 `distribute = selfAttack`。
 *   · 中间：  曲千代 `10914110` 定向 4 伤（有 targetIndex）/ gate3 全场 4 伤（无 targetIndex）。
 *   · 贵端：  绯岸橙醉 `10913310` / 赛德斯 `10814110` 的 `destroy enemyFollowerChosen`；
 *             根延潜伏者 `10912110` gate3 给妖精挂 `handKeyword:'毁灭'` ⇒ 1/1 突进必杀。
 */
export const KIT_PRICE = {
  none: 0,
  distribute: 0.5,
  allDamage: 1,
  attack: 1,
  targetedDamage: 2,
  superAttack: 2,
  targetedSilence: 4,
  destroy: 5,
  baneAttack: 5,
};

/** 攻击时算「必杀级」的异能名（deck 142 里 `毁灭` 就是潜伏者给妖精挂的那个）。 */
const KIT_BANE_KEYWORDS = ['毁灭', '必杀', '剧毒'];

/**
 * 一张卡的解场手段按「定向 / 非定向」分别取最高价。
 *
 * 为什么按动作而不是按卡：曲千代一张卡同时有「定向 4 伤」（贵，要选目标）和
 * 「gate3 全场 4 伤」（便宜，无差别），实际用哪个看动作带没带 `targetIndex`。
 */
function cardKitPrices(card) {
  let targeted = 0;
  let area = 0;
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) {
      for (const x of o) walk(x);
      return;
    }
    for (const [k, v] of Object.entries(o)) {
      if (k === 'destroy') {
        targeted = Math.max(targeted, KIT_PRICE.destroy);
      } else if (k === 'damage' && Array.isArray(v)) {
        for (const d of v) {
          const to = String(d?.to ?? '');
          if (to === 'enemyFollowerAll') {
            area = Math.max(area, d?.distribute ? KIT_PRICE.distribute : KIT_PRICE.allDamage);
          } else if (/^enemy/i.test(to)) {
            targeted = Math.max(targeted, KIT_PRICE.targetedDamage);
          }
        }
      } else if (k === 'buff' && Array.isArray(v)) {
        for (const b of v) {
          // 安娜提玛：`deltaHealthSpec: {ref:'selfAttack', negate:true}` ⇒ 攻击力压到 0
          if (b?.deltaHealthSpec?.negate === true && /^enemy/i.test(String(b?.to ?? ''))) {
            targeted = Math.max(targeted, KIT_PRICE.targetedSilence);
          }
        }
      }
      walk(v);
    }
  };
  walk(card?.effects ?? card?.abilities ?? null);
  return { targeted, area };
}

/** 单个动作作为「解场手段」的价值。不解场（打脸、抽牌、上怪、纯进化）返回 0。 */
export function kitPriceOfAction(action, state, cardsById) {
  if (!action || typeof action !== 'object') return 0;
  if (action.type === 'PLAY_CARD') {
    const card = action.cardId != null && cardsById ? cardsById.get(String(action.cardId)) : null;
    if (!card) return 0;
    const p = cardKitPrices(card);
    return action.targetIndex != null ? p.targeted : p.area;
  }
  if (action.type === 'ATTACK') {
    if (String(action.targetKind ?? '') !== 'UNIT') return 0;
    const u = (state?.me?.board ?? [])[Number(action.attackerIndex)] ?? null;
    const kws = u?.keywords ?? [];
    if (kws.some((k) => KIT_BANE_KEYWORDS.includes(k))) return KIT_PRICE.baneAttack;
    if (u?.superEvolved === true) return KIT_PRICE.superAttack;
    return KIT_PRICE.attack;
  }
  return 0;
}

/**
 * 逐动作重放一条动作序列，算出「解场手段的价值浪费」。
 *
 * 判据：一个手段花了 `price` 的价值，实际只解掉 `gained` 点敌方加权场攻。
 * **只有 price 超过 gained 的部分才算浪费** —— 拿破坏去杀 8/8 大怪是划算的（不小罚），
 * 拿必杀随从去撞 1/1 杂鱼才是浪费（重罚）。
 *
 * 为什么必须重放：叶面只知道「现在还剩下什么」，不知道「这些是用什么手段换来的」。
 * 「随机 3 伤解 3 血怪」和「必杀随从撞死 3 血怪」叶面完全一样，价值榜的差别只在路径里。
 *
 * @returns {{ waste:number, spent:number, gained:number, steps:number }}
 */
export function kitWasteOf(start, moves, opts = {}) {
  const cardsById = opts.cardsById ?? null;
  const ruleset = opts.ruleset ?? null;
  const cfg = opts.cfg ?? CLEAR_PLAN;
  const zero = { waste: 0, spent: 0, gained: 0, steps: 0 };
  if (!ruleset || !Array.isArray(moves) || moves.length === 0) return zero;

  const weigh = (s) => foeThreatAtk(s?.opponent?.board, cfg.trashWeight);
  let s = start;
  let prev = weigh(s);
  let waste = 0;
  let spent = 0;
  let gained = 0;
  for (const a of moves) {
    const price = kitPriceOfAction(a, s, cardsById);
    s = applyActionLocally(s, a, ruleset);
    const now = weigh(s);
    const d = Math.max(0, prev - now);
    if (price > 0) {
      spent += price;
      gained += d;
      waste += Math.max(0, price - d);
    }
    prev = now;
  }
  return { waste, spent, gained, steps: moves.length };
}

/** 打分权重。全部可被 `opts.plan` 覆盖，调用方只传要改的那几个。 */
export const CLEAR_PLAN = {
  // —— L0 连击基本逻辑 ——
  /**
   * 终局 combo 仍未达门槛：每差 1 点扣多少。
   *
   * 注意这只是**搜索引导**，不是判据。真正算数的是 `firedBonus` / `blankPlayPenalty`。
   * 叶面的 combo 只说明「打出了几张牌」，说明不了「有几张门槛牌真的吃到了连击」。
   * 实测 20260206_t3_48：combo 攒到 3、一张门槛牌都没受益（fired=0）、敌方场面
   * 一点没动 —— 纯烧 3 PP，却被旧的 800 分门槛罚分捧成最优。所以这里压到 100，
   * 让「解场 + 真吃到连击」由下两项和 L1 共同决定。
   *
   * ⚠️ 口径坑（踩过一次）：这一项吃的是 `ctx.gate`，而 `ctx.gate` 由调用方传。
   * 评测脚本传 `inferGate(start)` = 手牌里最贵的 combo 门槛（deck 142 就是 3），
   * 单局面诊断脚本曾硬编码 0 —— 于是同一个局面在两边选出不同的线，
   * 20260231_t8_8 上表现为「评测选凑连击留 11 场攻、诊断选解掉一只留 7」。
   * 任何拿单局面诊断去质疑评测结论的场合，先确认两边的 `ctx.gate` 相等。
   *
   * 为什么是 100 而不是 0：实测 200 局面，`gatePenalty=0` 确实省牌（2.61→2.06）、
   * 序错也少（56→42），但**鹿王超进化率从 43.1% 掉到 31.4%** ——
   * 「没纹章优先超进化鹿王」是明写的规则，这一项保住它。
   */
  gatePenalty: 100,
  /**
   * combo 超出门槛时，每点（上限 2 点）给的正奖励。默认 0 = 关闭。
   *
   * 存在理由见 `clearPlanValue` L0 里的长注释：A7 的 `perFirst` 每个首步只留 v 最大的
   * 一个叶端，而 `firedBonus`/`blankPlayPenalty` 是事后二次排序才生效的。所以「多花
   * 一张牌换 fired」的路线必须在**叶值**里就能赢过 `cardPenalty`，否则永远进不了候选。
   * 只在手上有门槛牌（gate > 0）时生效，超出门槛至多算 2 点。
   */
  comboSurplusBonus: 0,
  /**
   * 一张门槛牌在「含本卡时 combo ≥ 门槛」时打出（真的触发了【连击_N】效果）：每张加分。
   *
   * 200 局面实测（vs39，nodeCap 10000，OPT 同尺子）：100 → 达标 96.5%、序错 57 张、
   * 鹿超率 60.8%；200 → 96.0%、序错 61；400 → 95.5%、序错 66；800 → 95.5%，
   * 且鹿王超进化率掉到 52.9% —— 分全被连击吃掉，鹿王线排不上去了。
   * 67 个精选难题上 100 与 200 逐位相同（达标 100%、真清 100%）。取 100。
   */
  firedBonus: 100,
  /** 门槛牌在「含本卡时 combo < 门槛」时打出 = 打了一张白牌：每张扣分。 */
  blankPlayPenalty: 200,

  // —— L1 解场 ——
  /** 敌方加权场攻归零时的硬奖励。 */
  clearBonus: 500,
  /** 敌方残留加权场攻：每点扣多少。 */
  foeAtkWeight: 45,
  /** 1 攻杂鱼（无威胁异能）的权重折扣。0.35 ⇒ 1 攻杂鱼只算 0.35 点场攻。 */
  trashWeight: 0.35,
  /** 「解一半」的额外惩罚：清掉一部分但没清干净时，按残留场攻再加一档。 */
  halfClearPenalty: 12,

  // —— L2 不多交（按手段价值榜，不是按牌数）——
  /**
   * 手段价值浪费：每浪费 1 点加权场攻扣多少。
   *
   * 与 `foeAtkWeight` 同标度 ⇒ 边际上「用破坏去杀 2 攻怪」等价于「终局多留 3 点场攻」。
   * 取 45 就是「1 点手段浪费 = 1 点残留场攻」，语义最直白，也方便和 L1 对账。
   */
  kitWasteWeight: 45,
  /** 本回合每多打出 1 张牌（每多 1 点 combo）。温和，不与门槛、价值榜抢方向。 */
  cardPenalty: 7,
  /** 终局剩余 PP：默认 0 = 不计。 */
  ppWasteWeight: 0,

  // —— L3 鹿王 ——
  /**
   * 回合起点无鹿王纹章、终局鹿王已超进化：奖励。
   *
   * 用户原话是「（解场：突进、进化和超进化、法术伤害、入场曲伤害、破坏、必杀等）不多交，
   * 没鹿王纹章优先超进化鹿王」—— 这条规则挂在**解场手段**列表之后，说的是「要靠超进化
   * 解场时，优先用鹿王」。它不是「无条件超进化鹿王」。
   *
   * 教训来自 20260232_t7_7（pp7，敌 5/1+8/8+2/2，手牌 鹿王6/赛德斯7/天枪1）：
   *   · 鹿王超进化线：回合末 8 伤分配，清 2/2 与 5/1 的 7 点，真残留 8.00；
   *   · 赛德斯线：入场曲破坏 8/8 + 超进化疾驰撞掉 5/1，真残留 2.00。
   * 旧值 800 让鹿王线 v=+526 压过赛德斯线 v=−39（差 565 分），明明多解 6 点场攻却判鹿王赢。
   * 所以这个奖励必须**小于 1 点场攻的价值**（`foeAtkWeight` = 45），才能只在解场打平时
   * 起 tie-break 作用。取 45 = 恰好 1 点场攻。
   *
   * 实测（vs39）：45 → 200 局面达标 97.5%、鹿超率 43.1%；67 难题达标 100%、鹿超 50%。
   *                      0 → 达标 97.5% 但鹿超只有 27.5%（该超进化时没用上）；
   *                    400/800 → 达标掉到 96.5%，鹿超 60.8%——多出来的全是不该超的。
   */
  deerSuperBonus: 45,
  /** 起点已有纹章还超进化鹿王（纹章不叠加）＝ 白扔一个超进化点：惩罚。 */
  deerSuperWaste: 100,

  // —— 次要 tie-break ——
  /** 我方场面攻击力：每点加分。 */
  myAtkWeight: 10,
  /** 本回合打脸伤害：每点加分。 */
  faceWeight: 8,

  // —— 斩杀窗口（三项默认全关 ⇒ 既有行为逐位不变）——
  /**
   * 是否启用斩杀窗口判定。开启后由 `planClear` 在**回合起点**跑一次
   * `inLethalRange(start, ruleset, lethalMargin)`，把结果塞进 `ctx.lethalWindow`，
   * 叶值据此切换到下面的两项。
   *
   * 为什么要在起点判、而不是叶面判：窗口是「这回合**有可能**打死」的能力问题。
   * 叶面看到的是已经打完的局面，那时候答不答得出来已经没意义了。
   */
  lethalMode: 0,
  /** 窗口判定的余量：`maxLethalUpper >= foeHp - margin` 就算进窗。 */
  lethalMargin: 0,
  /**
   * 窗口内**真把人打死**（叶面 `opponent.health <= 0`）的奖励分。
   *
   * 必须远大于 L1 的 `clearBonus`(500) + 全部 tie-break 之和，否则「清干净场面」
   * 会继续盖过「直接赢」。取 5000 = 生产臂 A4/A7 的 `W.lethal` / `DEEP.lethal`
   * 同一量级，避免同一局里两套尺度打架。
   */
  lethalWinBonus: 0,
  /**
   * 窗口内**没打死**时，本回合打脸伤害的额外权重（在 `faceWeight` 之上叠加）。
   *
   * 作用是把「都进窗口了却先解场」的线压下去 —— 窗口内的正确序是「能打死的线优先，
   * 打不死才谈解场」，所以这里给的是单调奖励，不是罚分。
   */
  lethalFaceWeight: 0,

  // —— 搜索参数（透传给 enumerateTurnEnds）——
  /**
   * DFS 节点上限。撞顶 ⇒ `exact=false` ⇒ `planClear` 回落 A4，等于本回合一点收益都拿不到，
   * 所以宁可给宽：20000 下 vs39 200 局面达标 98.0%、序错 54；10000 下 97.5%、序错 57。
   * 多数局面远用不到上限（均值 153ms → 撞顶局面才会到 ~700ms）。
   */
  nodeCap: 20000,
  perFirst: 1,
};

/** 本回合已累计的连击数。`scope:'turn'` ⇒ 回合开始就清零了，所以这就是本回合出牌数。 */
export function comboOf(state) {
  return Number(state?.me?.counters?.combo ?? 0) || 0;
}

/** 我方是否已有「纹章：冰界鹿王」。 */
export function hasDeerEmblem(state) {
  const emblems = state?.me?.emblems ?? [];
  return emblems.some((e) => String(e?.grantCardId ?? e?.cardId ?? '') === DEER_KING_ID);
}

/** 我方场上是否有已超进化的鹿王（`superEvolved` 只会被置 true，不会被清）。 */
export function hasSuperDeer(state) {
  return (state?.me?.board ?? []).some(
    (u) => String(u?.cardId ?? '') === DEER_KING_ID && u?.superEvolved === true,
  );
}

/** 场上鹿王当前的攻击力（= 回合末【分配 X 伤】的 X）。不在场返回 0。 */
export function deerBoardAtk(state) {
  const u = (state?.me?.board ?? []).find((x) => String(x?.cardId ?? '') === DEER_KING_ID);
  if (!u) return 0;
  return Number(u?.attack ?? u?.atk ?? 0) || 0;
}

/** 单个敌方单位的加权威胁攻击力。1 攻杂鱼（无威胁异能）打 `trashWeight` 折扣。 */
function unitThreatAtk(u, trashWeight) {
  const atk = Number(u?.attack ?? u?.atk ?? 0) || 0;
  if (atk <= 0) return 0;
  const kws = u?.keywords ?? [];
  const scary = kws.some((k) => FOE_SCARY_KEYWORDS.includes(k));
  return atk <= 1 && !scary ? atk * trashWeight : atk;
}

/** 敌方加权场攻：1 攻杂鱼按 `trashWeight` 折扣，带威胁异能的按原值。 */
export function foeThreatAtk(board, trashWeight = CLEAR_PLAN.trashWeight) {
  let w = 0;
  for (const u of board ?? []) w += unitThreatAtk(u, trashWeight);
  return w;
}

/**
 * 鹿王的【回合结束时对敌方全场分配 X 伤，X = 自身攻击力】折算成**期望清除的加权场攻**。
 *
 * 为什么要这么做：A7 的叶是「本回合内动作放完」的局面，此刻鹿王的伤害还没结算。
 * 不把这项折进来的话，任何「上鹿王 + 用别的牌补刀」的线都会被判成「没解场」，
 * 实测鹿王超进化率只有 3.7%（真值应该高得多）。
 *
 * 分配模型：伤害按「血量从小到大」贪心吃（最省伤害、也最接近人工分配的次序），
 * 吃不下就跳过。返回被杀单位的加权攻击力之和。
 *
 * 局限：这是估值，不是精确解。真实分配可以按需点杀，会比贪心更省 —— 所以这里
 * 只会**低估**鹿王的清除量，不会高估，方向是安全的。
 */
export function deerTurnEndKill(board, dmg, trashWeight = CLEAR_PLAN.trashWeight) {
  const units = [];
  for (const u of board ?? []) {
    const hp = Number(u?.health ?? u?.life ?? 1) || 0;
    if (hp <= 0) continue;
    const atk = Number(u?.attack ?? u?.atk ?? 0) || 0;
    if (atk <= 0) continue;
    units.push({ hp: Math.max(1, hp), w: unitThreatAtk(u, trashWeight) });
  }
  units.sort((a, b) => a.hp - b.hp);

  let left = Number(dmg) || 0;
  let killed = 0;
  for (const u of units) {
    if (left < u.hp) continue;
    left -= u.hp;
    killed += u.w;
  }
  return killed;
}

/** 我方场面原始攻击力之和。 */
function sumAtk(board) {
  let s = 0;
  for (const u of board ?? []) s += Number(u?.attack ?? u?.atk ?? 0) || 0;
  return s;
}

/** 还活着的敌方单位数（用于「真·一个不剩」的额外小奖励）。 */
function aliveCount(board) {
  return (board ?? []).filter((u) => (Number(u?.health ?? u?.life ?? 1) || 0) > 0).length;
}

/**
 * 叶端打分：分数越高越好。这是 `enumerateTurnEnds` 的 `valueFn`。
 *
 * 全部信号都是**差分**出来的（终局 − 回合起点），
 * 因为「打了多少张」「超进化鹿王是不是新纹章」这类量必须靠差分才有意义。
 *
 * @param {object} leaf  A7 的候选终局面。
 * @param {object} ctx   `{ start, startCombo, hadEmblem, gate, cfg }`
 * @returns {number} 越大越好。
 */
export function clearPlanValue(leaf, ctx) {
  const cfg = ctx?.cfg ?? CLEAR_PLAN;
  const me = leaf?.me ?? {};
  const foe = leaf?.opponent ?? {};

  const combo = comboOf(leaf);
  const startCombo = Number(ctx?.startCombo ?? 0) || 0;
  const cardsUsed = Math.max(0, combo - startCombo);

  // —— L0 连击基本逻辑 ——
  // 门槛没达成：整回合的连击收益全落空，最重的罚。
  const gateShort = Math.max(0, Number(ctx?.gate ?? 0) - combo);
  let score = -gateShort * cfg.gatePenalty;
  // combo 超出门槛的部分给一小笔正奖励，唯一目的：让「多花一张 0 费牌凑够连击」的路线
  // 在 A7 叶值里进得了候选。
  //
  // 为什么必须落在叶值里：`firedBonus` / `blankPlayPenalty` 是 `planClear` 事后按出牌顺序
  // 二次排序补的，而 A7 的 `perFirst` 每个首步**只留 v 最大的一个**叶端（turn-ends L370）。
  // 于是「多花 1 张牌换 fired」的线先在叶值上输 `cardPenalty`(=7) 被淘汰，事后那 +100
  // 根本没有作用对象。实测（20260216_t9_9）就是这个形状：3 张线 combo 3 未 fired、
  // 4 张线 combo 4 已 fired，两者账面同为 17 ⇒ 叶值只差 7 ⇒ 4 张线被丢弃 ⇒ 最终选了
  // 一条怪都没解掉的线（账面 22）。
  //
  // 只在 `gate > 0`（手上有门槛牌）时生效，且超出部分上限 2 —— 不为「凑而凑」买单，
  // 只为「凑到能吃到门槛」买单。默认 0 ⇒ 逐位不影响既有行为。
  const gateN = Number(ctx?.gate ?? 0) || 0;
  if (cfg.comboSurplusBonus && gateN > 0 && combo >= gateN) {
    score += Math.min(2, combo - gateN) * cfg.comboSurplusBonus;
  }
  // 顺序错（门槛牌在 combo 不够时打出）的罚：这个值由 `planClear` 的二次排序补上，
  // 因为叶面读不到出牌顺序。这里先给 0，保持纯函数、可单独用于 valueFn。

  // —— L1 解场 ——
  const foeUnits = aliveCount(foe.board);
  const foeAtkW = foeThreatAtk(foe.board, cfg.trashWeight);
  // 鹿王的【回合结束时对敌方全场分配 X 伤】折算成预期清除量（X = 场上鹿王的攻击力：
  // 未超进化 5、超进化后 8）。这一步必须做在 L1 之前：叶端看不见回合末伤害，
  // 不扣这一项的话「清干净」永远判不到鹿王线上去。
  const deerEndDmg = deerBoardAtk(leaf);
  const deerKillW = deerEndDmg > 0 ? deerTurnEndKill(foe.board, deerEndDmg, cfg.trashWeight) : 0;
  const effFoeAtkW = Math.max(0, foeAtkW - deerKillW);
  const rawFoeAtkW = sumAtk(foe.board);
  if (effFoeAtkW <= 0) {
    // 加权场攻归零 ⇒ 拿了 clearBonus。注意：留着 1 攻杂鱼**仍然**算清干净了，
    // 这就是「1 攻杂鱼可以适当留」在打分上的落点。
    score += cfg.clearBonus;
  } else {
    score -= effFoeAtkW * cfg.foeAtkWeight;
    // 「解一半更要罚」：只清掉一部分、场面还在时，按残留再加一档。
    const startFoeAtkW = Number(ctx?.startFoeAtkW ?? 0) || 0;
    if (startFoeAtkW > 0 && rawFoeAtkW > 0 && rawFoeAtkW < startFoeAtkW) {
      score -= cfg.halfClearPenalty;
    }
  }
  if (foeUnits === 0) score += cfg.clearBonus * 0.2; // 真的一个不剩，额外一点点

  // —— L2 不多交 ——
  score -= cardsUsed * cfg.cardPenalty;
  if (cfg.ppWasteWeight) {
    score -= Math.max(0, Number(me.resource ?? 0) || 0) * cfg.ppWasteWeight;
  }

  // —— L3 鹿王 ——
  const superDeer = hasSuperDeer(leaf);
  if (superDeer) {
    score += ctx?.hadEmblem ? -cfg.deerSuperWaste : cfg.deerSuperBonus;
  }

  // —— 次要 tie-break ——
  score += sumAtk(me.board) * cfg.myAtkWeight;
  const faceDmg = Math.max(
    0,
    (Number(ctx?.startFoeHp ?? 0) || 0) - (Number(foe.health ?? 0) || 0),
  );
  score += faceDmg * cfg.faceWeight;

  // —— 斩杀窗口 ——
  // 为什么要落在叶值里：`inLethalRange` 只回答「这回合**可能**打死」，进了窗口之后
  // 具体哪条线真的把伤害打出去，仍然由 DFS 的叶值排序决定。叶值没有斩杀项的话，
  // 15 点打脸只值 15×8=120 分，输给 `clearBonus` 的 +500 ⇒ 结构性永远先解场。
  // 两项默认 0 ⇒ 既有行为逐位不变。
  if (ctx?.lethalWindow) {
    const foeHpLeft = Number(foe.health ?? 0) || 0;
    if (foeHpLeft <= 0) {
      score += cfg.lethalWinBonus;
    } else if (cfg.lethalFaceWeight) {
      score += faceDmg * cfg.lethalFaceWeight;
    }
  }

  return score;
}

/**
 * 从卡牌定义里取「这张牌自带的 combo 门槛」。取所有 gate 里 `min` 最大的那个
 * （根延潜伏者同时有 `max:2` 和 `min:3` 两段，取 3）。
 */
export function comboGateOfCard(card) {
  let gate = 0;
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    const g = node.gate;
    if (g && String(g.src ?? '') === 'counter' && String(g.key ?? '') === 'combo') {
      const min = Number(g.min);
      if (Number.isFinite(min) && min > gate) gate = min;
    }
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') walk(v);
    }
  };
  walk(card?.effects);
  return gate;
}

/**
 * 重放动作序列，校验「每张门槛牌都是在含本卡时 combo ≥ 门槛打出的」。
 *
 * 为什么必须靠 moves：叶面的 `combo` 只是本回合的**总出牌数**。
 * 「曲千代在 combo 1 时裸出、之后再垫两张」同样能让终局 combo 到 3，
 * 但那张曲千代的【连击_3】全场 4 伤是落空的。只有重放顺序才能分辨。
 *
 * @returns {{ bad:number, fired:number, combo:number }} bad = 顺序错的门槛牌张数。
 */
export function checkComboOrder(start, moves, opts = {}) {
  const cardsById = opts.cardsById ?? null;
  let combo = comboOf(start);
  let bad = 0;
  let fired = 0;
  for (const a of moves ?? []) {
    if (a?.type !== 'PLAY_CARD') continue;
    combo += 1; // 含本卡：引擎在结算入场曲之前就 bump 了计数器
    const card = a?.cardId != null && cardsById ? cardsById.get(String(a.cardId)) : null;
    const gate = card ? comboGateOfCard(card) : Number(opts.defaultGate ?? 0) || 0;
    if (gate > 0) {
      if (combo >= gate) fired += 1;
      else bad += 1;
    }
  }
  return { bad, fired, combo };
}

/**
 * 整回合解场规划：跑 A7（每个节点都是候选取手点），用 `clearPlanValue` 排叶，
 * 再用「出牌顺序」做二次排序，返回最优首步 + 完整动作序列。
 *
 * 为什么需要二次排序：L0 的判据是「有几张门槛牌真的吃到了连击」，而这件事只有
 * `moves` 里的出牌顺序能回答，叶值答不了。于是同一首步下的最优叶被 `fired`/`bad`
 * 重排一次；没有 `perFirst` 时（nodeCap 截断等）退回 A7 自己的 argmax。
 *
 * @param {object} start    回合起点的完整状态。
 * @param {object} ruleset  规则集。
 * @param {object} opts     `{ plan, cardsById, gate }`
 * @returns {{ index, value, rawValue, kitWaste, kitSpent, moves, orderBad, orderFired, nodes, ends, exact, ms, candidates }}
 */
export function planClear(start, ruleset, opts = {}) {
  const cfg = { ...CLEAR_PLAN, ...(opts.plan ?? {}) };
  const cardsById = opts.cardsById ?? null;
  const startCombo = comboOf(start);
  const startFoeHp = Number(start?.opponent?.health ?? 0) || 0;
  const startFoeAtkW = sumAtk(start?.opponent?.board);
  const ctx = {
    start,
    startCombo,
    startFoeHp,
    startFoeAtkW,
    hadEmblem: hasDeerEmblem(start),
    gate: Number(opts.gate ?? 0) || 0,
    // 斩杀窗口在**回合起点**判一次：窗口是「这回合可能打死」的能力问题，
    // 叶面（已经打完的局面）答不出来。默认关 ⇒ ctx.lethalWindow 恒 false。
    lethalWindow: cfg.lethalMode
      ? inLethalRange(start, ruleset, cfg.lethalMargin)
      : false,
    cfg,
  };

  const t0 = Date.now();
  const res = enumerateTurnEnds(start, ruleset, {
    valueFn: (s) => clearPlanValue(s, ctx),
    nodeCap: cfg.nodeCap,
    prune: 1,
    dedupe: 1,
    drawCap: 2,
    // 关掉 A7 自带的「敌方威胁折扣」：它按 opponentSwing 整体平移叶值，会与本文件的
    // L1 项打架（STATUS §8.9 记过这条：threatWeight 左右不了排序，只污染尺度）。
    threatWeight: 0,
    perFirst: cfg.perFirst,
  });

  // —— 二次排序：出牌顺序校验 ——
  // 同一个首步下的最优叶，若门槛牌顺序错，则整条线是「连击打满但没人受益」，
  // 按 `blankPlayPenalty` 扣掉。若没有 perFirst（nodeCap 截断等），退回 A7 自己的 argmax。
  let best = null;
  const candidates = [];
  if (res?.perFirst instanceof Map) {
    for (const [firstIdx, cand] of res.perFirst) {
      const ord = checkComboOrder(start, cand.moves, { cardsById, defaultGate: ctx.gate });
      // L2 不多交：按手段价值榜罚「用贵手段换小战果」。必须重放 moves —— 叶面看不出来。
      // 权重 0 时整段跳过：重放要走一遍 `applyActionLocally`，是这个函数的开销大头。
      const kit = cfg.kitWasteWeight
        ? kitWasteOf(start, cand.moves, { cardsById, ruleset, cfg })
        : { waste: 0, spent: 0, gained: 0, steps: 0 };
      // L0 的真正判据：吃到门槛的门槛牌张数（fired）与裸出的张数（bad）。
      // 叶值里的 `gatePenalty` 只是搜索期的软引导，这里才是硬账。
      const v2 = cand.v
        + ord.fired * cfg.firedBonus
        - ord.bad * cfg.blankPlayPenalty
        - kit.waste * cfg.kitWasteWeight;
      candidates.push({ firstIdx, v: cand.v, v2, ord, kit, depth: cand.depth, moves: cand.moves });
      if (!best || v2 > best.v2 || (v2 === best.v2 && cand.depth > best.depth)) {
        best = { firstIdx, v: cand.v, v2, ord, kit, depth: cand.depth, moves: cand.moves };
      }
    }
  }

  const ms = Date.now() - t0;
  if (!best) {
    return {
      index: res?.index ?? null,
      actions: null,
      value: res?.value ?? -Infinity,
      moves: res?.moves ?? [],
      orderBad: 0,
      nodes: res?.nodes ?? 0,
      ends: res?.ends ?? 0,
      exact: res?.exact !== false,
      ms,
      candidates,
    };
  }

  return {
    index: best.firstIdx,
    value: best.v2,
    rawValue: best.v,
    kitWaste: best.kit?.waste ?? 0,
    kitSpent: best.kit?.spent ?? 0,
    moves: best.moves ?? [],
    orderBad: best.ord.bad,
    orderFired: best.ord.fired,
    nodes: res?.nodes ?? 0,
    ends: res?.ends ?? 0,
    exact: res?.exact !== false,
    ms,
    candidates,
  };
}
