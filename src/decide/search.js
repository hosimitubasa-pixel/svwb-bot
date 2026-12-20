// 教师策略：把「候选打分 + 选一个」这件事收敛到一处，给 M2 的 BC 用。
//
// 两个模式，差别只有一项前瞻：
//   heuristic —— 就是 `heuristic.js` 的单步评分，M2 的**蒸馏来源**。
//   search    —— 单步评分 **减去**「我做完这一步之后，对手下回合用现有场面
//                能换回多少」。M2 的**验收对手**。
//
// 为什么验收不能拿同一个教师来评：学生是对着 heuristic 蒸出来的，拿它自己
// 去评，评的是「像不像」而不是「强不强」。一个只学到七成模仿率的学生，
// 在同款教师面前常能刷到九成以上胜率——因为二者的系统性偏差完全同向：
// 同一个空场、同一张该留的牌，师生会一起犯同样的错。只有换一个**强在教师
// 看不见的地方**的对手，胜率才在测「学到了策略」而不是「学到了这个函数的怪癖」。
//
// 1-ply 只加一件事，因为 heuristic 对「留下的场面」几乎无感：打出一张 3/3
// 记 +6 分，无论这个 3/3 是站在会被对面 5/5 白吃的空场上，还是站在一串守护
// 后面。前者下回合净亏、后者净赚，而单步分数分不出来——这一项就是补这个盲。
//
// 对手的**手牌不可见**（投影里只有 `handCount`），所以对手侧不做真实枚举，
// 只推演「现有随从的贪心攻击序列」。这不是为了省事：评估时学生看到的也是
// 同一份投影，给教师多喂对手手牌等于让它偷看，胜率会虚高，而且这条信息
// 学生永远学不到——那 55% 的门槛就变成了测「教师作弊了多少」。

import { enumerateActions, applyActionLocally } from '../core/legality.js';
import { scoreAction, boardValue } from './heuristic.js';
import { deerEotPool, projectEotFoeHealth } from './te-leaf.js';

const POLICY = {
  argmax: 'argmax',
  sample: 'sample',
  explore: 'explore',
};

/** 前瞻项权重与量纲。与 `heuristic.js` 的 VALUE 同量纲（1 攻 = 1.5，1 血 = 0.5）。 */
const SEARCH = {
  /** 威胁折算：对手下回合的净收益按这个比例从我方分数里扣。 */
  threatWeight: 0.5,
  /** 打脸对**我方**的定价。比 `VALUE.faceDamage`(0.8) 高：对手打脸还会推进它的斩杀线。 */
  faceAgainstMe: 1.1,
  /** 打残不收掉的价值比例（血量掉了，威胁还在，不能按全价计）。 */
  maimRatio: 0.25,
  /** 斩杀判定阈值，与 `heuristic.js` 的 VALUE.lethal 同量级。 */
  lethal: 1000,
  /** 确认能斩杀时给打脸动作的加分。必须压过任何可想象的场面价值——
   *  否则「解掉一个 4/5 随从」的分（约 9.5）会盖过「打脸 5 点」（约 6.8），
   *  于是明明当回合就能赢却去解场。 */
  lethalPlanBonus: 5000,
  /** 温度采样的下限，防止分数全等时除零。 */
  minTemperature: 0.75,
};

/**
 * 斩杀短路：当回合**纯靠现有随从打脸**就已足够致死时，把所有打脸动作抬到最高分。
 *
 * 判据为什么是硬的：`enumerateActions` 在对手有守护时不会产出 `targetKind:'LEADER'`
 * 的攻击（legality.js 的 attackableIndices 会先返回守护者），所以这张表里出现的
 * 打脸动作**确实**打得到主战者；而每个随从一回合只能攻击一次，因此
 * `Σ 这些随从的攻击力 ≥ 对手血量` ⇒ 全部打脸必然斩杀。
 *
 * 它补的是 Φ 的结构性缺口：`VALUE.lethal` 只是终局标记（血量已 ≤0 才触发），
 * 单步 delta 打分看不见「再打 N 点就赢了」，所以任何 faceDamage 常数都无法保证
 * 在斩杀线前优先打脸——对手随从越超模，解场分越高。
 *
 * @param {object} state 当前局面（我方行动中）
 * @param {Array} actions `enumerateActions` 的结果
 * @param {Float64Array} scores 原地抬分
 * @returns {boolean} 是否识别出可执行的斩杀
 */
