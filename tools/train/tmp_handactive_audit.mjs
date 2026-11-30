// 【handActive 审计】浅模拟（core/legality.js）不跑手牌被动通道，所以
// 「启动证据护符 ⇒ 手牌 swap」在 rollout 叶值里是不可见的。
//
// 想修就得让浅模拟也响应 handActive——但那会让**所有**含这类卡的卡组的
// rollout 行为改变，可能破坏已完成卡组（11/63/128）的部署表数字。
// 所以先数清楚：到底有多少张卡声明了 handActive，它们分别出现在哪些卡组里。
//
// 若只有 deck 129 的这 4 张 swap 卡，改动就是零风险的；否则要先评估回归面。
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';

const lib = await loadCards();
const arr = Array.isArray(lib) ? lib : (lib.cards ?? Object.values(lib));
const { decks } = loadDecks();

const deckHas = new Map(); // cardId -> [deckIndex...]
for (let i = 0; i < decks.length; i += 1) {
  for (const c of (decks[i]?.cards ?? [])) {
    const id = String(c?.id ?? '');
    if (!id) continue;
    if (!deckHas.has(id)) deckHas.set(id, []);
    deckHas.get(id).push(i);
  }
}

const hits = [];
for (const c of arr) {
  const e = c?.effects;
  const ha = e?.handActive;
  if (!ha || typeof ha !== 'object' || !Object.keys(ha).length) continue;
  const phases = Object.keys(ha);
  const desc = phases.map((p) => {
    const d = ha[p] ?? {};
    const bits = [];
    if (d.swapStats) bits.push('swap');
    if (d.attackBuff) bits.push(`atk+${d.attackBuff}`);
    if (d.healthBuff) bits.push(`hp+${d.healthBuff}`);
    if (d.cost) bits.push(`cost${JSON.stringify(d.cost)}`);
    if (d.grant) bits.push(`grant:${d.grant}`);
    return `${p}{${bits.join(',')}}`;
  }).join(' ');
  const id = String(c?.id ?? c?.cardId ?? '');
  hits.push({
    id,
    name: String(c?.name ?? ''),
    cls: String(c?.class ?? c?.cls ?? ''),
    desc,
    decks: deckHas.get(id) ?? [],
  });
}

console.log(`卡库共 ${arr.length} 张，声明 handActive 的 ${hits.length} 张：\n`);
for (const h of hits) {
  console.log(`  ${h.id} ${h.name} [${h.cls}]`);
  console.log(`      ${h.desc}`);
  console.log(`      出现在卡组: ${h.decks.length ? h.decks.join(',') : '（无）'}`);
}

const withDeck = hits.filter((h) => h.decks.length);
const touchOld = withDeck.filter((h) => h.decks.some((d) => d !== 129));
console.log(`\n小结：`);
console.log(`  只在 deck 129 出现: ${withDeck.filter((h) => h.decks.every((d) => d === 129)).length} 张`);
console.log(`  也出现在其它卡组（有回归风险）: ${touchOld.length} 张`);
for (const h of touchOld) console.log(`    ${h.id} ${h.name} → ${h.decks.join(',')}`);
