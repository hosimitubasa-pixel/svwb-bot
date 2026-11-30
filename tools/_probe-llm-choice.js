// 临时探针：统计 LLM 实盘选择与启发式最优的重合度。
//
// 它回答的是「0 条经验」的归因问题：
//   若重合度高 → LLM 的选择基本等于启发式最优，白板局面下最优太好算，
//                挖不到经验是结构性的（加触发器也没用，因为 LLM 没做错事）。
//   若重合度低 → LLM 经常选非最优动作，只是那些动作不违反现有三个触发器，
//                那么缺的是触发器覆盖面，而不是局面深度。
//
// 用完可删。数据来自 tools/llm-play.js 落盘的 logs/llmplay-*.jsonl。

import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { config } from '../config.js';

const LOGS = fileURLToPath(config.paths.logs);
const files = readdirSync(LOGS)
  .filter((f) => f.startsWith('llmplay-') && f.endsWith('.jsonl'))
  .sort();

if (!files.length) {
  console.log('没有 llmplay-*.jsonl 日志；先跑 node tools/llm-play.js（不要加 --no-log）');
  process.exit(0);
}

// ---- 先确认字段名，避免整段统计建立在猜的字段上 ----
const firstLine = readFileSync(join(LOGS, files[0]), 'utf8')
  .split('\n')
  .filter((l) => l.trim())[0];
const first = JSON.parse(firstLine);
console.log(`日志文件 ${files.length} 个，样本 ${files[0]}`);
console.log(`  记录字段: ${Object.keys(first).join(', ')}`);
console.log(`  plan: ${JSON.stringify(first.plan)}`);
console.log(`  llm: ${JSON.stringify(first.llm)?.slice(0, 100)}`);
console.log(`  candidates[0]: ${JSON.stringify(first.candidates?.[0])}`);
console.log('─'.repeat(60));

let n = 0;
let sameTop = 0;
let topInPlan = 0;
const gaps = [];
const rows = [];

for (const f of files) {
  const lines = readFileSync(join(LOGS, f), 'utf8').split('\n').filter((l) => l.trim());
  for (const line of lines) {
    const e = JSON.parse(line);
    // 日志是扁平结构：plan / candidates / executed / execution 都在顶层
    const cands = e.candidates ?? [];
    const plan = e.plan ?? [];
    if (!cands.length || !plan.length) continue;
    n += 1;

    // 启发式最优 = 候选里分数最高的那个（枚举候选用的是同一个 scoreAction）
    const best = [...cands].sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0];
    const chosen = cands.find((c) => c.id === plan[0]) ?? null;
    if (chosen && best && chosen.id === best.id) sameTop += 1;
    if (best && plan.includes(best.id)) topInPlan += 1;
    if (chosen && best) gaps.push((best.score ?? 0) - (chosen.score ?? 0));

    rows.push({
      turn: e.turn ?? '?',
      plan: plan.join(','),
      chosen: chosen?.id ?? '?',
      chosenScore: chosen?.score ?? 0,
      chosenText: String(chosen?.text ?? '').slice(0, 34),
      best: best?.id ?? '?',
      bestScore: best?.score ?? 0,
      bestText: String(best?.text ?? '').slice(0, 34),
      hit: chosen && best && chosen.id === best.id,
    });
  }
}

if (!n) {
  console.log('日志里没有含 candidates + plan 的决策记录。');
  process.exit(0);
}

const pct = (x) => `${(x / n * 100).toFixed(0)}%`;
console.log(`决策记录 ${n} 条`);
console.log(`  LLM 首选 == 启发式最优 : ${sameTop} (${pct(sameTop)})`);
console.log(`  启发式最优出现在 plan 中: ${topInPlan} (${pct(topInPlan)})`);
console.log(`  平均分差（最优 − LLM首选）: ${(gaps.reduce((a, b) => a + b, 0) / gaps.length).toFixed(2)}`);
console.log(`  分差为 0 的条数: ${gaps.filter((g) => g === 0).length}`);

const miss = rows.filter((r) => !r.hit);
console.log(`\n不一致的 ${miss.length} 条明细:`);
for (const r of miss.slice(0, 20)) {
  console.log(`  T${r.turn} 选 ${r.chosen}(${r.chosenScore}) ${r.chosenText}`);
  console.log(`        最优 ${r.best}(${r.bestScore}) ${r.bestText}   plan=[${r.plan}]`);
}
