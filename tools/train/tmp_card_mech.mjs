// 检查新构筑里三张「协同件」在卡库里是否带有引擎可结算的机制数据。
import fs from 'node:fs';
const cards = JSON.parse(fs.readFileSync('data/cards/sv-cards.json', 'utf8'));
const byId = new Map(cards.map(c => [String(c.id), c]));
const IDS = process.argv.slice(2);
for (const id of IDS) {
  const c = byId.get(id);
  if (!c) { console.log(`${id}  MISSING`); continue; }
  const eff = c.effects ?? null;
  const keys = eff ? Object.keys(eff) : [];
  console.log('='.repeat(70));
  console.log(`${id} ${c.name}  cost=${c.cost} type=${c.type} atk=${c.atk} life=${c.life}`);
  console.log(`  keywords=${JSON.stringify(c.keywords ?? [])}`);
  console.log(`  text=${String(c.text ?? '').replace(/\n+/g, ' | ').slice(0, 300)}`);
  console.log(`  evoText=${String(c.evoText ?? '').replace(/\n+/g, ' | ').slice(0, 300)}`);
  console.log(`  effects keys=${JSON.stringify(keys)}`);
  if (eff) console.log(`  effects=${JSON.stringify(eff).slice(0, 900)}`);
  if (c.emblems) console.log(`  emblems=${JSON.stringify(c.emblems).slice(0, 900)}`);
  const extra = Object.keys(c).filter(k => !['id','baseId','resourceId','name','nameJa','nameRuby','clsId','cls','typeId','type','cost','atk','life','deckLimit','rarity','setId','set','rotation','isToken','starterCard','starterAbilityChanged','tribeIds','tribe','hasTribe','text','evoText','flavour','keywords','keywordValues','evoKeywords','evoKeywordValues','questions','rawSkillText','effects','emblems','evoResourceId'].includes(k));
  if (extra.length) console.log(`  extraFields=${JSON.stringify(extra)}`);
}
