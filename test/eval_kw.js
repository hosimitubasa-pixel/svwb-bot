// 被忽略字段审计：keywordValues / evoKeywords / evoKeywordValues / quest.implemented
//
// 这几个字段从来没有被任何代码读过（adapter 只取 keywords），但它们正是
// 【爆能强化_4】【土之秘术_1】【融合_N】里的那个 N —— 也就是「每个字段都生效」
// 的主要缺口之一。
import { loadCards } from '../src/knowledge/cards.js';

const { cards } = await loadCards();
const nz = (v) => v != null && (!Array.isArray(v) || v.length > 0) && (typeof v !== 'object' || Object.keys(v).length > 0);

const kwv = cards.filter((c) => nz(c.keywordValues));
const evokw = cards.filter((c) => nz(c.evoKeywords));
const evokwv = cards.filter((c) => nz(c.evoKeywordValues));
console.log(`keywordValues 非空 ${kwv.length} 张 / evoKeywords 非空 ${evokw.length} 张 / evoKeywordValues 非空 ${evokwv.length} 张`);

console.log('\nkeywordValues 形状样本（前 12 条）：');
for (const c of kwv.slice(0, 12)) console.log(`  ${c.name} (${c.type}) kw=${JSON.stringify(c.keywords)} kws=${JSON.stringify(c.keywordValues)}`);

// keywordValues 里出现的键 → 计数
const bag = new Map();
for (const c of kwv) {
  const v = c.keywordValues;
  const keys = Array.isArray(v) ? v.map((x) => (typeof x === 'object' ? Object.keys(x).join('+') : String(x))) : Object.keys(v);
  for (const k of keys) bag.set(k, (bag.get(k) ?? 0) + 1);
}
console.log('\nkeywordValues 键分布：', [...bag].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}:${n}`).join('  '));

// evoKeywords 直方图
const evoBag = new Map();
for (const c of cards) for (const k of c.evoKeywords ?? []) evoBag.set(k, (evoBag.get(k) ?? 0) + 1);
console.log('\nevoKeywords 直方图：', [...evoBag].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}:${n}`).join('  '));

// keywords 与 evoKeywords 的重叠（「进化时」到底在哪边）
const kwOnly = new Map();
for (const c of cards) for (const k of c.keywords ?? []) kwOnly.set(k, (kwOnly.get(k) ?? 0) + 1);
console.log('\nkeywords 直方图（前 20）：', [...kwOnly].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([k, n]) => `${k}:${n}`).join('  '));

// quest 的 implemented 分布
const qBag = new Map();
let qTotal = 0;
for (const c of cards) {
  for (const q of c.effects?.quest ?? []) {
    qTotal += 1;
    const key = `${q.kind ?? '?'} need=${q.need ?? '-'} impl=${q.implemented}`;
    qBag.set(key, (qBag.get(key) ?? 0) + 1);
  }
}
console.log(`\nquest 条目共 ${qTotal}：`);
for (const [k, n] of [...qBag].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(3)}  ${k}`);

// 土之秘术 / 模式的完整 effects（看它们除了 quest 还带什么）
console.log('\n带 quest 的卡样本（含 text）：');
for (const c of cards.filter((c) => c.effects?.quest).slice(0, 6)) {
  console.log(`  ${c.name} ${JSON.stringify(c.effects)}`);
  console.log(`     ${(c.text ?? '').replace(/\n/g, ' / ').slice(0, 110)}`);
}

// 谢幕曲 / 启动 / 攻击时 的效果载体存在吗
const hasAnyEff = cards.filter((c) => c.effects);
const effShapes = new Map();
for (const c of hasAnyEff) {
  const keys = Object.keys(c.effects);
  for (const k of keys) {
    const sub = c.effects[k];
    const subKeys = sub && typeof sub === 'object' && !Array.isArray(sub) ? Object.keys(sub).join('+') : Array.isArray(sub) ? `[${sub.length}]` : typeof sub;
    const key = `${k}.${subKeys}`;
    effShapes.set(key, (effShapes.get(key) ?? 0) + 1);
  }
}
console.log('\neffects 第二层形状：');
for (const [k, n] of [...effShapes].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(3)}  ${k}`);
