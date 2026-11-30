// 二次精简：去掉「秘0」（本局从不发动秘术）和「候选N →」，只留手牌/场面/决策。
import fs from 'node:fs';

const [, , inp, outp] = process.argv;
const lines = fs.readFileSync(inp, 'utf8').split(/\r?\n/).map((l) => l
  .replace(/ 秘\d+ /, ' ')
  .replace(/\s+候选\d+\s+→\s+/, ' => ')
  .replace(/护\[([^\]]+)\]/, (m, g) => {
    const parts = g.split(' ');
    if (parts.length < 2) return m;
    const cnt = new Map();
    for (const p of parts) cnt.set(p, (cnt.get(p) ?? 0) + 1);
    return `护[${[...cnt].map(([k, v]) => (v > 1 ? `${k}×${v}` : k)).join(' ')}]`;
  }));
fs.writeFileSync(outp, lines.join('\n'), 'utf8');
console.log(`[clean2] -> ${outp}  ${lines.length} 行`);
