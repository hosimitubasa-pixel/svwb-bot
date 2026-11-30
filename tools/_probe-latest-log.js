// 一次性探针：逐条打印最新 llmplay 日志的关键字段，用来核对
// 「L002 变成 active 后到底有没有被注入、LLM 是否真的改了计划」。
//
// 关键区分：e.plan 是 LLM 的原始计划，e.executed 是补完后的实际执行清单。
// 挖矿看的是后者，探针 _probe-llm-choice.js 看的是前者——两者不一致是正常的。
//
// 跑法: node tools/_probe-latest-log.js

import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { config } from '../config.js';

const LOGS = fileURLToPath(config.paths.logs);
const files = readdirSync(LOGS)
  .filter((f) => f.startsWith('llmplay-') && f.endsWith('.jsonl'))
  .sort();

if (!files.length) {
  console.log('没有 llmplay-*.jsonl');
  process.exit(0);
}

const f = files[files.length - 1];
console.log(`文件 ${f}（共 ${files.length} 个）\n`);

const lines = readFileSync(join(LOGS, f), 'utf8').split('\n').filter((l) => l.trim());
for (const line of lines) {
  const e = JSON.parse(line);
  const cands = e.candidates ?? [];
  const best = [...cands].sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0];
  const injected = e.activeLessons ?? e.triggeredLessonIds ?? [];
  const executed = e.executed ?? [];
  const llmPlan = Array.isArray(e.plan) ? e.plan : [];
  const filled = executed.filter((id) => !llmPlan.includes(id));

  console.log(
    `T${e.turn} 注入=[${injected.join(',') || '-'}] ` +
      `LLM=[${llmPlan.join(',') || '-'}] 执行=[${executed.join(',') || '-'}] ` +
      `补完=[${filled.join(',') || '-'}] 最优=${best?.id ?? '?'}(${best?.score ?? '?'})`,
  );
}
