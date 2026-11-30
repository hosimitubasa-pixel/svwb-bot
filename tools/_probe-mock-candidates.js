// 一次性探针：dump createMockState() 在 svwb 规则集下的候选评分与触发器命中情况。
//
// 用途：给 missed_best_action 的阈值挑真实基线，并给 smoke 断言确定「这个局面到底
// 该挖出几条经验」。跑法: node tools/_probe-mock-candidates.js

import { createMockState } from '../src/adapter/mock.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { prepareTurn } from '../src/loop/prepare.js';
import { TRIGGERS, mineFromTurn } from '../src/memory/lessons.js';

const ruleset = await loadRuleset();
const state = createMockState();
const ctx = prepareTurn(state, ruleset, { active: [], candidate: [], rejected: [] });

const side = (label, b) =>
  console.log(
    `${label}: ` +
      (b ?? []).map((u) => `${u.name} ${u.attack}/${u.health}[${(u.grants ?? []).join('|')}]`).join(' , '),
  );
side('我方场', state.me.board);
side('对手场', state.opponent.board);
console.log(`我方血 ${state.me.health} / 对手血 ${state.opponent.health} / 我方 PP ${state.me.pp}`);
console.log(`对手手牌=${JSON.stringify(state.opponent.hand)} 手牌数=${state.opponent.handCount}`);

console.log('\n--- 候选（按分数降序，即 A1 最高）---');
for (const c of ctx.candidates) {
  const a = c.action;
  console.log(
    `${c.id} ${String((c.score ?? 0).toFixed(2)).padStart(7)}  ` +
      `${a.type}${a.targetKind ? '/' + a.targetKind : ''}  ${c.summary}`,
  );
}

console.log('\n--- 各触发器 test 的结果 ---');
for (const [name, t] of Object.entries(TRIGGERS)) {
  let facts = null;
  try {
    facts = t.test(state, ruleset, ctx.candidates);
  } catch (e) {
    console.log(`${name}: 抛错 ${e.message}`);
    continue;
  }
  console.log(`${name}: ${facts ? JSON.stringify(facts) : 'null'}`);
}

console.log('\n--- 用 smoke 里那个计划 plan=[A8,A9] 挖掘 ---');
const mined = mineFromTurn({ state, candidates: ctx.candidates, plan: ['A8', 'A9'], ruleset });
console.log(`挖到 ${mined.length} 条: ${mined.map((m) => m.trigger).join(', ')}`);
for (const m of mined) {
  console.log(`  [${m.trigger}] ${JSON.stringify(m.evidence.violation)}`);
}
