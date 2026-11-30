// 扫描若干卡组里「主战者回血」牌的分布，确认 ⑩「对手回血多 ⇒ 疾驰不优先进化」这条信号
// 在真实对手（deck 39 / 86 / 81）上到底有没有区分度，还是只有 0 张（那样开关永远不触发）。
//
// ⚠ 必须用 `effectsOf` 而不是裸读 `card.effects`：大量卡的效果是 `CARD_EFFECT_PATCH`
// 在登记期派生注入的，原始 JSON 里 `effects` 可能是空对象（上一版就是这么误报全 0 的）。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { effectsOf } from '../../src/core/effects.js';

const lib = loadDecks();
const cards = loadCards();
// ⚠ deck 的 `cards` 条目只有 `{name, nameJa, cls, cost, count}`，**没有 id**
// （上一版直接读 ent.id 得到 NaN，于是又一次误报全 0）。必须按名字反查。
const byName = new Map();
for (const c of cards.cards ?? []) {
  effectsOf(c);
  if (c?.name && !byName.has(c.name)) byName.set(c.name, c);
}

const DECK_IDS = String(process.argv[2] ?? '142,39,86,81,2,11').split(',').map(Number);

const healOf = (id) => {
  const fx = effectsOf(Number(id)) ?? {};
  const h = Array.isArray(fx.heal) ? fx.heal : [];
  return {
    lead: h.filter((x) => x && x.to === 'selfLeader').length,
    unit: h.filter((x) => x && x.to !== 'selfLeader').length,
  };
};

const deck0 = lib.decks?.[142];
console.log('deck.cards[0] = ' + JSON.stringify(deck0?.cards?.[0]));
console.log('');

for (const d of DECK_IDS) {
  const deck = lib.decks?.[d];
  if (!deck) { console.log(`deck ${d}: 不存在`); continue; }
  const list = Array.isArray(deck.cards) ? deck.cards : [];
  const lead = new Map();
  const unit = new Map();
  let copies = 0;
  for (const ent of list) {
    const nm = typeof ent === 'object' ? ent.name : String(ent);
    const n = Number(typeof ent === 'object' ? (ent.count ?? ent.n ?? 1) : 1) || 1;
    copies += n;
    const card = byName.get(nm);
    if (!card) { console.log(`  ?? 卡表里查不到: ${nm}`); continue; }
    const h = healOf(card.id);
    if (h.lead > 0) lead.set(nm, (lead.get(nm) ?? 0) + n);
    if (h.unit > 0) unit.set(nm, (unit.get(nm) ?? 0) + n);
  }
  const tot = [...lead.values()].reduce((a, b) => a + b, 0);
  const totU = [...unit.values()].reduce((a, b) => a + b, 0);
  console.log(`deck ${d} (${deck.name ?? ''}) 种类=${list.length} 总张数=${copies}`);
  console.log(`  主战者回血: ${lead.size} 种 / ${tot} 张  ${[...lead.entries()].map(([n, k]) => `${n}x${k}`).join(' ')}`);
  console.log(`  随从回血  : ${unit.size} 种 / ${totU} 张`);
}
