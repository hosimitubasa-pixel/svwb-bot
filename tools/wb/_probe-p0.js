// P0 动作空间盘点：融合 / 启动 / 土之秘术 / 选择 这四类动作在卡库里到底有多少张、
// 提取器已经吃下了多少。数字全部来自卡库，不靠估计。
import { loadCards } from '../../src/knowledge/cards.js';

const lib = loadCards();
const all = lib.cards;

const has = (re) => all.filter((c) => re.test(c.text ?? ''));
const withEffects = (fn) => all.filter((c) => fn(c.effects));
const pct = (a, b) => (b ? ((a / b) * 100).toFixed(1) : '0.0');

const rows = [];
const row = (label, cards, mapped) =>
  rows.push({
    label,
    cards: cards.length,
    mapped: mapped.length,
    rate: `${pct(mapped.length, cards.length)}%`,
  });

// 融合：【融合】是一个独立段落，和【入场曲】并列
const fusionText = has(/【融合/);
row(
  '【融合】',
  fusionText,
  withEffects((e) => e?.fusion),
);

// 启动：「启动」是场上的主动能力（护符/随从每回合可用一次）
const actText = has(/【启动/);
row(
  '【启动】',
  actText,
  withEffects((e) => e?.activate),
);

// 土之秘术：消耗 N 个土之印；土之印本身是 is_earth_sigil 的护符
const questText = has(/【土之秘术_?\d/);
const questCards = withEffects((e) => (e?.quest ?? []).some((q) => q.kind === '土之秘术'));
row(
  '【土之秘术】',
  questText,
  questCards,
);
const sigil = all.filter((c) => /土之印/.test(c.text ?? '') || c.isEarthSigil);
rows.push({ label: '土之印（产出源）', cards: sigil.length, mapped: sigil.length, rate: '—' });

// 选择：需要玩家做额外选择的交互（舍弃/消失/变身的对象）
const chooseText = has(/选择自己|选择1个|选择一张|选择自己的/);
row(
  '「选择…」交互',
  chooseText,
  [], // 没有独立 effects 字段，只有 onPlay 里的 target 语义
);

console.log('\n=== P0 动作空间盘点 ===');
console.log(`卡库总数 ${all.length}`);
console.log('');
console.log('类别'.padEnd(24) + '文本出现'.padStart(10) + '已提取'.padStart(10) + '覆盖率'.padStart(10));
for (const r of rows) {
  console.log(r.label.padEnd(24) + String(r.cards).padStart(10) + String(r.mapped).padStart(10) + r.rate.padStart(10));
}

const dump = (label, cards, n = 6) => {
  console.log(`\n--- ${label} 样本（前 ${n} 张）---`);
  for (const c of cards.slice(0, n)) {
    const t = (c.text ?? '').replace(/\s+/g, ' ').slice(0, 110);
    console.log(`  ${c.id} cost=${c.cost} ${c.type} ${c.name}`);
    console.log(`    ${t}`);
    if (c.effects) console.log(`    effects=${JSON.stringify(c.effects).slice(0, 170)}`);
  }
};
dump('【融合】', fusionText);
dump('【启动】', actText);
dump('【土之秘术】', questText);
