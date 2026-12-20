// 对局循环：时序编排 + 限时 + 降级 + 落盘。
// 不含任何策略逻辑——这里只负责「按 docs/architecture.md 第 3 节的时序把模块串起来」。

import { pathToFileURL } from 'node:url';

import { createAdapter, assertNoHiddenInfo } from '../adapter/index.js';
import { loadRuleset } from '../knowledge/ruleset.js';
import { decideWithLLM, fallbackPlan } from '../decide/llm-decider.js';
import { createRolloutPicker } from '../decide/native-rollout.js';
import { simulateAction, validateAction } from '../core/native.js';
import { MatchMemory, loadLessons } from '../memory/store.js';
import { buildDeployOpts, runTurnWithDeploy, resolveDeployModelPath, deployLambda } from '../decide/deploy.js';
import { prepareTurn } from './prepare.js';
import { config, llmAvailable } from '../../config.js';

/**
 * 步骤 [7]：逐步执行 + 每步重校验。
 *
 * 每一步都重新读状态再校验——因为 LLM 的第 3 步往往建立在前两步的预期结果上，
 * 实际执行后局面可能已经偏离（见 docs/architecture.md 第 3 节）。
 */
export async function executePlan(adapter, plan, candidates, ruleset) {
  const executed = [];
  const results = {};
  for (const id of plan) {
    const cand = candidates.find((c) => c.id === id);
    if (!cand) {
      results[id] = 'not_in_candidates';
      break;
    }
    const state = assertNoHiddenInfo(await adapter.readState());
    const v = validateAction(state, cand.action, ruleset);
    if (!v.ok) {
      results[id] = v.reason; // 通常为 illegal_stale_state → 触发重规划
      break;
    }
    const r = await adapter.doAction(cand.action);
    results[id] = r.ok ? 'ok' : `engine_rejected: ${r.note ?? ''}`;
    executed.push(id);
    if (!r.ok) break;
  }
  return { executed, results };
}

/**
 * 跑一个回合的完整决策。
 * @param {import('../core/types.js').GameState} state
 * @param {{adapter: Object, memory?: MatchMemory, dry?: boolean, ruleset: Object, lessonLib?: Object}} opts
 *   lessonLib 省略时从磁盘读经验库；显式传 null 表示「当作没有经验」（A/B 的对照组）。
 */
export async function runTurn(state, { adapter, memory, dry = false, ruleset, lessonLib }) {
  if (!ruleset) throw new Error('runTurn 需要 ruleset');
  const lessons = lessonLib === undefined ? loadLessons() : lessonLib;
  const ctx = prepareTurn(state, ruleset, lessons);
  const useLLM = !dry && llmAvailable();

  let decision;
  if (useLLM) {
    decision = await decideWithLLM(ctx.rendered, ctx.candidates);
    if (decision.degraded) {
      decision.plan = fallbackPlan(ctx.candidates);
      decision.degradedNote = decision.note;
    }
  } else {
    decision = {
      plan: fallbackPlan(ctx.candidates),
      reason: dry ? 'dry 模式：纯启发式' : 'LLM 不可用：纯启发式',
      degraded: false,
      latencyMs: 0,
      mode: 'heuristic',
    };
  }

  const exec = await executePlan(adapter, decision.plan, ctx.candidates, ruleset);

  const record = {
    turn: state.turn,
    side: state.activePlayer,
    rendered: ctx.rendered, // 完整保留 LLM 当时看到的原文
    // 决策发生时的完整局面。是否落盘由 MatchMemory.snapshot 决定（默认不落），
    // 但离线经验挖掘（mineFromTurn）必须要它，否则无法重放 violatedBy 的判据。
    state,
    // action 必须一并保留：离线挖掘（mineFromTurn → violatedBy）要按动作类型判定，
    // 只留 id/text/score 会让日志无法重放，逼着每次验证触发器都重烧一遍 LLM 调用。
    candidates: ctx.candidates.map((c) => ({
      id: c.id,
      text: c.summary,
      score: Number(c.score.toFixed(2)),
      action: c.action,
    })),
    llm: {
      raw: decision.raw ?? null,
      reason: decision.reason,
      latencyMs: decision.latencyMs,
      degraded: decision.degraded,
      note: decision.note ?? decision.degradedNote ?? null,
    },
    plan: decision.plan,
    executed: exec.executed,
    execution: exec.results,
    prepareMs: ctx.prepareMs,
    // 只有触发条件成立的 active 经验才会出现在 prompt 里，日志记的是「这次真的注入了什么」
    activeLessons: ctx.lessonLines,
    triggeredLessonIds: ctx.triggered.map((t) => t.lesson.id),
  };

  memory?.record(record);

  return { ...ctx, decision, executed: exec.executed, execution: exec.results, record };
}

