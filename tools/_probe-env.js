// 验证：环境边界 + 已抓卡组是否全部符合当前环境卡池。
import fs from 'node:fs';
import { loadCards } from '../src/knowledge/cards.js';

const lib = loadCards();
const raw = JSON.parse(fs.readFileSync(new URL('../data/cards/raw/sv-wb-decks-raw.json', import.meta.url), 'utf8'));

// 1. 传说揭幕里那 1 张仍标记环境内的卡
console.log('=== setId=10001 传说揭幕 中 rotation=true 的卡 ===');
for (const c of lib.cards.filter((x) => x.setId === 10001 && x.rotation)) {
  console.log(`  ${c.name} (${c.id}) ${c.cost}费 ${c.cls} ${c.type} starterCard=${c.starterCard} rarity=${c.rarity}`);
}

// 2. 环境内卡池的 setId 集合（排除 token）
const rotSets = new Set(lib.cards.filter((c) => c.rotation && !c.isToken).map((c) => c.setId));
console.log(`\n环境内卡包 setId: ${[...rotSets].sort((a, b) => a - b).join(', ')}`);

// 3. 已抓卡组是否全部符合环境
const envIds = new Set(lib.cards.filter((c) => c.rotation && !c.isToken).map((c) => c.id));
let ok = 0;
const offenders = new Map();
const setHits = new Map();
for (const d of raw.decks) {
  let bad = 0;
  for (const id of Object.keys(d.deckCardNum)) {
    const c = lib.byId(id);
    if (!c) { bad++; continue; }
    setHits.set(c.set ?? '(token)', (setHits.get(c.set ?? '(token)') ?? 0) + 1);
    if (!envIds.has(c.id)) {
      bad++;
      offenders.set(c.name, (offenders.get(c.name) ?? 0) + 1);
    }
  }
  if (bad === 0) ok++;
}

console.log(`\n=== 已抓 ${raw.decks.length} 套卡组的环境合规性 ===`);
console.log(`  完全符合当前环境卡池: ${ok} 套`);
console.log(`  含环境外卡: ${raw.decks.length - ok} 套`);
if (offenders.size) {
  console.log('  环境外卡 TOP10（卡名 → 出现卡组数）:');
  for (const [n, v] of [...offenders].sort((a, b) => b[1] - a[1]).slice(0, 10)) console.log(`    ${n}  ${v}`);
}

console.log('\n=== 已抓卡组用到的卡来自哪些卡包（按张数）===');
for (const [k, v] of [...setHits].sort((a, b) => b[1] - a[1])) console.log(`  ${String(k).padEnd(14)} ${v} 张`);
