// 探针：对指定卡片的 onEvolve / onSuperEvolve 相位展开 op 列表，看 handCost 是否出现。
import fs from 'node:fs';
const url = new URL('../../src/core/effects.js', import.meta.url);
const { rememberEffects, effectsFor, expandEffects, evolutionPhases } =
  await import(url.href);
const cards = JSON.parse(fs.readFileSync('data/cards/sv-cards.json', 'utf8'));
rememberEffects(cards);
const id = process.argv[2] ?? '10833110';
const fx = effectsFor(id);
console.log('phases(super) =', JSON.stringify(evolutionPhases(fx, 'super')));
for (const phase of evolutionPhases(fx, 'super')) {
  const ops = expandEffects(fx, { phase });
  console.log(`[${phase}] ops=${ops.length}`);
  for (const o of ops) console.log('   ', JSON.stringify(o));
}
