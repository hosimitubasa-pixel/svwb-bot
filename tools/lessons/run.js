// 经验链路端到端验证：挖掘 → 验证 → 注入。
//
// 这条链路回答的是 README 的核心问题「如何通过日志改变决策」：
//   1. 决策日志里，LLM 的计划明显差于本地最优 → 提炼成候选经验（不生效）
//   2. 在同一局面上做 A/B（带经验 vs 不带经验，交叉多轮）→ 本地裁判裁决
//   3. 只有稳定更好的经验才升级为 active，此后命中触发条件时注入 prompt
//
// 运行:
//   node tools/lessons/run.js            完整链路
//   node tools/lessons/run.js --status   只看经验库现状，不调 LLM
//   node tools/lessons/run.js --rounds 5 A/B 轮数（默认 3）
//
// ⚠️ 会真实调用 DeepSeek API（1 次决策 + 2×rounds 次验证），需要 DEEPSEEK_API_KEY。

import { pathToFileURL } from 'node:url';

import { createMockState } from '../../src/adapter/mock.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { prepareTurn } from '../../src/loop/prepare.js';
import { decideWithLLM } from '../../src/decide/llm-decider.js';
import { evaluatePlan } from '../../src/memory/judge.js';
import { mineFromTurn, TRIGGERS } from '../../src/memory/lessons.js';
import {
  loadLessons,
  proposeLesson,
  promoteLesson,
  rejectLesson,
} from '../../src/memory/store.js';
import { verifyLesson } from '../../src/memory/verify.js';
import { config, llmAvailable } from '../../config.js';

const hr = (t) => console.log(`\n${'─'.repeat(60)}\n${t}\n${'─'.repeat(60)}`);

/** 从渲染好的 prompt 里摘出经验段落，用于证明「决策确实被改变了」。 */
function lessonSection(rendered) {
  const i = rendered.indexOf('[本局经验]');
  if (i < 0) return '(无经验注入)';
  const rest = rendered.slice(i);
  const end = rest.indexOf('\n\n', rest.indexOf('\n'));
  return end > 0 ? rest.slice(0, end) : rest;
}

function printLibrary(lib) {
  for (const [pool, items] of Object.entries(lib)) {
    console.log(`  ${pool}: ${items.length}`);
    for (const l of items) {
      const mark = l.verification?.verdict ? ` [${l.verification.verdict}]` : '';
      console.log(`    ${l.id} (${l.trigger})${mark} ${l.text.slice(0, 46)}…`);
    }
  }
}

