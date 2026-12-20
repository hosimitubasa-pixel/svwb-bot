// 回合准备：采集之后的纯计算部分（无 IO、无 LLM）。
//
// 单独成文件是因为有两个调用方要用它：对局主循环，以及经验库的 A/B 验证。
// 留在 game-loop.js 里会让 verify → game-loop → store → verify 成环。
//
// 保持纯函数：经验库由调用方读好后传进来（传 null 表示「当作没有经验」），
// 这样验证器才能构造出「带经验 / 不带经验」两个只差一个变量的对照。

import { loadDecks } from '../knowledge/decks.js';
import { inferDecks, selectCounterplay } from '../knowledge/infer.js';
import { nativeCandidates } from '../core/native.js';
import { config } from '../../config.js';
import { summarize } from '../decide/heuristic.js';
import { renderTurn } from '../observe/render.js';
import { triggeredLessons } from '../memory/lessons.js';

/** 空经验库：A/B 验证里的对照组。 */
export const EMPTY_LIBRARY = { active: [], candidate: [], rejected: [] };

/**
 * 步骤 [1]~[5]：候选枚举、卡组推断、克制定位、prompt 渲染。
 *
 * ruleset 必须由调用方传入——core 不认识任何具体游戏，动作类型和数值门槛都在规则集里。
 *
 * @param {import('../core/types.js').GameState} state
 * @param {object} ruleset
 * @param {object} [lessonLib] 经验库；null/undefined 等价于没有可用经验
 */
export function prepareTurn(state, ruleset, lessonLib = null) {
  const t0 = Date.now();
  const lib = loadDecks();
  const inference = inferDecks(state, lib);
  const counterplay = selectCounterplay(inference, lib);
  const candidates = nativeCandidates(state, config.maxCandidates).map(({ next, ...candidate }) => ({
    ...candidate,
    summary: summarize(state, candidate.action, next, ruleset),
  }));

  // 只有触发条件成立的 active 经验才会进入 prompt
  // candidates 一并传下去：有的触发器（漏掉更优动作）必须看候选评分才能判定
  const triggered = triggeredLessons(state, ruleset, lessonLib, candidates);
  const lessonLines = triggered.map((t) => t.advice);

  const rendered = renderTurn(state, {
    inference,
    counterplay,
    candidates,
    ruleset,
    lessons: lessonLines,
  });

  return {
    lib,
    inference,
    counterplay,
    candidates,
    rendered,
    triggered,
    lessonLines,
    prepareMs: Date.now() - t0,
  };
}
