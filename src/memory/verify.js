// A/B 验证器：决定一条候选经验能不能生效。
//
// 这是防止「AI 用自己编的教训把自己带偏」的闸门（见 store.js 顶部设计约束）。
//
// 方法：在**触发该经验的同一个局面**上，带经验与不带经验各跑一次 LLM，
//       用本地裁判（judge.js）给两边的计划打分，带经验那边必须稳定更好才放行。
//
// ⚠️ 三个必须守住的纪律：
//   1. LLM 有随机性（temperature 0.2），单次比较会误判。必须交叉多轮取平均。
//   2. 不确定时**不动**。宁可让经验停在 candidate，也不要凭噪声升级——
//      错误因果一旦进了 prompt，会持续污染此后所有决策。
//   3. 两侧必须走同一条 prepareTurn，唯一变量只能是经验库；
//      否则差异可能来自候选集或卡组推断的变化，而不是这条经验。

import { decideWithLLM } from '../decide/llm-decider.js';
import { prepareTurn, EMPTY_LIBRARY } from '../loop/prepare.js';
import { evaluatePlan } from './judge.js';
import { TRIGGERS } from './lessons.js';

/**
 * 在一个局面上跑一次决策，返回计划与得分。
 * lessonLib 是唯一变量：EMPTY_LIBRARY 是对照组。
 */
async function runOnce(state, ruleset, lessonLib) {
  const ctx = prepareTurn(state, ruleset, lessonLib);
  const decision = await decideWithLLM(ctx.rendered, ctx.candidates);

  if (decision.degraded) {
    return {
      degraded: true,
      note: decision.note,
      plan: [],
      score: -Infinity,
      candidateIds: ctx.candidates.map((c) => c.id),
      injected: ctx.lessonLines,
    };
  }

  const judged = evaluatePlan(state, decision.plan, ctx.candidates, ruleset);
  return {
    degraded: false,
    plan: decision.plan,
    reason: decision.reason,
    score: judged.score,
    latencyMs: decision.latencyMs,
    candidateIds: ctx.candidates.map((c) => c.id),
    injected: ctx.lessonLines,
  };
}

/**
 * 对一条候选经验做 A/B 验证。
 *
 * @param {object} lesson     候选经验（含 trigger 和 text）
 * @param {object} ctx        { state, ruleset }
 * @param {object} opts       { rounds, margin }
 * @returns {Promise<{verdict: 'promote'|'reject'|'inconclusive', evidence: object}>}
 */
export async function verifyLesson(lesson, { state, ruleset }, { rounds = 3, margin = 0.5 } = {}) {
  if (!ruleset) throw new Error('verifyLesson 需要 ruleset');

  // 触发条件必须真的成立，否则这次比较没有意义——经验在不相关的局面上不该被检验
  const trig = TRIGGERS[lesson.trigger];
  if (!trig) {
    return { verdict: 'inconclusive', evidence: { reason: `未知触发器 ${lesson.trigger}` } };
  }
  // 有的触发器（missed_best_action）要读候选评分才能判定，所以必须把候选一并传下去，
  // 否则它的 test 永远返回 null，这条经验就永远停在 candidate、永远验证不了。
  // 候选只由局面和规则集决定、不受经验库影响，所以这里用空库算，与后面 A/B 两侧同源。
  const probe = prepareTurn(state, ruleset, EMPTY_LIBRARY);
  const facts = trig.test(state, ruleset, probe.candidates);
  if (!facts) {
    return { verdict: 'inconclusive', evidence: { reason: '该局面不触发此经验，无法验证' } };
  }

  const withLib = { active: [{ ...lesson, status: 'active' }], candidate: [], rejected: [] };

  const samples = [];
  const aScores = [];
  const bScores = [];

  // 交叉进行 A/B/A/B，而不是先跑完所有 A 再跑所有 B——
  // 这样即使 API 在两次之间变慢或抖动，也不会系统性地偏向某一侧。
  for (let i = 0; i < rounds; i += 1) {
    const a = await runOnce(state, ruleset, EMPTY_LIBRARY);
    const b = await runOnce(state, ruleset, withLib);
    samples.push({ round: i, a, b });
    if (Number.isFinite(a.score)) aScores.push(a.score);
    if (Number.isFinite(b.score)) bScores.push(b.score);
  }

  // 健全性检查：经验不该改变候选集（候选只由局面和规则集决定）。
  // 真变了说明 prepareTurn 里混进了不该受经验影响的逻辑，此时的比较结果不可信。
  const [first, ...rest] = samples;
  const candidateDrift = rest.some(
    (s) => s.a.candidateIds.join(',') !== first.a.candidateIds.join(','),
  );

  if (!aScores.length || !bScores.length) {
    return {
      verdict: 'inconclusive',
      evidence: { reason: '有效样本不足（LLM 降级或计划不可执行）', samples },
    };
  }

  const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
  const meanA = mean(aScores);
  const meanB = mean(bScores);
  const delta = meanB - meanA;

  // 每一轮的差值（只在两侧都有效时计入）
  const deltas = samples
    .filter((s) => Number.isFinite(s.a.score) && Number.isFinite(s.b.score))
    .map((s) => s.b.score - s.a.score);
  const worst = deltas.length ? Math.min(...deltas) : 0;

  let verdict = 'inconclusive';
  if (delta >= margin && worst >= 0) verdict = 'promote';
  else if (delta <= -margin) verdict = 'reject';

  return {
    verdict,
    evidence: {
      rounds,
      margin,
      facts,
      candidateDrift,
      meanWithout: Number(meanA.toFixed(2)),
      meanWith: Number(meanB.toFixed(2)),
      delta: Number(delta.toFixed(2)),
      worstRoundDelta: Number(worst.toFixed(2)),
      withoutPlans: samples.map((s) => s.a.plan),
      withPlans: samples.map((s) => s.b.plan),
      withoutReasons: samples.map((s) => s.a.reason),
      withReasons: samples.map((s) => s.b.reason),
      injected: samples[0]?.b.injected ?? [],
    },
  };
}
