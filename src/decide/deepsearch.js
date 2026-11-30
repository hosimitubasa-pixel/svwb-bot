// 本回合最优（budgeted DFS）。
//
// 为什么这一步值得做：一个回合之内，局面是**单智能体、确定、完全可观测**的——
// 我的手牌、费用、场面全可见，对手在我的回合里没有任何行动窗口。所以「本回合
// 应该怎么打」有唯一正确答案，而这个答案只能靠穷举得到。rollout（`rollout.js`）
// 只是它的一个**贪心近似**：每步挑 scoreAction 最大的那张，走完就停。贪心
// 近视，穷举不近视。
//
// 实测的树规模（`tools/_probe-turn-tree.mjs`，24 局 250 个决策点）：
//   节点数 median 23 / p90 47,708 / p99 ≥200,000，6.8% 撞 200k 上限
//   ≤200 节点 64%，≤900 节点 72%，≤10,000 节点 82%
//   吞吐 6.3 万节点/秒（≈16 µs/节点）
// 也就是说：大半决策点**可以**在本回合内被精确解出来，但少数会指数爆炸。所以
// 必须带硬预算，且预算耗尽时**整体放弃**（回退到已知很强的 d=12 贪心 rollout），
// 不能拿一棵被砍掉一半的树的结果去用——截断树的最优值是下界，和完整树的最优
// 值不是一回事。
//
// ⚠️ 与 rollout 同一个前提：模拟走 `applyActionLocally`（浅模拟），它不结算
// 破坏/抽卡/关键词，所以深层局面是近似的。0 血随从会残留，`positionValue` 的
// alive 过滤负责兜住。搜索越深，这个近似越不可信——这也是为什么 maxDepth 不必
// 设大：本回合能打的牌数本身就被费用卡在 5~6 张。
//
// 也正因如此，这里**不做跨回合**搜索：对手手牌隐藏，枚举不出对手的真实选项，
// 加出来的深度都是我自己编的对手动作。

import { enumerateActions, applyActionLocally } from '../core/legality.js';
import { positionValue } from './heuristic.js';
import { opponentSwing } from './search.js';

export const DEEP = {
  /** 单次决策允许展开的节点数上限。800 ≈ 13 ms（M4 的每步预算）。 */
  nodeCap: 800,
  /** 深度上限。本回合可打牌数受费用限制，正常 5~6 张封顶；这里只防异常局面。 */
  maxDepth: 12,
  /** 对手反击折算，与 search.js / rollout.js 同值，保证叶值与 A3~A6 同量纲。 */
  threatWeight: 0.5,
  /** 与 VALUE.lethal 同量级。 */
  lethal: 1000,
};

/** 结束回合的动作名由规则集声明，不硬编码字面量（与 rollout.js 同口径）。 */
function endTurnType(ruleset) {
  return (
    Object.entries(ruleset?.raw?.actionTypes ?? {}).find(([k, v]) => !k.startsWith('_') && v?.alwaysLegal)?.[0] ??
    'END_TURN'
  );
}

/**
 * 本回合穷举最优。
 *
 * 语义约定：「停手」不是一个动作，而是每个节点都有的一个**选项**——它的值就是
 * `Φ(当前局面)`。所以 END_TURN 不参与模拟（`legality.js` 会翻转手方、跑整套
 * 回合结束结算，既贵又会把状态切成对手视角），只作为 `stopVal` 参与比较。这
 * 与 rollout.js 里「遇到 END_TURN 就停而不应用」是同一条理由。
 *
 * @param {import('../core/types.js').GameState} state
 * @param {object} ruleset
 * @param {{nodeCap?: number, maxDepth?: number, threatWeight?: number}} [opts]
 * @returns {{aborted: boolean, index: number, value: number, nodes: number, depth: number}}
 *   `aborted: true` 表示预算耗尽、结果不可用——调用方必须回退，不能使用 `index`。
 */
