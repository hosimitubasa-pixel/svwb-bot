// 查指定卡牌在卡库里实际注册了哪些 effects（判断「文本有、但引擎没实现」的惰性牌）。
// 用法：node tools/train/tmp_cardfx.mjs 10511120 10512310 ...
import { readFileSync } from 'node:fs';

const ids = process.argv.slice(2).filter((s) => /^\d+$/.test(s));
const db = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
const list = Array.isArray(db) ? db : (db.cards ?? Object.values(db));

for (const id of ids) {
  const c = list.find((x) => String(x.id) === id);
  if (!c) { console.log(`${id}  ❌ 卡库中找不到`); continue; }
  const fx = c.effects ?? c.abilities ?? null;
  console.log(`\n=== ${id}  ${c.name} / ${c.nameJa ?? ''}  ${c.cost}费 ${c.atk ?? '?'}/${c.life ?? '?'}  rot=${c.rotation !== false} ===`);
  console.log(`文本: ${String(c.text ?? '').replace(/\n/g, ' ')}`);
  if (!fx) { console.log('effects: ❌ 无（惰性牌）'); continue; }
  console.log(`effects: ${JSON.stringify(fx)}`);
}
