/**
 * 通用「斩杀上限」计算器。
 *
 * 只做一件事：给出**本回合这一方最多还能往对方主战者脸上砸多少伤害的上界**。
 * 调用方拿它跟对方当前生命比：落在范围内就展开全部可能去找击杀线，否则照原样跑。
 *
 * 为什么是「上界」而不是精确值：
 *   1. 精确值等于把整套规则再实现一遍，那才是真炸弹（两边引擎会漂移）。
 *   2. 上界偏高只会让搜索多跑几次（慢一点），不会让机器人打出错误动作；
 *      上界偏低才会漏掉击杀线。所以未知项一律**按能打脸处理**。
 *
 * 口径（与 core/legality.js 的 canHitLeader 同源，避免出现第三份规则）：
 *   - 场上随从：直接复用 leaderFaceDamage（守护/召唤失调/突进全部按真规则判）
 *   - 进化加成：每回合 1 次配额，进化 +2 攻、超进化 +3 攻，只加给**本来就能打脸**的随从
 *   - damageUp：每次攻击额外 N 点，按攻击次数乘
 *   - 手牌：按费用做 0/1 背包（PP 有限），只收「当回合真能打脸」的项——
 *     疾驰随从的攻击力、法术/护符里 to 落在打脸词表上的直伤
 *
 * 不含：土之秘术、墓地/牌库相关、需要指定敌方随从才生效的间接伤害。
 */

import { leaderFaceDamage, canHitLeader } from '../core/legality.js';
import { leaderDamageUpOf } from '../core/states.js';

/** 手牌/单位 keywords 里表示「当回合即可打脸」的标记。中文卡名与引擎标记都要认。 */
const STORM_NAME_RE = /疾驰|storm/i;
const HIT_LEADER_MARK_RE = /canHitLeader/i;

/** 直伤 op 里落在这些 to 上才算打主战者（词表见 core/effects.js 的 DAMAGE_TARGETS）。 */
const FACE_TARGETS = new Set(['enemyLeader', 'bothLeader', 'lowestLeader', 'enemyTargetRandom']);

const EVOLVE_ATK_BONUS = 2;
const SUPER_EVOLVE_ATK_BONUS = 3;

/** keywords 可能是数组也可能是字符串，值可能是中文卡面名也可能是引擎标记。 */
function keywordsOf(obj) {
  const kw = obj?.keywords;
  if (Array.isArray(kw)) return kw.map((k) => String(k));
  if (typeof kw === 'string') return [kw];
  return [];
}

/** 这张卡打出后当回合是否真的能直接攻击主战者。 */
function canHitLeaderRightAway(card) {
  for (const k of keywordsOf(card)) {
    if (STORM_NAME_RE.test(k)) return true;
    if (HIT_LEADER_MARK_RE.test(k)) return true;
  }
  if (card?.canHitLeader === true) return true;
  return false;
}

/**
 * 一张牌打出时能直接砸在对方主战者脸上的伤害。
 * amountSpec（"X 为本随从的攻击力"这类动态值）在求值前是 0，按 0 计——宁可低估数值，
 * 也不要把未知量当成确定伤害。
 */
function spellFaceDamage(card) {
  const onPlay = card?.effects?.onPlay;
  if (!onPlay) return 0;
  let total = 0;
  for (const d of Array.isArray(onPlay.damage) ? onPlay.damage : []) {
    if (!d || !FACE_TARGETS.has(String(d.to ?? ''))) continue;
    const amount = Number(d.amount);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const rawCount = Number(d.count);
    const count = Number.isFinite(rawCount) && rawCount > 0 ? rawCount : 1;
    total += amount * count;
  }
  return total;
}

/** 0/1 背包：给定费用预算求最大伤害（PP 最多十几点，DP 足够快）。 */
function knapsackBest(items, cap) {
  if (cap <= 0 || items.length === 0) return 0;
  const dp = new Array(cap + 1).fill(0);
  for (const it of items) {
    for (let c = cap; c >= it.cost; c -= 1) {
      const v = dp[c - it.cost] + it.dmg;
      if (v > dp[c]) dp[c] = v;
    }
  }
  return dp[cap];
}

/** 本回合这方还能额外拿到几次进化变形（规则是每回合 1 次，普通与超进化共用配额）。 */
function evolveQuota(me) {
  if (me?.evolvedThisTurn === true) return 0;
  const ep = Math.max(0, Number(me?.epRemaining) || 0);
  const sep = Math.max(0, Number(me?.sepRemaining) || 0);
  return ep + sep > 0 ? 1 : 0;
}