export function applyLethalPlan(state, actions, scores) {
  const oppHp = Number(state?.opponent?.health) || 0;
  if (oppHp <= 0) return false;
  const board = Array.isArray(state?.me?.board) ? state.me.board : [];
  let lb = 0;
  const faceIdx = [];
  for (let i = 0; i < actions.length; i += 1) {
    const a = actions[i];
    if (a?.type !== 'ATTACK' || a.targetKind !== 'LEADER') continue;
    lb += Math.max(0, Number(board[a.attackerIndex]?.attack) || 0);
    faceIdx.push(i);
  }
  if (faceIdx.length === 0 || lb < oppHp) return false;
  for (const i of faceIdx) scores[i] += SEARCH.lethalPlanBonus;
  return true;
}

const hasKeyword = (unit, en, zh) =>
  (Array.isArray(unit?.grants) && unit.grants.includes(en)) ||
  (Array.isArray(unit?.keywords) && unit.keywords.includes(zh));

const unitValue = (unit) => boardValue([unit]);
const aliveUnits = (board) => (Array.isArray(board) ? board.filter((u) => (u?.health ?? 0) > 0) : []);

/**
 * 推演「对手下回合用现有随从能赚多少」（对手视角，越大对我越糟）。
 *
 * 贪心而非枚举：对手每个随从按攻击力降序，各自挑当前最赚的目标。真实的
 * 对手还会花手牌、会为下下回合留随从，这些都不可见——所以这里算的是
 * 「我留给它多少免费收益」，是一个**下界**。用它做候选间的相对比较足够：
 * 我方两个候选的差别通常就在「留下什么场面」上。
 *
 * @returns {{gain: number, lethal: boolean}} gain 为对手净收益，lethal 表示推演后我方血量归零
 */
export function opponentSwing(next) {
  const mine = aliveUnits(next?.me?.board).map((u) => ({ ...u }));
  // 回合末投影：叶面常停在「我方还在行动」的中间态，此时冰界鹿王 10714120 的
  // `onTurnEnd`（按自身攻击力分配伤害）还没结算。不投影的话，靠鹿王扫场解干净
  // 的路线会被按**满场**敌人判成必死（吃 −1000），于是「出鹿王解场」永远输给
  // 「出个守护硬挡」。只做纯读投影，不跑 `END_TURN`（那会真的把回合翻过去）。
  const foeBoard = Array.isArray(next?.opponent?.board) ? next.opponent.board : [];
  const eotPool = next?.activePlayer === 'me' ? deerEotPool(next?.me?.board) : 0;
  const hpOverlay = eotPool > 0 ? projectEotFoeHealth(foeBoard, eotPool) : null;
  const theirs = foeBoard
    .map((u, i) => ({ ...u, health: hpOverlay ? hpOverlay[i] : (u?.health ?? 0) }))
    .filter((u) => (u?.health ?? 0) > 0)
    .sort((a, b) => (b.attack ?? 0) - (a.attack ?? 0));
  const leaderHp = Number(next?.me?.health ?? 0);

  let hp = leaderHp;
  let gain = 0;
  // 血量归零之后就不用再算了：这已经不是分数问题，是输了。
  const lethal = () => hp <= 0;

  for (const attacker of theirs) {
    if (lethal()) break;
    const atk = Math.max(0, Number(attacker.attack) || 0);
    if (atk <= 0 || (attacker.health ?? 0) <= 0) continue;

    // 守护必须先进攻：对手的随从只能打守护，或打主战者（守护在场时不能）。
    const guards = mine.filter((u) => (u.health ?? 0) > 0 && hasKeyword(u, 'guard', '守护'));
    const targets = guards.length > 0 ? guards : aliveUnits(mine);

    let best = null;
    for (const target of targets) {
      const targetHp = Math.max(0, Number(target.health) || 0);
      const killed = atk >= targetHp;
      // 反伤：目标活着就按它的攻击力回敬。毁灭（destroy）无视血量，这里不建模——
      // 它是随从的**攻击**被结算时的一次性词条，双方都可能有，折算进定价反而更糊。
      const back = Math.max(0, Number(target.attack) || 0);
      const attackerDies = back >= (attacker.health ?? 0);
      const killedValue = killed
        ? unitValue(target)
        : unitValue(target) * SEARCH.maimRatio * (atk / Math.max(1, targetHp));
      const lossValue = attackerDies ? unitValue(attacker) : 0;
      const g = killedValue - lossValue;
      if (!best || g > best.g) best = { g, target, killed, attackerDies };
    }

    // 打脸：只有没有守护挡路时才可选。脸伤按 faceAgainstMe 计价。
    const faceGain = guards.length > 0 ? -Infinity : atk * SEARCH.faceAgainstMe;

    if (faceGain > (best?.g ?? -Infinity)) {
      hp -= atk;
      gain += faceGain;
      continue;
    }
    if (!best) continue;

    gain += best.g;
    if (best.killed) best.target.health = 0;
    else best.target.health = Math.max(0, (best.target.health ?? 0) - atk);
    if (best.attackerDies) attacker.health = 0;
  }

  return { gain, lethal: lethal() };
}

