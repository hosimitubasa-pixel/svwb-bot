// 临时探测：抽查生成的卡组文件是否自洽。
import fs from 'node:fs';

const dir = new URL('../data/decks/', import.meta.url);
const cardFile = JSON.parse(fs.readFileSync(new URL('../data/cards/sv-cards.json', import.meta.url), 'utf8'));
const cardList = Array.isArray(cardFile) ? cardFile : cardFile.cards;
const byCost = new Map(cardList.map((c) => [c.id, c.cost]));
const names = ['svwb-龙-01.json', 'svwb-精灵-01.json', 'svwb-复仇者-01.json'];

for (const f of names) {
  const j = JSON.parse(fs.readFileSync(new URL(f, dir), 'utf8'));
  const total = j.cards.reduce((a, c) => a + c.count, 0);
  const sumCost = j.cards.reduce((a, c) => a + c.cost * c.count, 0);
  console.log(`\n=== ${f} ===`);
  console.log(`id=${j.id}  name=${j.name}`);
  console.log(`archetype=${j.archetype}  prior=${j.prior}  样本=${j.source.sampleDecks}`);
  console.log(`品种=${j.cards.length}  总张数=${total}  声明avgCost=${j.avgCost}  实算=${(sumCost / total).toFixed(2)}  职业=${j.class}`);
  console.log('curve=' + JSON.stringify(j.costCurve));
  console.log('signature=' + j.signature.join(' / '));
  for (const c of j.cards.slice(0, 6)) {
    console.log(`   ${c.cost}费 ${c.name} ×${c.count}  presence=${c.presence}  ${c.type}`);
  }
}

// 全局一致性检查
const all = fs.readdirSync(dir).filter((f) => f.startsWith('svwb-'));
let bad = 0;
const ids = new Set();
let covered = 0;
for (const f of all) {
  const j = JSON.parse(fs.readFileSync(new URL(f, dir), 'utf8'));
  if (ids.has(j.id)) { console.log(`重复 id: ${j.id}`); bad++; }
  ids.add(j.id);
  if (!j.class) { console.log(`${f}: 缺 class`); bad++; }
  if (!j.signature.length) { console.log(`${f}: 招牌卡为空`); bad++; }

  // decklist 必须是自洽的一套 40 张
  const dl = j.decklist.reduce((a, c) => a + c.count, 0);
  if (dl !== 40) { console.log(`${f}: decklist 总张数 ${dl} != 40`); bad++; }

  // count 应与 decklist 一致（count 是代表卡组的真实张数）
  const dlMap = new Map(j.decklist.map((c) => [c.id, c.count]));
  for (const c of j.cards) {
    if ((dlMap.get(c.id) ?? 0) !== c.count) { console.log(`${f}: ${c.name} count=${c.count} 与 decklist 不符`); bad++; break; }
    if (c.presence > 1 || c.presence < 0) { console.log(`${f}: ${c.name} presence=${c.presence} 越界`); bad++; break; }
  }

  // 费用曲线合计应等于 40，avgCost 应按真实卡表
  const curveSum = Object.values(j.costCurve).reduce((a, b) => a + b, 0);
  if (curveSum !== 40) { console.log(`${f}: 费用曲线合计 ${curveSum} != 40`); bad++; }
  const realAvg = j.decklist.reduce((a, c) => a + (byCost.get(c.id) ?? 0) * c.count, 0) / 40;
  if (Math.abs(realAvg - j.avgCost) > 0.02) { console.log(`${f}: avgCost=${j.avgCost} 实算=${realAvg.toFixed(2)}`); bad++; }

  // name 应该是原型名而不是玩家自起的名字
  if (j.name !== j.archetype) { console.log(`${f}: name 与 archetype 不一致`); bad++; }

  covered += j.source.sampleDecks;
}
const raw = JSON.parse(fs.readFileSync(new URL('../data/decks/raw/sv-wb-decks-raw.json', import.meta.url), 'utf8'));
console.log(`\n卡组文件 ${all.length} 个，问题 ${bad} 个`);
console.log(`建模覆盖 ${covered}/${raw.decks.length} 套 = ${((covered / raw.decks.length) * 100).toFixed(1)}%`);
const generic = JSON.parse(fs.readFileSync(new URL('_generic.json', dir), 'utf8'));
console.log(`兜底卡组: ${generic.cards.length} 种，招牌卡=${generic.signature.join('/')}`);

const byClass = new Map();
for (const f of all) {
  const j = JSON.parse(fs.readFileSync(new URL(f, dir), 'utf8'));
  byClass.set(j.class, (byClass.get(j.class) ?? 0) + 1);
}
console.log('职业分布: ' + [...byClass].map(([k, v]) => `${k}:${v}`).join('  '));

// 名字唯一性
const nameSet = new Set();
let dupName = 0;
for (const f of all) {
  const j = JSON.parse(fs.readFileSync(new URL(f, dir), 'utf8'));
  const key = `${j.class}|${j.archetype}`;
  if (nameSet.has(key)) { console.log(`重名: ${key}`); dupName++; }
  nameSet.add(key);
}
console.log(`职业内原型重名: ${dupName}`);
