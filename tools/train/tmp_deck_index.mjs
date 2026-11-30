// 输出 bench 用的 `--deck-index` ↔ 卡组 的映射表。
//
// 为什么需要：bench 的 `--deck-index` 走 `loadDecks()` 的 `readdirSync` 顺序，
// 而它不是文件名字典序（也不是任何我们能从 PowerShell 侧复算的顺序）。要靠文件名
// 反推索引是错的，只能让 Node 自己吐一遍真相。
//
// 用法：
//   node tools/train/tmp_deck_index.mjs           # 人看
//   node tools/train/tmp_deck_index.mjs --json    # 机器读
import { loadDecks } from '../../src/knowledge/decks.js';

const lib = loadDecks();
const rows = lib.decks.map((d, i) => ({
  i,
  id: d.id ?? '',
  name: d.name ?? '',
  cls: d.class ?? '',
  archetype: d.archetype ?? '',
  types: Array.isArray(d.decklist) ? d.decklist.length : 0,
  avg: d.avgCost ?? null,
  hasPhi: Boolean(d.phi),
}));

if (process.argv.includes('--json')) {
  process.stdout.write(JSON.stringify(rows));
} else {
  const byCls = new Map();
  for (const r of rows) {
    if (!byCls.has(r.cls)) byCls.set(r.cls, []);
    byCls.get(r.cls).push(r);
  }
  process.stdout.write(`共 ${rows.length} 套\n`);
  for (const [cls, list] of byCls) {
    process.stdout.write(`\n[${cls}] ${list.length} 套\n`);
    for (const r of list) {
      process.stdout.write(`  ${String(r.i).padStart(3)} ${r.id.padEnd(12)} ${r.name}${r.hasPhi ? ' *phi' : ''}\n`);
    }
  }
}
