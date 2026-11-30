// 只读审计：deck 里谁能真正「造出」第一个土之印护符（土之印载体）。
// 背景：addEarthSigil 只在**已有**土之印护符上累加 stack，没有载体时 +N 静默为 0。
// 所以要判断一套土之印卡组是否「启动得了」，必须看有没有卡能把土之印护符放进 amulets。
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';

const cards = loadCards().cards;
const idx = new Map(cards.map((k) => [String(k.id), k]));
const SIGIL = '90031210'; // 大地之魔片

const sigilCarrier = (k) =>
  k?.type === 'amulet' && Array.isArray(k.keywords) && k.keywords.includes('土之印');

const carrier = idx.get(SIGIL);
console.log('载体', SIGIL, carrier?.name,
  JSON.stringify({ type: carrier?.type, keywords: carrier?.keywords, cost: carrier?.cost }));

const deckNo = Number(process.argv[2] ?? 63);
const deck = loadDecks().decks[deckNo];
const entries = deck.cards ?? deck.list ?? [];
const tally = new Map();
for (const e of entries) {
  const id = String(e.id ?? e.cardId ?? e);
  tally.set(id, (tally.get(id) ?? 0) + (e.count ?? 1));
}

console.log(`\n=== deck ${deckNo} ${deck.name ?? ''} （${entries.length} 条目 / ${[...tally.values()].reduce((a, b) => a + b, 0)} 张）`);
let makeCount = 0;
for (const [id, n] of tally) {
  const k = idx.get(id);
  if (!k) { console.log(id, `x${n}`, '<不在卡表>'); continue; }
  const ef = JSON.stringify(k.effects ?? null);
  const tags = [];
  if (ef.includes('earthSigil')) tags.push('earthSigil累加');
  if (ef.includes(SIGIL)) tags.push('造土片');
  if (k.type === 'amulet' && sigilCarrier(k)) tags.push('本身就是土印载体');
  // 任何把 amulet 放进场的路径
  if (ef.includes('"amulet"')) tags.push('amulet字段');
  if (ef.includes('enemyFollowerAll')) tags.push('AOE');
  const mine = tags.filter((t) => t.includes('造土片') || t.includes('载体') || t.includes('amulet字段'));
  if (mine.length) makeCount += n;
  console.log(id, `x${n}`, `[${k.cardType}]`.padEnd(10), `cost${k.cost}`, k.name,
    tags.length ? `<${tags.join(',')}>` : '');
}
console.log(`\n能产生土印载体的张数：${makeCount}`);

console.log('\n=== 全卡表中所有土印载体（cardType=amulet 且 keywords 含 土之印）');
const all = cards.filter(sigilCarrier);
console.log(`共 ${all.length} 张：`, all.map((k) => `${k.id} ${k.name}(cost${k.cost})`).join(' / '));

console.log('\n=== 全卡表里 effects 直接引用 90031210 的卡（真正能造土片的）');
const makers = cards.filter((k) => JSON.stringify(k.effects ?? null).includes(SIGIL));
console.log(`共 ${makers.length} 张：`);
for (const k of makers) {
  console.log(' ', k.id, `[${k.cardType}]`, `cost${k.cost}`, k.name,
    JSON.stringify(k.effects).slice(0, 160));
}
