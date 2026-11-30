// 一次性清理：删掉指定 id 的候选经验。
//
// 用途：当某条经验被证实是触发器 bug 的产物（而不是真的失误）时，
// 它不该留在 candidate 池里等验证——它连"待验证"的资格都没有。
//
// 跑法: node tools/_drop-lesson.js L003

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { config } from '../config.js';

const ids = process.argv.slice(2);
if (!ids.length) {
  console.log('用法: node tools/_drop-lesson.js <id> [id...]');
  process.exit(1);
}

const p = join(fileURLToPath(config.paths.logs), 'lessons.json');
const lib = JSON.parse(readFileSync(p, 'utf8'));

for (const pool of ['active', 'candidate', 'rejected']) {
  const before = (lib[pool] ?? []).length;
  lib[pool] = (lib[pool] ?? []).filter((l) => !ids.includes(l.id));
  const after = lib[pool].length;
  if (before !== after) console.log(`${pool}: ${before} → ${after}`);
}

writeFileSync(p, JSON.stringify(lib, null, 2), 'utf8');
console.log(`剩余 active=${lib.active.length} candidate=${lib.candidate.length} rejected=${lib.rejected.length}`);