/**
 * 给候选表逐项打分。返回的 `scores` 与 `actions` **同序**，`actions` 就是
 * `enumerateActions` 的原表——不能排序，因为观测编码（`obs.js`）用的也是
 * 这个顺序，训练标签必须按下标对齐。
 *
 * @param {import('../core/types.js').GameState} state
 * @param {object} ruleset
 * @param {'heuristic'|'search'} mode
 * @param {object} [opts] 权重覆盖，原样透传给 `scoreAction`。不传就是默认表 ——
 *   传它是为了让 A0 形态也能用调优后的权重做镜像对比（同规则、只换表）。
 * @returns {{actions: Array, scores: Float64Array, nexts: Array}}
 */
export function scoreCandidates(state, ruleset, mode = 'heuristic', opts) {
  const actions = enumerateActions(state, ruleset);
  const scores = new Float64Array(actions.length);
  const nexts = new Array(actions.length);

  for (let i = 0; i < actions.length; i += 1) {
    const action = actions[i];
    let next;
    try {
      next = applyActionLocally(state, action, ruleset);
    } catch {
      // 浅模拟失败不致命：退化为零分候选，和不合法性区分开（后者根本不会出现在表里）。
      next = state;
    }
    nexts[i] = next;
    const base = scoreAction(state, action, next, opts);
    if (mode !== 'search') {
      scores[i] = base;
      continue;
    }
    // 斩杀/自杀这类极端分不再修正：那已经超出「势」的范畴，加减 10 分没意义。
    if (Math.abs(base) >= SEARCH.lethal) {
      scores[i] = base;
      continue;
    }
    const swing = opponentSwing(next);
    scores[i] = swing.lethal ? base - SEARCH.lethal : base - swing.gain * SEARCH.threatWeight;
  }

  // 斩杀短路默认关闭（新行为默认关，向后兼容）：由 opts.lethalPlan 显式开启。
  if (opts?.lethalPlan) applyLethalPlan(state, actions, scores);

  return { actions, scores, nexts };
}

/** 下标 argmax；平分取靠前的那个（与 `buildCandidates` 的 sort 稳定性一致）。 */
export function argmaxIndex(scores) {
  let best = 0;
  for (let i = 1; i < scores.length; i += 1) if (scores[i] > scores[best]) best = i;
  return best;
}

/**
 * 按行为策略挑一个下标。
 *
 * 三种策略服务于不同目的，**不能混用**：
 *   argmax  —— 教师示范本身，标签就该是这个。
 *   sample  —— 温度采样。分数差得远时仍会挑到第二、第三好的动作，
 *              目的是让数据集看到「非最优路线之后的世界」，否则学生只见过
 *              教师选出来的那一条轨迹。
 *   explore —— 均匀随机（含明显坏的动作）。它产的样本**接近噪声**，比例必须压小。
 *
 * @param {Float64Array|number[]} scores
 * @param {{policy?: string, temperature?: number, rng?: () => number}} [opts]
 */
export function chooseIndex(scores, opts = {}) {
  const { policy = POLICY.argmax, temperature = 1, rng = Math.random } = opts;
  const n = scores.length;
  if (n === 0) return -1;
  if (n === 1) return 0;
  if (policy === POLICY.explore) return Math.min(n - 1, Math.floor(rng() * n));

  const best = argmaxIndex(scores);
  if (policy !== POLICY.sample) return best;

  // 分数尺度跨几个数量级（斩杀 1000，普通 0~20），先平移到「最好=0」再按相对
  // 温差缩放，否则温度对一切非极端动作都等于 0（softmax 退化成 argmax）。
  const top = scores[best];
  const spread = Math.max(1, Math.abs(top - scores[0]), Math.abs(top - scores[n - 1]));
  const t = Math.max(SEARCH.minTemperature, Number(temperature) || 1) * (spread / 3);
  let sum = 0;
  const w = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    w[i] = Math.exp((scores[i] - top) / t);
    sum += w[i];
  }
  let r = rng() * sum;
  for (let i = 0; i < n; i += 1) {
    r -= w[i];
    if (r <= 0) return i;
  }
  return n - 1;
}

/**
 * 一次到位：枚举 → 打分 → 选择。
 * @returns {{action: Object, index: number, actions: Array, scores: Float64Array, mode: string}}
 */
export function decide(state, ruleset, opts = {}) {
  const mode = opts.mode ?? 'heuristic';
  const { actions, scores } = scoreCandidates(state, ruleset, mode);
  const index = chooseIndex(scores, opts);
  return { action: actions[index] ?? null, index, actions, scores, mode };
}

export const POLICIES = POLICY;
export const SEARCH_VALUE = SEARCH;
