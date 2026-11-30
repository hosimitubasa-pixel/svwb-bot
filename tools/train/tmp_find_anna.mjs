import fs from 'node:fs';
const d = JSON.parse(fs.readFileSync('data/cards/sv-cards.json', 'utf8'));
const a = Array.isArray(d) ? d : (d.cards || Object.values(d));
const hit = a.filter((c) => /安娜|アンナ|Anna/i.test(`${c.name ?? ''} ${c.nameJa ?? ''}`));
for (const c of hit) {
  console.log('='.repeat(70));
  console.log(`id=${c.id}  ${c.name} / ${c.nameJa}  ${c.cost}費 ${c.atk}/${c.life} ${c.cls}`);
  console.log(`text: ${String(c.text ?? '').replace(/\n/g, ' | ')}`);
  console.log(`effects: ${JSON.stringify(c.effects)}`);
  if (c.evoText) console.log(`evoText: ${String(c.evoText).replace(/\n/g, ' | ')}`);
}
console.log(`\n共 ${hit.length} 张含「安娜」`);
