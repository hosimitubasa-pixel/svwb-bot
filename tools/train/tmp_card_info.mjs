// 打印若干卡名的卡面与效果字段，用于判断「刷空气」命中的是不是真有效果的牌。
import { loadCards } from '../../src/knowledge/cards.js';

const lib = await loadCards();
const names = process.argv.slice(2).filter((x) => !x.startsWith('--'));
for (const n of names) {
  const c = (lib.cards ?? []).find((x) => x.name === n) ?? null;
  if (!c) { console.log(`${n}: 未找到`); continue; }
  console.log(`── ${n} (${c.id}) ${c.cost}费 ${c.type}/${c.cls ?? ''}`);
  console.log(`   text: ${String(c.text ?? '').replace(/\n/g, ' / ')}`);
  console.log(`   effects: ${JSON.stringify(c.effects ?? null)}`);
}
