// LLM 决策层：候选集约束下的动作选择。
//
// 不变量 I2 的第二个实现点：LLM 的输出被强制校验在候选集内，
// 任何越界编号都视为无输出 → 降级。它没有能力产生非法动作。

import { chatJSON } from '../llm/deepseek.js';
import { config, llmAvailable } from '../../config.js';

const SYSTEM_PROMPT = `你是《影之诗：超凡世界》的对局决策助手。你只能从给定的候选动作编号中选择，绝不能发明动作。

输出要求：只输出一个 JSON 对象，格式为 {"plan": ["A1","A2"], "reason": "一句话理由"}
- plan: 按执行顺序排列的候选编号，1 到 ${config.maxPlanSteps} 步
- reason: 不超过 60 字，只写核心判断

决策纪律：
1. 标有 (推断) / (未知) 的信息不是事实，不要基于它做确定性推断
2. 优先次序：本回合能斩杀 > 避免下回合被斩杀 > 换到更高的场面价值 > 长期资源
3. 资源没用完不一定是错的；为了用完资源而做亏交换是错的
4. 不确定时选择稳健动作，不要赌博式操作
5. 若局面中出现「本局经验」段落，那是此前对局中经 A/B 验证过的结论，优先于上述通用纪律`;

/**
 * 让 LLM 在候选集中做选择。
 *
 * 任何失败路径（未启用 / 无 key / 超时 / 网络错误 / JSON 非法 / 编号越界）
 * 都返回 degraded: true，由 loop 层降级到启发式 top1。
 *
 * @returns {Promise<{plan: string[], reason: string, degraded: boolean, note?: string, raw?: string, latencyMs: number}>}
 */
export async function decideWithLLM(rendered, candidates) {
  const fallback = (note) => ({
    plan: [],
    reason: '',
    degraded: true,
    note,
    latencyMs: 0,
  });

  if (!llmAvailable()) return fallback('llm_disabled_or_no_key');

  const validIds = new Set(candidates.map((c) => c.id));
  const user = `${rendered}\n\n请从上述候选中选出本回合的动作序列，只输出 JSON。`;

  let resp;
  try {
    resp = await chatJSON({ system: SYSTEM_PROMPT, user });
  } catch (e) {
    return fallback(`llm_error: ${e.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(resp.text);
  } catch {
    return { ...fallback('json_parse_failed'), raw: resp.text, latencyMs: resp.latencyMs };
  }

  const plan = Array.isArray(parsed.plan) ? parsed.plan.map(String) : [];
  if (plan.length === 0) {
    return { ...fallback('empty_plan'), raw: resp.text, latencyMs: resp.latencyMs };
  }

  // 越界编号：直接判为无效输出，不做「猜一个最近的」这种容错
  const invalid = plan.filter((p) => !validIds.has(p));
  if (invalid.length > 0) {
    return {
      ...fallback(`invalid_action_ids: ${invalid.join(',')}`),
      raw: resp.text,
      latencyMs: resp.latencyMs,
    };
  }

  const trimmed = plan.slice(0, config.maxPlanSteps);
  return {
    plan: trimmed,
    reason: String(parsed.reason ?? '').slice(0, 120),
    degraded: false,
    raw: resp.text,
    latencyMs: resp.latencyMs,
  };
}

/** 降级路径：取启发式最高分（END_TURN 除外，除非它是唯一选择）。 */
export function fallbackPlan(candidates) {
  const best = candidates.find((c) => c.action.type !== 'END_TURN') ?? candidates[0];
  return best ? [best.id] : [];
}