/**
 * 本回合能砸到对方主战者脸上的伤害上界。
 *
 * @param {import('../core/types.js').GameState} state
 * @param {object} [ruleset] 目前不参与计算，保留位置以免调用方签名分叉
 * @returns {number}
 */
export function maxLethalUpper(state, ruleset) { // eslint-disable-line no-unused-vars
  const me = state?.me ?? {};
  const opp = state?.opponent ?? {};
  if ((Number(opp?.health) || 0) <= 0) return 0;

  const dmgUp = Math.max(0, Number(leaderDamageUpOf(me)) || 0);
  const board = Array.isArray(me.board) ? me.board : [];

  // 1) 场上已经能打脸的攻击力。leaderFaceDamage 已经把守护、召唤失调、
  //    突进不能打脸这些真规则判过；它返回 0 时（含被守护挡住的情况）就整体记 0。
  const boardFaceBase = leaderFaceDamage(state);
  const attackers = boardFaceBase > 0
    ? board.filter((u) => (u?.health ?? 0) > 0 && canHitLeader(u)).length
    : 0;

  // 2) 进化加成：只加给本来就能打脸的随从。超进化点数优先（加成更高）。
  let evolveFace = 0;
  if (attackers > 0 && evolveQuota(me) > 0) {
    const sep = Math.max(0, Number(me?.sepRemaining) || 0);
    const evolvable = board.some((u) => (u?.health ?? 0) > 0 && canHitLeader(u) && u?.evolved !== true);
    if (evolvable) evolveFace = sep > 0 ? SUPER_EVOLVE_ATK_BONUS : EVOLVE_ATK_BONUS;
  }

  // 3) damageUp：每次打脸都额外吃一次
  const damageUpFace = dmgUp * attackers;

  // 4) 手牌的当回合打脸潜力，按 PP 做背包
  const pp = Math.max(0, Number(me?.resource) || 0) + Math.max(0, Number(me?.extraPp) || 0);
  const hand = Array.isArray(me.hand) ? me.hand : [];
  const items = [];
  const handAttackers = [];
  for (const c of hand) {
    const cost = Math.max(0, Number(c?.cost) || 0);
    if (cost > pp) continue;
    const type = String(c?.type ?? '');
    let dmg = 0;
    let isAttacker = false;
    if (type === 'follower' || type === 'unit') {
      const atk = Math.max(0, Number(c?.attack) || 0);
      if (atk > 0 && canHitLeaderRightAway(c)) {
        dmg = atk + dmgUp;
        isAttacker = true;
      }
    } else {
      const face = spellFaceDamage(c);
      // 只有确实能打脸的法术才吃 damageUp（它加的是"攻击伤害"，法术不享受）；
      // 这里保守起见不加，宁少不多。
      dmg = face;
    }
    if (dmg > 0) {
      if (isAttacker) handAttackers.push(items.length);
      items.push({ cost, dmg });
    }
  }

  // 进化配额是每回合 1 次、普通与超进化共用。场上没有随从吃掉它时，
  // 它可以给**手牌里新登场**的疾驰随从（「655 疾驰 + 超进化」就是靠这一项才进斩杀范围）。
  // 漏掉这一步会低估上界 ⇒ 漏击杀线；而上界偏高只让搜索多跑几次，所以这里必须补。
  if (evolveFace === 0 && handAttackers.length > 0 && evolveQuota(me) > 0) {
    const sep = Math.max(0, Number(me?.sepRemaining) || 0);
    const bonus = sep > 0 ? SUPER_EVOLVE_ATK_BONUS : EVOLVE_ATK_BONUS;
    // 配额只能给一只，给攻击力最高的那只——但费用预算有限，到底放不放它由背包决定，
    // 所以这里只回填伤害，不预设费用。
    let best = -1;
    for (const idx of handAttackers) {
      if (best < 0 || items[idx].dmg > items[best].dmg) best = idx;
    }
    if (best >= 0) items[best] = { cost: items[best].cost, dmg: items[best].dmg + bonus };
  }

  const handFace = knapsackBest(items, pp);

  return boardFaceBase + damageUpFace + evolveFace + handFace;
}

/**
 * 对方是否已经落进斩杀范围。
 * @param {import('../core/types.js').GameState} state
 * @param {object} [ruleset]
 * @param {number} [margin] 安全余量：大于 0 时更早进入斩杀模式
 * @returns {boolean}
 */
export function inLethalRange(state, ruleset, margin = 0) {
  const oppHp = Number(state?.opponent?.health);
  if (!Number.isFinite(oppHp) || oppHp <= 0) return false;
  return maxLethalUpper(state, ruleset) >= oppHp - Math.max(0, margin);
}