export function solveTurn(state, ruleset, opts = {}) {
  const nodeCap = Math.max(1, Math.trunc(Number(opts.nodeCap ?? DEEP.nodeCap) || 0));
  const maxDepth = Math.max(1, Math.trunc(Number(opts.maxDepth ?? DEEP.maxDepth) || 0));
  const threatWeight = Number(opts.threatWeight ?? DEEP.threatWeight);
  const endType = endTurnType(ruleset);

  let nodes = 0;
  let aborted = false;
  let deepest = 0;

  /** 叶值 = Φ + 对手反击下界，与 scoreCandidatesRollout 的收尾逐项一致。 */
  const leafValue = (st) => {
    // opts.valueFn 存在时用它替换 positionValue（R3 的 Φ+λV 叶值）。量纲必须与
    // positionValue 一致——bench 的 r12mix 就是 positionValue + λ·V，同量纲。
    // 不传则完全走原路，行为与改动前逐位一致。
    let v = typeof opts.valueFn === 'function' ? opts.valueFn(st) : positionValue(st, opts);
    if (Math.abs(v) < DEEP.lethal) {
      const swing = opponentSwing(st);
      v = swing.lethal ? v - DEEP.lethal : v - swing.gain * threatWeight;
    }
    return v;
  };

  /** 返回该子树的最优值。节点预算一旦超支就向上冒泡作废整次搜索。 */
  function dfs(cur, depth) {
    if (aborted) return -Infinity;
    nodes += 1;
    if (nodes > nodeCap) {
      aborted = true;
      return -Infinity;
    }
    if (depth > deepest) deepest = depth;

    // 「现在停手」永远是一个合法选项，它的值就是当前局面本身。
    const stopVal = leafValue(cur);
    if (depth >= maxDepth) return stopVal;

    let acts;
    try {
      acts = enumerateActions(cur, ruleset);
    } catch {
      return stopVal;
    }
    if (!Array.isArray(acts) || acts.length === 0) return stopVal;

    let best = stopVal;
    for (const action of acts) {
      if (action?.type === endType) continue;
      let next;
      try {
        next = applyActionLocally(cur, action, ruleset);
      } catch {
        continue;
      }
      const v = dfs(next, depth + 1);
      if (aborted) return -Infinity;
      if (v > best) best = v;
    }
    return best;
  }

  let actions;
  try {
    actions = enumerateActions(state, ruleset);
  } catch {
    return { aborted: false, index: -1, value: -Infinity, nodes: 0, depth: 0 };
  }
  if (!Array.isArray(actions) || actions.length === 0) {
    return { aborted: false, index: -1, value: -Infinity, nodes: 0, depth: 0 };
  }

  // 斩杀短路（opts.lethalPlan，默认关）：能纯靠现有随从打脸致死时不需要搜索。
  //
  // 判据与 search.js 的 applyLethalPlan 同源：enumerateActions 在对手有守护时
  // 不产出 LEADER 目标，而每个随从一回合只攻击一次，所以
  //     Σ 打脸攻击力 >= 对手血量  ⇒  全打脸必然斩杀。
  //
  // 这里比 A0 那边**更需要**它：斩杀局面恰恰是攻击者最多、树最大的局面
  // （8 个攻击者 ≈ 8! 条序列），nodeCap 会在这一档直接被撑爆，而一旦撑爆
  // solveTurn 就整体放弃（aborted），于是「最该赢的局面」反而交给贪心兜底。
  // 实测 52 次明确斩杀机会里 42 次（80.8%）就是这么废掉的。
  if (opts.lethalPlan) {
    const oppHp = Number(state?.opponent?.health) || 0;
    const board = Array.isArray(state?.me?.board) ? state.me.board : [];
    let lb = 0;
    let faceIdx = -1;
    for (let i = 0; i < actions.length; i += 1) {
      const a = actions[i];
      if (a?.type !== 'ATTACK' || a.targetKind !== 'LEADER') continue;
      lb += Math.max(0, Number(board[a.attackerIndex]?.attack) || 0);
      if (faceIdx < 0) faceIdx = i;
    }
    if (faceIdx >= 0 && oppHp > 0 && lb >= oppHp) {
      return { aborted: false, index: faceIdx, value: DEEP.lethal, nodes: 0, depth: 0 };
    }
  }

  // 顶层单独展开：要记住**第一步**是谁，而不只是子树的最优值。
  let bestIdx = -1;
  let bestVal = -Infinity;
  let endIdx = -1;
  for (let i = 0; i < actions.length; i += 1) {
    const action = actions[i];
    if (action?.type === endType) {
      endIdx = i;
      continue;
    }
    let next;
    try {
      next = applyActionLocally(state, action, ruleset);
    } catch {
      continue;
    }
    const v = dfs(next, 1);
    if (aborted) break;
    if (v > bestVal) {
      bestVal = v;
      bestIdx = i;
    }
  }

  if (aborted) {
    return { aborted: true, index: -1, value: -Infinity, nodes, depth: deepest };
  }

  // 停手与所有首步在同一量纲上比较（stopVal 就是「一步都不打」的子树值）。
  const stopVal = leafValue(state);
  if (stopVal > bestVal || bestIdx < 0) {
    if (endIdx >= 0) return { aborted: false, index: endIdx, value: stopVal, nodes, depth: deepest };
    // 规则集没给出 END_TURN 名字（不该发生）：退化为最后一个候选，与既有
    // pickFactory 的越界兜底同口径，但把值改成 stopVal 以免上层误判。
    return { aborted: false, index: actions.length - 1, value: stopVal, nodes, depth: deepest };
  }

  return { aborted: false, index: bestIdx, value: bestVal, nodes, depth: deepest };
}
