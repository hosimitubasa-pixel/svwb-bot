// 打印 loadDecks() 的 index → 文件/卡组名映射，用于确认追加新卡组不会让既有 index 错位。
import { loadDecks } from '../../src/knowledge/decks.js';

const lib = loadDecks();
const decks = lib.decks;
process.stdout.write(`pool=${decks.length}\n`);
const want = String(process.argv.slice(2).filter((a) => !a.startsWith('--')).join(','))
  .split(',').filter(Boolean).map(Number);
for (let i = 0; i < decks.length; i++) {
  const d = decks[i];
  const tot = (d.cards ?? []).reduce((s, c) => s + (c.count || 0), 0);
  const mark = want.length === 0 || want.includes(i) ? '>>' : '  ';
  process.stdout.write(`${mark} ${String(i).padStart(3)}  ${d.id ?? '?'}\t${d.class ?? '?'}\t${d.name ?? d.archetype ?? '?'}\t${tot}张\n`);
}
