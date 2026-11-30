// 探针：核对【模式】提取结果的可读性。
import { readFileSync } from 'node:fs';

const raw = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
const all = Array.isArray(raw) ? raw : raw.cards;

const desc = (piece) => {
  const parts = [];
  for (const [k, v] of Object.entries(piece ?? {})) {
    for (const e of v) {
      const bits = Object.entries(e).filter(([kk]) => kk !== 'cardId').map(([kk, vv]) => `${kk}=${vv}`).join(' ');
      parts.push(`${k}(${bits})`);
    }
  }
  return parts.join(' + ') || '（无一可结算）';
};

let n = 0;
for (const c of all) {
  const modes = c.effects?.onPlay?.modes;
  if (!Array.isArray(modes)) continue;
  n += 1;
  console.log(`${c.name} (${c.cost}费 ${c.type})`);
  modes.forEach((m, i) => console.log(`   [${i}] ${desc(m)}`));
}
console.log(`\n带模式分支的卡 ${n} 张`);
