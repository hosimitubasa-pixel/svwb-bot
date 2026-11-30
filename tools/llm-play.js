// LLM 实盘对局：让 LLM 在会真正推进的对局里逐回合决策，从它自己的失误里挖经验。
//
// 与 tools/lessons/run.js 的分工：
//   run.js   —— 用一个人造局面（createMockState）演示「挖掘 → 验证 → 注入」链路通不通
//   本脚本   —— 跑有状态的完整对局，经验来自真实会出现的局面分布
//
// 为什么这件事非 LLM 不可：
//   纯启发式自对弈永远选当前最优单步，不会违反任何触发条件，所以一条经验都挖不出来
//   （见 docs/architecture.md 5.6）。「失误」需要有一个会犯错的决策者才会出现。
//   本脚本因此把 LLM 放进决策位，把日志当矿。
//
// 成本与限流：
//   每局约 (我方回合数) 次决策调用；每条去重后的候选经验另有 2×rounds 次验证调用。
//   LLM 的计划执行完之后，本回合剩余动作交由启发式补完，不再调 API——
//   否则一回合要调 3~5 次，成本随回合数线性膨胀。
//
// 运行:
//   node tools/llm-play.js --games 2 --seed 1
//   node tools/llm-play.js --games 3 --seed 1 --verify-rounds 3 --no-log
//   node tools/llm-play.js --games 2 --seed 1 --dry-run   只挖不验证，不花验证的钱
//
// ⚠️ 会真实调用 DeepSeek API，需要 DEEPSEEK_API_KEY。

import { pathToFileURL } from 'node:url';

import { createMockAdapter } from '../src/adapter/mock-game.js';
import { assertNoHiddenInfo } from '../src/adapter/index.js';
import { cloneState } from '../src/core/types.js';
import { loadCards } from '../src/knowledge/cards.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { runTurn, endedTurn } from '../src/loop/game-loop.js';
import { MatchMemory, loadLessons, proposeLesson, promoteLesson, rejectLesson } from '../src/memory/store.js';
import { mineFromTurn } from '../src/memory/lessons.js';
import { verifyLesson } from '../src/memory/verify.js';
import { llmAvailable } from '../config.js';

function argNum(flag, def) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? Number(process.argv[i + 1]) : def;
}

const hr = (t) => console.log(`\n${'─'.repeat(60)}\n${t}\n${'─'.repeat(60)}`);

/**
 * 跑一整局，全程由 LLM 决策。返回结果、统计，以及挖到的候选经验。
 *
 * 候选经验里带着**决策发生时的局面快照**——这是必需的：后面的 A/B 验证要在
 * 「同一条经验被挖出来的那个局面」上做对照，否则等于换了个题目再考。
 */
async function playOne({ ruleset, cards, decks, seed, lessonLib, mySeat, memory }) {
  const adapter = createMockAdapter({ ruleset, cards, decks, seed, mySeat });
  const samples = [];
  const stats = { turnsPlayed: 0, llmCalls: 0, degraded: 0, heuristicActions: 0, replans: 0 };

  while (!adapter.isOver() && stats.turnsPlayed < 200) {
    stats.turnsPlayed += 1;

    // ---- 本回合的主决策：交给 LLM，拿到一个多步计划 ----
    const state = assertNoHiddenInfo(await adapter.readState());
    if (state.activePlayer !== 'me') {
      throw new Error(`readState 返回了非我方回合（activePlayer=${state.activePlayer}），mock-game 的回合推进有 bug`);
    }
    memory?.sync(state);

    const r = await runTurn(state, { adapter, memory, dry: false, ruleset, lessonLib });
    stats.llmCalls += 1;
    if (r.decision.degraded) stats.degraded += 1;

    // ---- 挖矿：这个计划有没有踩触发器描述的坑 ----
    // 注意用 state（决策发生时的局面），不是执行完之后的局面。
    const mined = mineFromTurn({
      state: cloneState(state),
      candidates: r.candidates,
      plan: r.decision.plan,
      ruleset,
    });
    for (const m of mined) samples.push({ ...m, state: cloneState(state) });

    // ---- 收尾：LLM 的 plan 上限只有几步，剩余动作交给启发式，不再调 API ----
    // ended 追踪「回合是否已经结束」：只要某次 runTurn 执行了 END_TURN，
    // 就不能再补一次（那会吞掉下一个回合），也不该继续在本回合做决策。
    let ended = endedTurn(r);
    while (!ended && !adapter.isOver()) {
      const s2 = assertNoHiddenInfo(await adapter.readState());
      memory?.sync(s2);
      const r2 = await runTurn(s2, { adapter, memory, dry: true, ruleset, lessonLib });
      if (endedTurn(r2)) {
        ended = true;
        break;
      }
      const chosen = r2.candidates.find((c) => c.id === r2.executed[0]) ?? null;
      if (r2.execution?.[r2.executed[0]] !== 'ok') break; // 执行失败必须收手，否则内层循环转死
      if (!chosen || (chosen.score ?? 0) <= 0) break;
      stats.heuristicActions += 1;
    }
    if (!ended && !adapter.isOver()) await adapter.doAction({ type: 'END_TURN' });
  }

  const result = adapter.result();
  return { result, stats, samples, diagnostics: adapter.diagnostics() };
}

