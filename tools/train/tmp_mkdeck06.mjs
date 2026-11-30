// 由 deck 130 生成变体 deck 06：只补「疾驰直伤」这条缺失的输出线，其余结构不动。
// 依据：负局诊断显示我方每回合场攻 <1、死亡时对手仍剩 ~12 HP —— 输在打不动脸，不是输在解场或资源。
import { readFileSync, writeFileSync } from 'node:fs';

const SRC = 'data/decks/svwb-龟-连击妖-01.json';
const DST = 'data/decks/svwb-龟-连击妖-06.json';

const d = JSON.parse(readFileSync(SRC, 'utf8'));
const out = structuredClone(d);

out.id = 'svwb-custom-comboelf-06';
out.name = '连击妖（鹿王改装·补疾驰）';
out.nameJa = 'コンボエルフ（鹿王改・疾馳追加）';
out.variant = 'combo-3hits-fuel-rushline';
out.derivedFrom = 'svwb-custom-comboelf-01';

// 删除：三张「功能与既有牌重复、且只在特定窗口有用」的单张
const drop = new Set(['緋岸橙酔', '優雅なる虫風花', '虫風花の飛翔']);
out.cards = out.cards.filter((c) => !drop.has(c.nameJa));

// 新增：4 费疾驰 + 神域的物证（连击燃料/抽牌）×2，6 费疾驰 ×1
const add = [
  { name: '传心搭档犬', nameJa: '伝心の相棒犬', cls: '精灵', cost: 4, count: 2 },
  { name: '咆哮狼人', nameJa: 'ハウリングウルフマン', cls: '中立', cost: 6, count: 1 },
];
for (const a of add) out.cards.push({ ...a, presence: 1, avgCount: a.count });

const total = out.cards.reduce((s, c) => s + c.count, 0);
out.totalCards = total;

out.guide = {
  plan: '在 130（鹿王改装版）基础上只做一件事：补「不依赖场面的疾驰直伤」。负局回放显示我方每回合结束时场攻长期 <1（妖精是突进，打不了脸），死亡时对手仍剩 ~12 HP，唯一打脸手段只有 7 费セタス与曲千代超进化 ⇒ 换入两张 4 费疾驰与一张 6 费疾驰，把「解场赢」改成「解场同时灌脸」。狐狸/连击/弹药引擎（大遊戯世界、発芽の組員、枝葉の舎弟頭、モエル、鹿王）全部保留，超进化优先级、莫埃尔回塞分层、留牌规则沿用 130。',
  changes: {
    '緋岸橙酔': '1 -> 0（4 费破坏 1 + 抽 1，与 3 费曲千代连击 3 的全场 4 伤重复）',
    '優雅なる虫風花': '1 -> 0（3 费抽 X，仅后期可用，抽牌已由大遊戯世界/舎弟頭覆盖）',
    '虫風花の飛翔': '1 -> 0（2 费分配 3 伤，与曲千代连击 3 的全体 4 伤重复）',
    '伝心の相棒犬': '+2 (11013110, 4 费 2/3 疾驰 + 召唤『神域的物证』)',
    'ハウリングウルフマン': '+1 (10612120, 6 费 5/3 疾驰)',
  },
  notes: '疾驰是本卡组唯一能把「场面优势」兑换成「主战者伤害」的通道；妖精 token 带突进，不能打脸。新增牌的 effects 已在引擎侧实现（相棒犬 onPlay.summon / ウルフマン 关键词疾驰）。',
};

writeFileSync(DST, `${JSON.stringify(out, null, 2)}\n`, 'utf8');

console.log(`写出 ${DST}`);
console.log(`  cards 种数 ${out.cards.length}  合计 ${total} 张`);
const byCost = new Map();
for (const c of out.cards) byCost.set(c.cost, (byCost.get(c.cost) ?? 0) + c.count);
console.log('  费用曲线: ' + [...byCost.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}费x${v}`).join('  '));
const byCostB = new Map();
for (const c of d.cards) byCostB.set(c.cost, (byCostB.get(c.cost) ?? 0) + c.count);
console.log('  130 曲线: ' + [...byCostB.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}费x${v}`).join('  '));
