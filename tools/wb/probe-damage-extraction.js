// 校验伤害提取结果：按卡类型分组，并把「从者/护符」抽出来对照原文。
// 从者卡带伤害必须能解释得通（有【入场曲】前缀），否则说明上下文判断失效。
import fs from 'node:fs';

const raw = JSON.parse(fs.readFileSync(new URL('../../data/cards/sv-cards.json', import.meta.url), 'utf8'));
const cards = raw.cards ?? raw;

const SCOPE = new Set([10000, 10004, 10005, 10006, 10007, 10008, 10009]);
const setOf = (c) => c.setId ?? c.set?.id ?? c.set;
const inScope = cards.filter((c) => SCOPE.has(setOf(c)));
const withDmg = inScope.filter((c) => c.effects?.onPlay?.damage?.length);

const byType = new Map();
for (const c of withDmg) byType.set(c.type, (byType.get(c.type) ?? 0) + 1);

// 全库 type 词表：判断 card.type === 'spell' 是否写对
const allTypes = new Map();
for (const c of inScope) allTypes.set(c.type, (allTypes.get(c.type) ?? 0) + 1);

console.log(`环境内带伤害效果的卡：${withDmg.length} 张`);
console.log('全库 type 词表：', JSON.stringify(Object.fromEntries(allTypes)));
console.log('带伤害的按类型：', JSON.stringify(Object.fromEntries(byType)));

// target 分布
const byTarget = new Map();
for (const c of withDmg) {
  for (const d of c.effects.onPlay.damage) {
    byTarget.set(d.to, (byTarget.get(d.to) ?? 0) + 1);
  }
}
console.log('\ntarget 分布：');
for (const [t, n] of [...byTarget].sort((a, b) => b[1] - a[1])) console.log(`${String(n).padStart(3)}  ${t}`);

// 从者/护符：必须能看出是哪句触发的。全量打印，数量不大便于人工核对。
console.log('\n--- 从者/护符 的伤害（逐条核对原文）---');
for (const c of withDmg.filter((x) => x.type !== 'spell')) {
  console.log(`\n${c.name} [${c.type}] ${c.cost}费 ${c.atk ?? '-'}/${c.life ?? '-'}`);
  console.log(`  原文：${(c.text ?? '').replace(/\n/g, ' / ')}`);
  console.log(`  提取：${JSON.stringify(c.effects.onPlay.damage)}`);
}