async function main() {
  const statusOnly = process.argv.includes('--status');
  const ri = process.argv.indexOf('--rounds');
  const rounds = ri > 0 ? Number(process.argv[ri + 1]) : 3;

  const ruleset = await loadRuleset();

  hr('阶段 0 · 经验库现状');
  let lib = loadLessons();
  printLibrary(lib);
  console.log(`\n  可用触发器: ${Object.keys(TRIGGERS).join(', ')}`);
  if (statusOnly) return;

  if (!llmAvailable()) {
    console.error('\n[中止] 未检测到 DEEPSEEK_API_KEY，A/B 验证必须调用 LLM。');
    process.exit(1);
  }

  // 用同一个局面贯穿全程：这样「决策变了」只可能来自经验，而不是局面变了。
  const state = createMockState();

  hr('阶段 1 · 不带经验先跑一次决策（基线）');
  const before = prepareTurn(state, ruleset, { active: [], candidate: [], rejected: [] });
  const baseline = await decideWithLLM(before.rendered, before.candidates);
  if (baseline.degraded) {
    console.error(`  [中止] LLM 降级: ${baseline.note}`);
    process.exit(1);
  }
  const baseJudged = evaluatePlan(state, baseline.plan, before.candidates, ruleset);
  console.log(`  计划: ${baseline.plan.join(' → ')}`);
  console.log(`  理由: ${baseline.reason}`);
  console.log(`  本地裁判得分: ${baseJudged.score.toFixed(2)}`);
  console.log(`  注入经验: ${lessonSection(before.rendered)}`);

  hr('阶段 2 · 从这次决策里挖掘候选经验');
  const mined = mineFromTurn({
    state,
    candidates: before.candidates,
    plan: baseline.plan,
    ruleset,
  });

  if (!mined.length) {
    console.log('  未发现明显失误，本次不产出经验（宁可少也不要凭空造）。');
    return;
  }

  const proposed = [];
  for (const m of mined) {
    const r = proposeLesson({ trigger: m.trigger, text: m.text, evidence: m.evidence });
    console.log(`  ${r.duplicated ? '已存在' : '新提出'} ${r.id} (${m.trigger}) status=${r.status}`);
    console.log(`    踩坑证据: ${JSON.stringify(m.evidence.violation)}`);
    console.log(`    裁判参考: LLM计划 ${m.evidence.llmScore} vs 最优单步 ${m.evidence.bestScore}`);
    console.log(`    最优候选: ${m.evidence.bestSummary}`);
    console.log(`    建议: ${m.text}`);
    proposed.push(r);
  }

  hr(`阶段 3 · A/B 验证（${rounds} 轮交叉，本地启发式当裁判）`);
  lib = loadLessons();
  for (const p of proposed) {
    const lesson = lib.candidate.find((l) => l.id === p.id);
    if (!lesson) {
      console.log(`  ${p.id} 不在待验证池（已是 ${p.status}），跳过。`);
      continue;
    }
    console.log(`\n  验证 ${lesson.id} (${lesson.trigger}) …`);
    const { verdict, evidence } = await verifyLesson(lesson, { state, ruleset }, { rounds });
    if (evidence.reason) {
      // 早退分支没有均分字段，只有原因；直接打印 undefined 会被误读成验证器坏了。
      console.log(`    无法比较：${evidence.reason}`);
    } else {
      console.log(`    不带经验: 均分 ${evidence.meanWithout}  计划 ${JSON.stringify(evidence.withoutPlans)}`);
      console.log(`    带经验  : 均分 ${evidence.meanWith}  计划 ${JSON.stringify(evidence.withPlans)}`);
      console.log(`    delta=${evidence.delta}  最差单轮=${evidence.worstRoundDelta}  判定=${verdict}`);
    }

    if (verdict === 'promote') {
      promoteLesson(lesson.id, evidence);
      console.log(`    → 已升级为 active，此后命中触发条件时注入 prompt。`);
    } else if (verdict === 'reject') {
      rejectLesson(lesson.id, evidence);
      console.log(`    → 已判定为有害，打入 rejected，不再参与决策。`);
    } else {
      console.log(`    → 证据不足，保持 candidate，本轮不生效（不确定时不动）。`);
    }
  }

  hr('阶段 4 · 带经验再跑一次，验证决策是否真的被改变');
  lib = loadLessons();
  const after = prepareTurn(state, ruleset, lib);
  console.log(`  本局触发的经验: ${after.triggered.length ? after.triggered.map((t) => t.lesson.id).join(', ') : '(无)'}`);
  console.log(`  注入内容:\n${lessonSection(after.rendered).split('\n').map((l) => '    ' + l).join('\n')}`);

  if (!after.triggered.length) {
    console.log('\n  没有 active 经验命中此局面，prompt 与基线一致——链路本身正常。');
    return;
  }

  const final = await decideWithLLM(after.rendered, after.candidates);
  if (final.degraded) {
    console.error(`  [警告] LLM 降级: ${final.note}`);
    return;
  }
  const finalJudged = evaluatePlan(state, final.plan, after.candidates, ruleset);
  console.log(`\n  计划: ${baseline.plan.join(' → ')}  →  ${final.plan.join(' → ')}`);
  console.log(`  理由: ${final.reason}`);
  console.log(`  裁判得分: ${baseJudged.score.toFixed(2)}  →  ${finalJudged.score.toFixed(2)}`);
  const changed = baseline.plan.join(',') !== final.plan.join(',');
  console.log(`\n  决策${changed ? '已改变' : '未改变'}。`);

  hr('最终经验库');
  printLibrary(loadLessons());
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
