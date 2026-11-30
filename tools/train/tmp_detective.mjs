// 查 deck 63 里所有「侦探」相关卡的实际数据与 effects，确认「启动一次减1费」有没有被声明。
import fs from 'node:fs';

const cards = JSON.parse(fs.readFileSync('data/cards/sv-cards.json', 'utf8'));
const byId = new Map(cards.map((c) => [String(c.id), c]));
const deck = JSON.parse(fs.readFileSync('data/decks/svwb-巫师-16.json', 'utf8'));
const list = Array.isArray(deck) ? deck : (deck.cards ?? []);
const cnt = {};
for (const x of list) {
  const id = String(x?.cardId ?? x?.id ?? x);
  cnt[id] = (cnt[id] || 0) + 1;
}

console.log('=== deck 63 全部构成 ===');
for (const [id, n] of Object.entries(cnt)) {
  const c = byId.get(id);
  if (!c) { console.log(id, '(卡库缺失) x' + n); continue; }
  const ha = c.effects?.handActive ? ' handActive=' + JSON.stringify(c.effects.handActive) : '';
  console.log(`${id} ${c.name} ${c.cost}费 ${c.atk}/${c.life} x${n}${ha}`);
}

console.log('\n=== 卡库中全部「侦探」 ===');
for (const c of cards) {
  if (!/侦探/.test(c.name ?? '')) continue;
  console.log(`${c.id} ${c.name} ${c.cost}费 ${c.atk}/${c.life} cls=${c.cls} ${JSON.stringify(c.effects ?? null)}`);
}
