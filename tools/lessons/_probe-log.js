// 检查最近一条回合日志是否记录了经验注入（不变量 I4：决策可追溯）
import { readFileSync, readdirSync } from 'node:fs';
import { config } from '../../config.js';

const file = 'logs/mock-svwb-001.jsonl';
const lines = readFileSync(file, 'utf8').trim().split('\n');
console.log(`日志共 ${lines.length} 条记录`);
const last = JSON.parse(lines[lines.length - 1]);
console.log(
  JSON.stringify(
    {
      turn: last.turn ?? last.state?.turn,
      triggeredLessonIds: last.triggeredLessonIds,
      activeLessons: last.activeLessons,
      plan: last.plan,
    },
    null,
    2,
  ),
);
console.log('\nlogs/ 目录:');
for (const f of readdirSync(config.paths.logs)) console.log('  ' + f);
