// 计划裁判：给一个「动作 id 序列」打分。
//
// 为什么需要它：启发式的 scoreAction 是**单步增量分**，只能回答「这一个动作好不好」。
// 但 LLM 交回来的是一串计划（最多 maxPlanSteps 步），要判断整串计划的好坏，
// 必须逐步推演再累加——否则 A/B 验证没有可比的数量。
//
// ⚠️ 裁判用的是同一个 scoreAction，所以它和「启发式兜底」同源。
//    这意味着它适合回答「LLM 的计划有没有明显偏离本地算得出的好棋」，
//    不适合回答「哪种打法长期胜率更高」——后者需要真实对局，见 docs/architecture.md。

import { applyActionLocally } from '../core/legality.js';
import { scoreAction } from '../decide/heuristic.js';

/**
 * 逐步推演一个计划并累加得分。
 *
 * 任何一步失败（动作不在候选里、本地推演抛错）都立即停止并记原因——
 * 部分执行的成功不该被当成整个计划的价值，那会奖励「计划写得长」。
 *
 * @returns {{score: number, steps: number, failedAt: string|null, reason: string|null, finalState: object|null}}
 */
export function evaluatePlan(state, plan, candidates, ruleset) {
  if (!ruleset) throw new Error('evaluatePlan 需要 ruleset：动作推演由规则集驱动');
  let cur = state;
  let total = 0;
  let steps = 0;

  for (const id of plan) {
    const cand = candidates.find((c) => c.id === id);
    if (!cand) {
      return { score: -Infinity, steps, failedAt: id, reason: 'not_in_candidates', finalState: null };
    }
    let next;
    try {
      next = applyActionLocally(cur, cand.action, ruleset);
    } catch (e) {
      return {
        score: -Infinity,
        steps,
        failedAt: id,
        reason: `simulate_failed: ${e.message}`,
        finalState: null,
      };
    }
    total += scoreAction(cur, cand.action, next);
    cur = next;
    steps += 1;
  }

  return { score: total, steps, failedAt: null, reason: null, finalState: cur };
}

/**
 * 比较两个计划。返回正数表示 a 更好。
 * 分数不可比时（任一方不可执行）返回 0 —— 不因为「对方崩了」就算自己赢，
 * 否则会把「写了个跑不通的计划」也奖励成改进。
 */
export function comparePlans(state, planA, planB, candidates, ruleset) {
  const a = evaluatePlan(state, planA, candidates, ruleset);
  const b = evaluatePlan(state, planB, candidates, ruleset);
  if (!Number.isFinite(a.score) || !Number.isFinite(b.score)) {
    return { delta: 0, a, b, comparable: false };
  }
  return { delta: a.score - b.score, a, b, comparable: true };
}
