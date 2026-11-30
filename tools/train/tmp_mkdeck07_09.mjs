// 在 138（飞翔→狼人 +2.26pp，唯一正贡献）基础上做狼人剂量梯度。
// 138 已证明 4 费相棒犬是拖累（137 +0.03、136 −2.51），本批只用 6 费 5/3 疾驰狼人。
import { readFileSync, writeFileSync } from 'node:fs';

const SRC = 'data/decks/svwb-龟-连击妖-01.json';
const base = JSON.parse(readFileSync(SRC, 'utf8'));

const WOLF = { name: '咆哮狼人', nameJa: 'ハウリングウルフマン', cls: '中立', cost: 6 };

// [文件名, id, 显示名, variant, 要删的牌 -> 删几张, 加几只狼人]
const specs = [
  ['svwb-龟-连击妖-07.json', 'svwb-custom-comboelf-07', '连击妖（130 +狼人×2 去飞翔橙酔）', 'combo-3hits-fuel-wolf2', { '虫風花の飛翔': 1, '緋岸橙酔': 1 }, 2],
  ['svwb-龟-连击妖-08.json', 'svwb-custom-comboelf-08', '连击妖（130 +狼人×2 去飞翔优雅）', 'combo-3hits-fuel-wolf2b', { '虫風花の飛翔': 1, '優雅なる虫風花': 1 }, 2],
  ['svwb-龟-连击妖-09.json', 'svwb-custom-comboelf-09', '连击妖（130 +狼人×3）', 'combo-3hits-fuel-wolf3', { '虫風花の飛翔': 1, '緋岸橙酔': 1, '優雅なる虫風花': 1 }, 3],
];

for (const [file, id, name, variant, drops, wolfCount] of specs) {
  const out = structuredClone(base);
  out.id = id;
  out.name = name;
  out.nameJa = name;
  out.variant = variant;
  out.derivedFrom = 'svwb-custom-comboelf-01';

  out.cards = out.cards.map((c) => (drops[c.nameJa] ? { ...c, count: c.count - drops[c.nameJa] } : c))
    .filter((c) => c.count > 0);
  for (const [ja, n] of Object.entries(drops)) {
    if (!base.cards.some((c) => c.nameJa === ja)) throw new Error(`${file}: 找不到 ${ja}`);
  }

  out.cards.push({ ...WOLF, count: wolfCount, presence: 1, avgCount: wolfCount });
  out.totalCards = out.cards.reduce((s, c) => s + c.count, 0);

  const changes = { ...Object.fromEntries(Object.entries(drops).map(([k, v]) => [k, `-${v}`])), ハウリングウルフマン: `+${wolfCount} (10612120, 6 费 5/3 疾驰)` };
  out.guide = {
    plan: '狼人剂量梯度实验。138（飞翔 → 狼人 1 张）在 8 seed × 4 对手上是唯一正贡献（+2.26pp），且 4 费相棒犬为零/负贡献，故本批只加 6 费 5/3 疾驰狼人，探索最佳张数。',
    changes,
    notes: '6 费位与鹿王竞争：狼人×3 + 鹿王×2 = 5 张 6 费，可能挤压 7 费セタス的上手节奏。',
  };

  writeFileSync(`data/decks/${file}`, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
  const byCost = new Map();
  for (const c of out.cards) byCost.set(c.cost, (byCost.get(c.cost) ?? 0) + c.count);
  console.log(`${file}  ${name}  合计 ${out.totalCards} 张  曲线 ${[...byCost.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}:${v}`).join(' ')}`);
}
