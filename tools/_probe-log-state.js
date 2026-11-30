// 探针：验证自对弈日志里的 state 快照足以支撑离线经验挖掘。
// 运行: node tools/_probe-log-state.js [日志文件]
//
// 做两件事：
//   1. 重放一致性——用日志里的 state 重建候选，比对 id 是否与原始日志逐字一致
//      （不一致就说明 state 丢失了信息，或枚举不是确定性的，离线挖掘全部作废）
//   2. 挖掘可行性——拿「次优动作」当计划，模拟 LLM 选错，看能不能挖出候选经验

import { readFileSync } from 'node:fs';

import { loadRuleset } from '../src/knowledge/ruleset.js';
import { mineFromTurn } from '../src/memory/lessons.js';
import { prepareTurn, EMPTY_LIBRARY } from '../src/loop/prepare.js';

const ruleset = await loadRuleset();
const file = process.argv[2] ?? 'logs/selfplay-001.jsonl';
const recs = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

console.log(`文件: ${file}  记录数: ${recs.length}`);
const f0 = recs[0];
console.log(`字段: ${Object.keys(f0).join(', ')}`);
if (f0.state) {
  const s = f0.state;
  console.log(
    `state: turn=${s.turn} active=${s.activePlayer} mySeat=${s.mySeat} ` +
      `我 ${s.me.health}HP 场${s.me.board.length} 手${s.me.hand?.length} | ` +
      `敌 ${s.opponent.health}HP 场${s.opponent.board.length} 手牌=${s.opponent.hand === null ? 'null(正确)' : '泄漏!'}`,
  );
} else {
  console.log('state: 缺失 —— 离线挖掘无法进行');
}

let idMatch = 0;
let idDiff = 0;
let replayFail = 0;
let minedTotal = 0;
const triggerHits = new Map();
const diffSamples = [];

for (const r of recs) {
  if (!r.state) continue;
  let ctx;
  try {
    ctx = prepareTurn(r.state, ruleset, EMPTY_LIBRARY);
  } catch (e) {
    replayFail += 1;
    continue;
  }

  const origIds = (r.candidates ?? []).map((c) => c.id).join(',');
  const newIds = ctx.candidates.map((c) => c.id).join(',');
  if (origIds === newIds) idMatch += 1;
  else {
    idDiff += 1;
    if (diffSamples.length < 3) diffSamples.push({ turn: r.turn, origIds, newIds });
  }

  // 次优动作当计划：模拟「LLM 没选最优」这一类错误
  const sub = ctx.candidates.find((c, i) => i > 0 && c.action.type !== 'END_TURN');
  if (!sub) continue;
  const mined = mineFromTurn({ state: r.state, candidates: ctx.candidates, plan: [sub.id], ruleset });
  minedTotal += mined.length;
  for (const m of mined) triggerHits.set(m.trigger, (triggerHits.get(m.trigger) ?? 0) + 1);
}

console.log(`\n重放一致性: id 一致 ${idMatch} | 不一致 ${idDiff} | 重放失败 ${replayFail}`);
for (const d of diffSamples) {
  console.log(`  T${d.turn} 原=[${d.origIds}]`);
  console.log(`       重建=[${d.newIds}]`);
}
console.log(`\n次优计划挖掘: 共 ${minedTotal} 条候选经验`);
for (const [k, v] of [...triggerHits].sort((a, b) => b[1] - a[1])) console.log(`  ${k}: ${v}`);
