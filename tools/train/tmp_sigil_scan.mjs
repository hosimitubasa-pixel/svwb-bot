// 扫全卡表：谁在用「土之印+N」，确认 addEarthSigil 语义修复的影响面。
// 影响面 = 「会在场上没有载体时凭空造出一张土之印护符」的卡（delta>0 且不要求先消耗）。
import { readFileSync } from 'node:fs';

const cards = JSON.parse(readFileSync(new URL('../../data/cards/sv-cards.json', import.meta.url), 'utf8'));
const rows = [];
for (const k of cards) {
  const flat = JSON.stringify(k.effects ?? {});
  if (!flat.includes('earthSigil')) continue;
  const deltas = [...flat.matchAll(/"delta":\s*(-?\d+)/g)].map((m) => Number(m[1]));
  const consume = /"consume":\s*true/.test(flat);
  const gate = /"gate"/.test(flat);
  rows.push({
    id: String(k.id), name: k.name, type: k.type, cost: k.cost,
    deltas, consume, gate, text: String(k.text ?? '').replace(/\n/g, ' ').slice(0, 60),
  });
}
rows.sort((a, b) => Math.max(...b.deltas, 0) - Math.max(...a.deltas, 0));
console.log(`含 earthSigil 的卡：${rows.length} 张\n`);
console.log('id        类型  费 名称                       delta      备注');
for (const r of rows) {
  const note = [r.consume ? '含消耗' : '', r.gate ? '带gate' : '', r.deltas.some((d) => d > 0) ? '可造土片' : '']
    .filter(Boolean).join(' ');
  console.log(
    `${r.id.padEnd(9)} ${String(r.type).padEnd(5)} ${String(r.cost).padEnd(2)} `
    + `${r.name.padEnd(24)} [${r.deltas.join(',')}]  ${note}`,
  );
}
const creators = rows.filter((r) => r.deltas.some((d) => d > 0));
console.log(`\n本次修复直接改变行为的卡：${creators.length} 张（以前空场时它们整条失效）`);
console.log(creators.map((r) => `${r.name}(${r.id}, +${Math.max(...r.deltas)})`).join('、'));
