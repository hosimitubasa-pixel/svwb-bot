import { readFileSync } from 'node:fs';

const path = process.argv[2] ?? 'data/logs/swb-rl/_probe.jsonl';
const lines = readFileSync(path, 'utf8').trim().split('\n');
console.log(`共 ${lines.length} 局`);
const r = JSON.parse(lines[0]);
console.log(
  `winner=${r.winner} turns=${r.turns} first=${r.first_player} classes=${JSON.stringify(r.classes)} ` +
    `steps=${r.steps} mulligan=${JSON.stringify(r.mulligan_replaced)} extraPP=${JSON.stringify(r.extra_pp_uses)}`,
);
console.log(`log 行数=${r.log.length}  events=${r.events.length}`);
console.log('--- log 前 45 行 ---');
console.log(r.log.slice(0, 45).join('\n'));
console.log('--- events 前 12 条 ---');
for (const e of r.events.slice(0, 12)) console.log(JSON.stringify(e));
console.log('--- events 类型分布 ---');
const counts = {};
for (const e of r.events) counts[e.type] = (counts[e.type] ?? 0) + 1;
console.log(
  Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}=${v}`)
    .join(' '),
);