/**
 * 这次 runTurn 是否已经结束了我方回合。
 *
 * 为什么调用方必须问这个问题：候选集里含 END_TURN，LLM 的 plan 可以选中它
 * （启发式降级路径在没有正分动作时也会退到它），executePlan 会照单执行——
 * 执行完回合就已经推进了。此时调用方若再补一次 doAction({type:'END_TURN'})，
 * 就会把下一个回合也一起结束掉，表现为「每轮循环吞掉两个自己的回合」：
 * 对局长度腰斩、每回合动作数虚低、胜负统计失真。
 *
 * @param {{executed?: string[], candidates?: Array}} r runTurn 的返回值
 * @returns {boolean}
 */
export function endedTurn(r) {
  return (r?.executed ?? []).some((id) => {
    const c = (r?.candidates ?? []).find((x) => x.id === id);
    return c?.action?.type === 'END_TURN';
  });
}

// ---------------------------------------------------------------- rollout 路径

/**
 * 用「枚举动作 → Φ/λV 打分 → 取最高」打完**我方这一整个回合**。
 *
 * 与 runTurn 的关系：runTurn 是 LLM 路径（一次出整条 plan，再逐步重校验执行），
 * 本函数是搜索路径（每执行一个动作就重读状态、重新枚举、重新打分）。
 * 两条路都**不**在内部推进对手回合；回合结束的判定仍然交给调用方（endedTurn）。
 *
 * 为什么单独一个函数、不改 runTurn 的内部：LLM 路径是被 300+ 条 smoke 与历史
 * 日志压住的口径，动它的分支结构风险远大于收益。这里只加不改。
 *
 * @param {import('../core/types.js').GameState} state
 * @param {{adapter: Object, memory?: MatchMemory, ruleset: Object, deck: Object,
 *          model?: Object|null, opts?: Object, lambda?: number, steps?: number,
 *          maxActions?: number}} io
 *   model 必须是已加载的 V 模型对象；**省略不等于「不用 V」**，而是按 deck.phiMixLambda
 *   自动启用 —— 要纯 Φ 请显式传 `{ model: null }`（见 deploy.js 的纪律说明）。
 */
export async function runTurnRollout(state, io = {}) {
  const { adapter, memory, ruleset, deck, model } = io;
  if (!ruleset) throw new Error('runTurnRollout 需要 ruleset');
  if (!deck) throw new Error('runTurnRollout 需要 deck（卡组 JSON，含 phi/actionTuning）');
  const opts = io.opts ?? buildDeployOpts(deck, model, { lambda: io.lambda, steps: io.steps });
  const prepareMs = 0;
  const t0 = Date.now();

  const r = await runTurnWithDeploy(state, {
    adapter,
    ruleset,
    opts,
    pick: io.modelPath ? createRolloutPicker(opts, deck, io.modelPath, deployLambda(deck, io)) : io.pick,
    validate: validateAction,
    assertClean: assertNoHiddenInfo,
    maxActions: io.maxActions,
  });

  const candidates = r.steps.map((s, i) => ({
    id: `ro${i}`,
    text: `${s.type}${s.cardId ? ` ${s.cardId}` : ''} score=${s.score}`,
    score: s.score,
    action: { type: s.type, cardId: s.cardId },
  }));

  const record = {
    turn: state.turn,
    side: state.activePlayer,
    rendered: null, // 搜索路径不产出 LLM 文案
    state,
    candidates,
    llm: { raw: null, reason: 'rollout: 枚举+Φ/λV', latencyMs: Date.now() - t0, degraded: false, note: null },
    plan: r.executed,
    executed: r.executed,
    execution: Object.fromEntries(r.steps.map((s, i) => [`ro${i}`, s.rejected ? s.rejected : 'ok'])),
    prepareMs,
    activeLessons: [],
    triggeredLessonIds: [],
    rollout: { steps: r.steps, endedTurn: r.endedTurn, lambda: opts.valueFn ? (io.lambda ?? deck?.phiMixLambda ?? null) : 0 },
  };

  memory?.record(record);

  return { decision: { mode: 'rollout', plan: r.executed, reason: '枚举+Φ/λV' }, executed: r.executed, steps: r.steps, endedTurn: r.endedTurn, record };
}

