// 把 deck 06 的三处换血拆成三个单变量变体（136/137/138），用于定位 +14pp 来自哪一处、
// 以及 −2pp 的退化是谁造成的。全部以 130 为基准，只做一对一的 1 换 1。
import { readFileSync, writeFileSync } from 'node:fs';

const SRC = 'data/decks/svwb-龟-连击妖-01.json';
const base = JSON.parse(readFileSync(SRC, 'utf8'));

// [文件名, id, 显示名, variant, 被删的牌, 加入的牌]
const specs = [
  ['svwb-龟-连击妖-06a.json', 'svwb-custom-comboelf-06a', '连击妖（130 橙酔→相棒犬）', 'combo-3hits-fuel-swapA', '緋岸橙酔', { name: '传心搭档犬', nameJa: '伝心の相棒犬', cls: '精灵', cost: 4 }],
  ['svwb-龟-连击妖-06b.json', 'svwb-custom-comboelf-06b', '连击妖（130 优雅→相棒犬）', 'combo-3hits-fuel-swapB', '優雅なる虫風花', { name: '传心搭档犬', nameJa: '伝心の相棒犬', cls: '精灵', cost: 4 }],
  ['svwb-龟-连击妖-06c.json', 'svwb-custom-comboelf-06c', '连击妖（130 飞翔→狼人）', 'combo-3hits-fuel-swapC', '虫風花の飛翔', { name: '咆哮狼人', nameJa: 'ハウリングウルフマン', cls: '中立', cost: 6 }],
];

for (const [file, id, name, variant, dropJa, add] of specs) {
  const out = structuredClone(base);
  out.id = id;
  out.name = name;
  out.nameJa = name;
  out.variant = variant;
  out.derivedFrom = 'svwb-custom-comboelf-01';

  let dropped = 0;
  out.cards = out.cards.map((c) => {
    if (c.nameJa !== dropJa) return c;
    dropped = 1;
    return { ...c, count: c.count - 1 };
  }).filter((c) => c.count > 0);
  if (!dropped) throw new Error(`${file}: 基准里找不到 ${dropJa}`);

  out.cards.push({ ...add, count: 1, presence: 1, avgCount: 1 });
  out.totalCards = out.cards.reduce((s, c) => s + c.count, 0);

  out.guide = {
    plan: `单变量变体：仅把 1 张「${dropJa}」换成 1 张「${add.nameJa}」，其余 39 张与 130 完全一致，用来把 deck 06 的换血拆到可归因。`,
    changes: { [dropJa]: '1 -> 0', [add.nameJa]: '+1' },
    notes: '注意：牌张数与 130 相同，但索引不同，bench 需要用 --deck-index 单独指定。',
  };

  writeFileSync(`data/decks/${file}`, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
  console.log(`${file}  ${name}  合计 ${out.totalCards} 张（-1 ${dropJa} / +1 ${add.nameJa}）`);
}
