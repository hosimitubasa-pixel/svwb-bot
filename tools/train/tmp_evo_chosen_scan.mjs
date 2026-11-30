// 【扫描】有多少张卡的「进化时 / 超进化时」效果带**指向性** op（需要玩家选目标）？
//
// 背景：legality.js 生成的 EVOLVE 动作只有 {attackerIndex, mode}，不带 targetIndex；
// 而 core/damage.js 的 applyTransformOp 在拿不到 chosenUnit 时 **直接 return**。
// ⇒ 明越花·阿罗（10534120）的 onEvolve.transform → 壮丽大神隼 永远不会发生。
// 本探针只统计影响面，不改任何东西。
import { loadCards } from '../../src/knowledge/cards.js';

const lib = await loadCards();

const CHOSEN = new Set([
  'boardCardChosen', 'selfFollowerChosen', 'enemyFollowerChosen',
  'selfAmuletPick', 'selfFollowerPick', 'enemyFollowerSameName',
]);

// 递归找 effects 树里所有 to ∈ CHOSEN 的 op，返回 {path, ops}
function walk(node, path, hits) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach((v, i) => walk(v, `${path}[${i}]`, hits));
    return;
  }
  const to = node.to;
  if (typeof to === 'string' && CHOSEN.has(to)) {
    hits.push({ path, op: node.op ?? '(no op)', to, cardId: node.cardId });
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === 'to' || k === 'op') continue;
    if (v && typeof v === 'object') walk(v, `${path}.${k}`, hits);
  }
}

const EVO_PHASES = ['onEvolve', 'onSuperEvolve', 'onEvolveSuper', 'onEvolveInstead', 'onSuperEvolveInstead'];

const byCard = [];
for (const c of lib.cards ?? []) {
  const hits = [];
  walk(c.effects ?? {}, 'effects', hits);
  const evoHits = hits.filter((h) => EVO_PHASES.some((p) => h.path.includes(p)));
  if (evoHits.length) byCard.push({ id: String(c.id), name: c.name, hits: evoHits });
}

// 全部 hit 的 to 词分布
const toCount = new Map();
for (const r of byCard) for (const h of r.hits) toCount.set(h.to, (toCount.get(h.to) ?? 0) + 1);

console.log(`卡库共 ${(lib.cards ?? []).length} 张；进化时带指向性 op 的卡：${byCard.length} 张`);
console.log('\n按 to 词分布：');
for (const [k, v] of [...toCount.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${String(v).padStart(4)}  ${k}`);
}

console.log('\n逐卡（前 60 张）：');
for (const r of byCard.slice(0, 60)) {
  const kinds = [...new Set(r.hits.map((h) => `${h.op}:${h.to}`))].join(' | ');
  console.log(`  ${r.id.padEnd(9)} ${String(r.name).padEnd(22)} ${kinds}`);
}

// 重点：明月花是否在列
const moon = byCard.find((r) => r.id === '10534120');
console.log(`\n10534120 明越花·阿罗 在列吗：${moon ? '是' : '否'}`);
if (moon) for (const h of moon.hits) console.log(`    ${h.path}  ${h.op} → to=${h.to} cardId=${h.cardId}`);

// 明月花卡面 + onEvolve 原文，用来判断「变身的合法目标是自己的还是双方的」
const m = (lib.cards ?? []).find((c) => String(c.id) === '10534120');
if (m) {
  console.log('\n=== 10534120 明越花·阿罗 ===');
  console.log('  cost =', m.cost, ' type =', m.type, ' attack =', m.attack, ' life =', m.life, ' keywords =', JSON.stringify(m.keywords));
  console.log('  skill_text =', JSON.stringify(m.common?.skill_text ?? m.skill_text ?? null));
  console.log('  onEvolve   =', JSON.stringify((m.effects ?? {}).onEvolve));
}

// 【最小修复面】哪些卡的进化效果是 transform 族（非伤害类）且需要玩家选目标？
// 这一类在 core/damage.js 的 applyTransformOp 里是「拿不到目标就什么都不做」，
// 与伤害类的「自动降级打最优」不同 ⇒ 会被静默吞掉。
const OP_SEG = /\.(transform|transformRandom)\[/;
console.log('\n=== 进化时 transform 族 + 需选目标（硬失效面）===');
let hard = 0;
for (const r of byCard) {
  const t = r.hits.filter((h) => OP_SEG.test(h.path));
  if (!t.length) continue;
  hard += 1;
  console.log(`  ${r.id.padEnd(9)} ${String(r.name).padEnd(22)} ${[...new Set(t.map((h) => h.to))].join(',')}`);
}
console.log(`  共 ${hard} 张`);
