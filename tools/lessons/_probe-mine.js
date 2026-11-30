// 探针：不调 LLM，直接检查触发器命中情况与挖掘判据。
// 运行: node tools/lessons/_probe-mine.js
import { createMockState } from '../../src/adapter/mock.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { prepareTurn } from '../../src/loop/prepare.js';
import { mineFromTurn, TRIGGERS, triggeredLessons } from '../../src/memory/lessons.js';

const ruleset = await loadRuleset();
const state = createMockState();
const ctx = prepareTurn(state, ruleset, { active: [], candidate: [], rejected: [] });

console.log('=== 候选动作（含本地评分）===');
for (const c of ctx.candidates) {
  console.log(`  ${c.id.padEnd(3)} ${String(c.score.toFixed(2)).padStart(7)}  ${c.summary}`);
}

console.log('\n=== 触发器在小局面的命中情况 ===');
for (const [name, trig] of Object.entries(TRIGGERS)) {
  let f = null;
  try {
    f = trig.test(state, ruleset, ctx.candidates);
  } catch (e) {
    f = `ERROR ${e.message}`;
  }
  console.log(`  ${name}: ${f ? JSON.stringify(f) : '未命中'}`);
}

// 那次真实的 LLM 决策：撞守护两次，再下大剑龙
const plan = ['A8', 'A9', 'A1'];
console.log(`\n=== 挖掘判据：计划 ${plan.join(' → ')} ===`);
const mined = mineFromTurn({ state, candidates: ctx.candidates, plan, ruleset });
console.log(`挖到 ${mined.length} 条候选经验`);
for (const m of mined) {
  console.log(`  [${m.trigger}] ${m.text}`);
  console.log(`    违反证据: ${JSON.stringify(m.evidence.violation)}`);
  console.log(`    裁判参考: LLM计划=${m.evidence.llmScore} 最优单步=${m.evidence.bestScore}`);
}

// 对照：一个「不撞守护」的计划不该挖出 guard_uncrackable
const good = ['A1'];
const mined2 = mineFromTurn({ state, candidates: ctx.candidates, plan: good, ruleset });
console.log(`\n=== 对照：计划 ${good.join(' → ')} 挖到 ${mined2.length} 条 ===`);
for (const m of mined2) console.log(`  [${m.trigger}] ${JSON.stringify(m.evidence.violation)}`);

// 注入渲染：假装有一条 active 经验，看它会渲染成什么
const lib = {
  active: mined.map((m, i) => ({ id: `L00${i + 1}`, trigger: m.trigger, text: m.text, status: 'active' })),
  candidate: [],
  rejected: [],
};
const hit = triggeredLessons(state, ruleset, lib);
console.log(`\n=== 注入检查：${hit.length} 条会注入 prompt ===`);
for (const h of hit) console.log(`  ${h.advice}`);