/**
 * 同一触发器可能被挖出很多次，只留证据最充分的一条。
 * 「最充分」= LLM 的计划与本地最优单步差距最大，也就是这次失误最贵。
 */
function dedupe(samples) {
  const best = new Map();
  for (const s of samples) {
    const gap = (s.evidence.bestScore ?? 0) - (s.evidence.llmScore ?? 0);
    const cur = best.get(s.trigger);
    if (!cur || gap > cur.gap) best.set(s.trigger, { ...s, gap, hits: (cur?.hits ?? 0) + 1 });
    else cur.hits += 1;
  }
  return [...best.values()].sort((a, b) => b.gap - a.gap);
}

async function main() {
  const games = argNum('--games', 2);
  const seed0 = argNum('--seed', 1);
  const rounds = argNum('--verify-rounds', 3);
  const noLog = process.argv.includes('--no-log');
  const dryRun = process.argv.includes('--dry-run');

  const ruleset = await loadRuleset();
  const cards = loadCards();
  const lib = loadDecks();
  const lessonLib = loadLessons();

  if (!llmAvailable()) {
    console.error('[中止] 未检测到 DEEPSEEK_API_KEY。本脚本的意义就是让 LLM 决策并犯错，纯启发式跑不出经验。');
    process.exit(1);
  }

  const pool = lib.decks.filter((d) => (d.cards ?? []).reduce((n, c) => n + (c.count ?? 0), 0) === 40);
  if (pool.length < 2) throw new Error(`可用卡组不足：只有 ${pool.length} 套 40 张卡组`);

  hr(`阶段 1 · LLM 实盘对局（${games} 局，每局每回合一次决策调用）`);
  const allSamples = [];
  const allDiag = new Set();
  let totalLlm = 0;
  let totalDegraded = 0;
  let totalTurns = 0;
  let totalHeur = 0;
  const t0 = Date.now();

  for (let i = 0; i < games; i += 1) {
    const ai = (seed0 + i) % pool.length;
    let bi = (seed0 + i * 7 + 3) % pool.length;
    if (bi === ai) bi = (bi + 1) % pool.length;

    const seed = seed0 + i;
    const mySeat = i % 2 === 0 ? 'first' : 'second';
    // 这一层必须留 rendered：LLM 到底看到了什么，是复盘失误的唯一依据。
    const memory = noLog
      ? null
      : new MatchMemory(`llmplay-${String(seed).padStart(3, '0')}`, { snapshot: true });

    const r = await playOne({
      ruleset, cards, decks: [pool[ai], pool[bi]], seed, lessonLib, mySeat, memory,
    });

    totalLlm += r.stats.llmCalls;
    totalDegraded += r.stats.degraded;
    totalTurns += r.stats.turnsPlayed;
    totalHeur += r.stats.heuristicActions;
    allSamples.push(...r.samples);
    for (const d of r.diagnostics) allDiag.add(d);

    console.log(
      `#${String(i + 1).padStart(2)} ${pool[ai].name} vs ${pool[bi].name} → ${r.result?.winner ?? '?'}` +
        ` / ${r.result?.reason ?? '?'} / 我方回合 ${r.stats.turnsPlayed}` +
        ` / LLM 调用 ${r.stats.llmCalls} / 挖到 ${r.samples.length} 条`,
    );
    if (r.stats.degraded) console.warn(`   [警告] 本局有 ${r.stats.degraded} 次 LLM 降级，这些回合的失误不计入经验`);
  }

  console.log(
    `\n  合计: 我方回合 ${totalTurns} / LLM 调用 ${totalLlm} / 启发式补完动作 ${totalHeur}` +
      ` / 降级 ${totalDegraded} / 原始失误样本 ${allSamples.length} / 耗时 ${Date.now() - t0}ms`,
  );

  if (!allSamples.length) {
    console.log('\n  没有挖到任何失误。可能是好事（LLM 没踩坑），也可能是局面分布没触发任何已知触发器');
    const trigNames = Object.keys((await import('../src/memory/lessons.js')).TRIGGERS);
    console.log(`  ——当前共有 ${trigNames.length} 个触发器：${trigNames.join(', ')}。`);
    return;
  }

  hr('阶段 2 · 去重（每个触发器只留失误最贵的一条）');
  const picks = dedupe(allSamples);
  for (const p of picks) {
    console.log(`  ${p.trigger}  出现 ${p.hits} 次  代价差 ${p.gap.toFixed(2)}`);
    console.log(`    踩坑: ${JSON.stringify(p.evidence.violation)}`);
    console.log(`    LLM 计划 ${JSON.stringify(p.evidence.llmPlan)} 得分 ${p.evidence.llmScore}`);
    console.log(`    最优单步 ${JSON.stringify(p.evidence.bestPlan)} 得分 ${p.evidence.bestScore}`);
    console.log(`    最优候选: ${p.evidence.bestSummary}`);
  }

  if (dryRun) {
    console.log('\n  --dry-run：只挖不验证。要跑 A/B 就去掉这个参数。');
    return;
  }

  hr(`阶段 3 · A/B 验证（每条 ${rounds} 轮交叉，本地启发式当裁判）`);
  for (const p of picks) {
    const pr = proposeLesson({ trigger: p.trigger, text: p.text, evidence: p.evidence });
    console.log(`\n  ${pr.duplicated ? '已存在' : '新提出'} ${pr.id} (${p.trigger}) status=${pr.status}`);

    const current = loadLessons();
    const lesson = current.candidate.find((l) => l.id === pr.id);
    if (!lesson) {
      console.log(`    不在待验证池（已是 ${pr.status}），跳过验证。`);
      continue;
    }

    // 关键：用这条经验被挖出来的那个局面做对照，才是同一个题目。
    const { verdict, evidence } = await verifyLesson(lesson, { state: p.state, ruleset }, { rounds });
    if (evidence.reason) {
      // 早退分支（局面不触发该经验、LLM 降级等）没有均分字段，只有原因。
      // 直接打印 undefined 会让人以为验证器坏了，所以把原因显出来。
      console.log(`    无法比较：${evidence.reason}`);
    } else {
      console.log(`    不带经验 均分 ${evidence.meanWithout}  ${JSON.stringify(evidence.withoutPlans)}`);
      console.log(`    带经验   均分 ${evidence.meanWith}  ${JSON.stringify(evidence.withPlans)}`);
      console.log(`    delta=${evidence.delta} 最差单轮=${evidence.worstRoundDelta} 判定=${verdict}`);
    }

    if (verdict === 'promote') {
      promoteLesson(lesson.id, evidence);
      console.log('    → 升级为 active，此后命中触发条件时注入 prompt。');
    } else if (verdict === 'reject') {
      rejectLesson(lesson.id, evidence);
      console.log('    → 判定为有害，打入 rejected，不再参与决策。');
    } else {
      console.log('    → 证据不足，保持 candidate（不确定时不动）。');
    }
  }

  hr('阶段 4 · 经验库现状');
  const finalLib = loadLessons();
  for (const [poolName, items] of Object.entries(finalLib)) {
    console.log(`  ${poolName}: ${items.length}`);
    for (const l of items) {
      const v = l.verification?.verdict ? ` [${l.verification.verdict}]` : '';
      console.log(`    ${l.id} (${l.trigger})${v} ${l.text.slice(0, 46)}…`);
    }
  }

  if (allDiag.size) {
    console.log(`\n[诊断] ${allDiag.size} 类卡组/卡库不匹配：`);
    for (const d of allDiag) console.log(`  - ${d}`);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
