// 临时：按卡号打印卡库原文（效果文本、关键词、token）。
// 用法：node tools/train/tmp_card_text.mjs [id,id,...]
import { readFileSync } from 'node:fs';

const IDS = (process.argv[2] || '10514120,10714120,90011110,90011310')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter(Number.isFinite);

const db = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
const list = Array.isArray(db) ? db : (db.cards ?? Object.values(db)[0]);

for (const id of IDS) {
  const c = list.find((x) => Number(x.id ?? x.card_id ?? x.cardId) === id);
  if (!c) {
    console.log(`${id}  MISSING`);
    continue;
  }
  console.log('='.repeat(72));
  console.log(`${id}  ${c.nameJa || c.name_jpn || '?'}  /  ${c.name || c.name_chs || ''}`);
  const picks = ['cost', 'atk', 'attack', 'life', 'hp', 'health', 'type', 'cls', 'class'];
  console.log('  ' + picks.filter((k) => c[k] !== undefined).map((k) => `${k}=${c[k]}`).join('  '));
  for (const k of ['keywords', 'keyword', 'tokens', 'token', 'traits', 'rarity']) {
    if (c[k] !== undefined && c[k] !== null) console.log(`  ${k}: ${JSON.stringify(c[k])}`);
  }
  for (const k of ['text', 'textJa', 'text_jpn', 'effect', 'effects', 'skill', 'desc']) {
    if (c[k]) console.log(`  ${k}: ${String(JSON.stringify(c[k])).slice(0, 800)}`);
  }
  const rest = Object.keys(c).filter((k) => !picks.includes(k) && !['id', 'card_id', 'cardId', 'nameJa', 'name_jpn', 'name', 'name_chs'].includes(k));
  if (rest.length) console.log(`  其他字段: ${rest.join(',')}`);
}