// ---------------------------------------------------------------- CLI

async function main() {
  const dry = process.argv.includes('--dry');
  const adapterName = process.argv.includes('--adapter')
    ? process.argv[process.argv.indexOf('--adapter') + 1]
    : 'mock';

  const adapter = createAdapter(adapterName);
  const ruleset = await loadRuleset();
  const state = assertNoHiddenInfo(await adapter.readState());
  const memory = new MatchMemory(state.gameId);
  memory.sync(state);

  // ── 决策器选择 ──
  // 默认仍是 LLM（`--decider` 不带时行为逐位不变）。
  // `--decider rollout` 走「枚举动作 → 12 步 rollout → Φ+λV 叶值」这条纯本地策略，
  // 不调 LLM：bench 上 deck130 对 deck11 是 78.91%（LLM 路径没有可比数字，
  // 因为它依赖 API 可用性与延时预算）。
  const decider = process.argv.includes('--decider')
    ? process.argv[process.argv.indexOf('--decider') + 1]
    : 'llm';
  if (decider === 'rollout') {
    const { loadDecks } = await import('../knowledge/decks.js');
    const deckIndex = Number(
      process.argv.includes('--deck-index') ? process.argv[process.argv.indexOf('--deck-index') + 1] : 130,
    );
    const pool = loadDecks().decks;
    const deck = pool[deckIndex] ?? null;
    if (!deck) throw new Error(`--deck-index ${deckIndex} 越界（全池 ${pool.length} 套）`);
    // 生产口径必须显式解析 V 表：`learnedPhiValue` 在缺少模型时会**静默**回落到
    // deck63 的表，不报错只是换了一套策略。`resolveDeployModelPath` 找不到表就直接抛。
    const path = resolveDeployModelPath(deckIndex);
    if (!path) throw new Error('Missing deploy model for deck ' + deckIndex);
    // The fixed mock always reads the initial board. Advance a private copy for this turn.
    let current = state;
    const turnAdapter = adapterName === 'mock' ? {
      readState: async () => current,
      async doAction(action) {
        current = { ...current, ...simulateAction(current, action) };
        return { ok: true };
      },
    } : adapter;
    const r = await runTurnRollout(state, { adapter: turnAdapter, memory, ruleset, deck, modelPath: path });
    console.log(JSON.stringify({
      Mode: r.decision.mode,
      Deck: deck.name ?? deckIndex,
      PhiModel: path,
      Actions: r.steps.length,
      EndedTurn: r.endedTurn,
      Executed: r.executed,
    }, null, 2));
    return;
  }

  if (!dry && !llmAvailable()) {
    console.warn('[警告] 未检测到 DEEPSEEK_API_KEY，自动以降级路径运行。\n');
  }

  const r = await runTurn(state, { adapter, memory, dry, ruleset });

  console.log(r.rendered);
  console.log('\n--- 决策结果 ---');
  console.log(
    JSON.stringify(
      {
        Mode: r.decision.mode ?? (llmAvailable() && !dry ? 'llm' : 'heuristic'),
        Plan: r.decision.plan,
        Reason: r.decision.reason,
        Degraded: r.decision.degraded,
        Executed: r.executed,
        Execution: r.execution,
        PrepareMs: r.prepareMs,
        LlmMs: r.decision.latencyMs,
        BudgetMs: config.timeBudget.llm + config.timeBudget.enumerate,
      },
      null,
      2,
    ),
  );
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
