// 生成新的 deck 63（svwb-巫师-16.json）：用户新截图构筑 14 种 / 40 张。
// 卡名/费用/类型全部从 data/cards/sv-cards.json 取，避免手写错。
import fs from 'node:fs';

const LIST = [
  ['10031310', 3], // 智慧光辉        1费 spell
  ['10131320', 3], // 暴风破          1费 spell
  ['10031210', 3], // 魔女的炼金炉    1费 amulet
  ['10731120', 3], // 小型怪兽        2费 minion
  ['10732310', 3], // 暴食的零嘴      2费 spell
  ['10832310', 3], // 其乐融融的团聚  2费 spell
  ['11033310', 2], // 诺茵华薇儿的审讯 2费 spell
  ['10732110', 3], // 迷人怪兽        3费 minion
  ['10833110', 3], // 玛纳利亚文书官·琪可 3费 minion
  ['10833310', 3], // 钢铁的小憩      3费 spell
  ['11032110', 3], // 无聊顾问        4费 minion
  ['11034110', 3], // 迷歌侦探·诺茵华薇儿 4费 minion
  ['11034120', 2], // 劫焰奇美拉      8费 minion
  ['10534120', 3], // 明越花·阿罗     10费 minion
];

const cards = JSON.parse(fs.readFileSync('data/cards/sv-cards.json', 'utf8'));
const byId = new Map(cards.map(c => [String(c.id), c]));
const NAMES_JA = {};

const decklist = [];
const cardEntries = [];
const curve = {};
let numSpell = 0, numMinion = 0, numAmulet = 0, total = 0, costSum = 0;

for (const [id, count] of LIST) {
  const c = byId.get(id);
  if (!c) throw new Error(`card not found: ${id}`);
  if (c.isToken) throw new Error(`token card in deck: ${id} ${c.name}`);
  decklist.push({ id, name: c.name, count });
  const e = {
    id,
    name: c.name,
    ...(NAMES_JA[id] ? { nameJa: NAMES_JA[id] } : { nameJa: c.nameJa ?? undefined }),
    cls: c.cls,
    cost: c.cost,
    type: c.type,
    count,
    presence: 1,
    avgCount: count,
  };
  if (e.nameJa === undefined) delete e.nameJa;
  cardEntries.push(e);
  curve[c.cost] = (curve[c.cost] ?? 0) + count;
  if (c.type === 'spell') numSpell += count;
  else if (c.type === 'minion') numMinion += count;
  else if (c.type === 'amulet') numAmulet += count;
  total += count;
  costSum += c.cost * count;
}
if (total !== 40) throw new Error(`deck total ${total} != 40`);

const out = {
  id: '巫师-16',
  name: '证据土片巫师',
  nameJa: '証拠アースゴーレムウィッチ',
  class: '巫师',
  archetype: '土之秘术巫师',
  source: {
    sampleDecks: 1,
    representative: null,
    decklist: 'user-screenshot',
    transcribedAt: '2026-11-01',
    imageFile: 'x2.png',
    note:
      '用户提供第二版截图转录（基准训练卡组：证据土片巫师）。14种/40张，移出饕餮魔咒3/拉拉安瑟姆3/可爱杰作3/戏法女巫3/解谜旋律3/歌剧助手3，加入智慧光辉3/暴风破3/其乐融融的团聚3/琪可3/钢铁的小憩3/明越花·阿罗3，审讯2保持不变、奇美拉3→2',
  },
  signature: [],
  prior: 0.0015,
  winCondition: null,
  counterplay: [],
  costCurve: curve,
  avgCost: Math.round((costSum / total) * 100) / 100,
  numSpell,
  numMinion,
  numAmulet,
  decklist,
  cards: cardEntries,
  phi: { sigilWeight: 1.5 },
  phiKeyCards: [10534120, 11034120],
  phiSource:
    'sigilWeight=1.5 沿用旧判据：土之印产生者 = 炼金炉3 + 小型怪兽3 + 暴食的零嘴3 + 迷人怪兽3(谢幕曲) = 12/40 = 30% ≥ 阈值 12 张，与上一版同构',
  phiKeyCardsSource:
    '制胜牌（Φ 两维 x.keyInHand / x.keyReady）：11034120 劫焰奇美拉（8 费，伤害按土之印数分配，主斩杀）、10534120 明越花·阿罗（10 费【魔力增幅时】费用-1，增幅到 0 费即为单解 10 点，为奇美拉开路）。迷歌侦探（纹章每回合+1PP）与琪可（0 费玛纳利亚魔弹）是引擎件而非终结手段，不进 key 两维，避免把 dims 29/30 的「终结牌在手」语义稀释掉',
};
out.phiKeyCardsSource = out.phiKeyCardsSource;

fs.writeFileSync('data/decks/svwb-巫师-16.json', JSON.stringify(out, null, 2) + '\n', 'utf8');
console.log(`ok total=${total} kinds=${decklist.length} avgCost=${out.avgCost} curve=${JSON.stringify(curve)} spell=${numSpell} minion=${numMinion} amulet=${numAmulet}`);
