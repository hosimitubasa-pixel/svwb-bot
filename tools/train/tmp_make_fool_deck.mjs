// 生成「愚者·增幅」卡组文件（用户 2026-02 截图 + 逐项确认的 15 种 / 40 张）。
//
// 打法（用户原话）：
//   「不断出愚者，减对方血量上限，然后用655疾驰，明月花等斩杀。这是增幅卡组，
//     要注意刷振幅不要刷空气。传承的意志可以复活愚者，也可以解场，加攻。
//     超进化要留给愚者，超进化后积极过牌，找愚者减上限。超进化前划水解场为主。」
//
// 不手写 JSON：cost/type 从卡库取，costCurve/avgCost 按张数算，避免手抄错。
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const CARDS = JSON.parse(readFileSync(join(ROOT, 'data', 'cards', 'sv-cards.json'), 'utf8'));
const DB = new Map(CARDS.map((c) => [String(c.id), c]));

// [cardId, count]
const LIST = [
  ['10503210', 3], // 大游戏世界        1费 中立护符 吟唱5·谢幕曲抽2
  ['11003210', 2], // 理想国·涅格尔赫亚 1费 中立护符 证据·启动抽1
  ['10534110', 3], // 漫步的《愚者》·琳库露 1费 1/1 纹章→对手上限-2
  ['10031310', 3], // 智慧光辉           1费 抽1
  ['10131320', 3], // 暴风破             1费 打X（X随增幅涨）
  ['11032310', 3], // 解谜旋律           1费 召唤神域的物证
  ['10803310', 3], // 传承的意志         2费 3模式（解场/亡者召还2/全体+1攻）
  ['10832310', 2], // 其乐融融的团聚     2费 回2血+全体手牌增幅1
  ['10531310', 2], // 明越花的转变       2费 舍1抽2
  ['11033310', 2], // 诺茵华薇儿的审讯   2费 神域的物证入手+纹章
  ['10833110', 3], // 玛纳利亚文书官·琪可 3费 3/2 魔弹×2入手
  ['10833310', 3], // 钢铁的小憩         3费 抽2+回费
  ['10832110', 3], // 快乐绽花·萨米&玛莉 5费 1/2
  ['10834110', 2], // 恩爱的大地·坦忒拉&拉缇卡 6费 5/5 疾驰（=655疾驰）
  ['10534120', 3], // 明越花·阿罗        10费 4/4 增幅·进化转疾驰
];

const OUT = join(ROOT, 'data', 'decks', 'svwb-巫师-17.json');

const cards = [];
const curve = new Map();
let costSum = 0;
let total = 0;
for (const [id, count] of LIST) {
  const c = DB.get(id);
  if (!c) throw new Error(`卡库里没有 ${id}`);
  const cost = Number(c.cost) || 0;
  cards.push({
    id,
    name: c.name,
    count,
    avgCount: count,
    presence: 1,
    cost,
    type: c.type,
    expectedTurn: cost,
  });
  curve.set(cost, (curve.get(cost) ?? 0) + count);
  costSum += cost * count;
  total += count;
}
if (total !== 40) throw new Error(`张数 ${total} != 40`);

const deck = {
  id: '巫师-17',
  name: '愚者增幅',
  class: '巫师',
  archetype: '愚者增幅',
  source: { sampleDecks: 0, representative: null, deckIds: [], note: '用户截图手工确认（2026-02）' },
  prior: 0.0015,
  signature: ['漫步的《愚者》·琳库露', '解谜旋律', '诺茵华薇儿的审讯', '理想国·涅格尔赫亚', '其乐融融的团聚'],
  costCurve: Object.fromEntries([...curve.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => [String(k), v])),
  avgCost: Math.round((costSum / total) * 100) / 100,
  decklist: LIST.map(([id, count]) => ({ id, name: DB.get(id).name, count })),
  winCondition: null,
  counterplay: [],
  cards,
};

if (existsSync(OUT) && !process.argv.includes('--force')) {
  throw new Error(`${OUT} 已存在，加 --force 覆盖`);
}
writeFileSync(OUT, `${JSON.stringify(deck, null, 2)}\n`, 'utf8');

console.log(`写入 ${OUT}`);
console.log(`张数 ${total} / 种类 ${LIST.length} / 平均费用 ${deck.avgCost}`);
console.log('费用曲线:', JSON.stringify(deck.costCurve));
for (const c of cards) console.log(`  ${String(c.cost).padStart(2)}费 ${c.type.padEnd(7)} x${c.count} ${c.name}`);
