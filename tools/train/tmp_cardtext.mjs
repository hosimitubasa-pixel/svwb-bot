// 按 cardId 打印完整卡面文本，用于为某套卡组设计 Φ 项。
// 用法：node tools/train/tmp_cardtext.mjs --ids "11003210,10021110"
import fs from 'node:fs';

const arg = (n, d) => {
  const i = process.argv.indexOf('--' + n);
  return i > 0 ? process.argv[i + 1] : d;
};

const db = JSON.parse(fs.readFileSync(arg('db', 'data/cards/sv-cards.json'), 'utf8'));
const byId = new Map(db.map((c) => [String(c.id), c]));
const ids = String(arg('ids', '')).split(',').map((s) => s.trim()).filter(Boolean);

for (const id of ids) {
  const c = byId.get(id);
  if (!c) {
    process.stdout.write(`MISS ${id}\n`);
    continue;
  }
  const lines = [];
  lines.push(`=== ${id} ${c.name} / ${c.nameJa}  ${c.cost}费 ${c.atk}/${c.life} ${c.cls} ${c.type}`);
  if (c.text) lines.push(`  text: ${c.text}`);
  if (c.evoText) lines.push(`  evo : ${c.evoText}`);
  if (c.keywords?.length) lines.push(`  kw  : ${c.keywords.join(',')}`);
  if (c.evoKeywords?.length) lines.push(`  ekw : ${c.evoKeywords.join(',')}`);
  if (Array.isArray(c.effects) && c.effects.length) {
    lines.push(`  fx  : ${JSON.stringify(c.effects).slice(0, 900)}`);
  }
  process.stdout.write(lines.join('\n') + '\n');
}
