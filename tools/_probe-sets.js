// 探查卡包/环境字段，确定当前「最新 5 个卡包 + 基础卡包」的构成。
import { loadCards } from '../src/knowledge/cards.js';

const lib = loadCards();
const cards = lib.cards;

function tally(keyFn) {
  const m = new Map();
  for (const c of cards) {
    const k = keyFn(c);
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return [...m].sort((a, b) => String(a[0]).localeCompare(String(b[0]), 'en', { numeric: true }));
}

console.log(`卡表合计 ${cards.length} 张\n`);

console.log('=== setId × set 分布 ===');
for (const [k, v] of tally((c) => `${c.setId}|${c.set}`)) {
  console.log(`  setId=${String(k).padEnd(12)} ${String(v).padStart(4)} 张`);
}

console.log('\n=== rotation 字段取值 ===');
for (const [k, v] of tally((c) => `${typeof c.rotation}:${JSON.stringify(c.rotation)}`)) {
  console.log(`  ${k}  →  ${v} 张`);
}

console.log('\n=== starterCard（基础卡包）===');
const starters = cards.filter((c) => c.starterCard);
console.log(`  starterCard=true: ${starters.length} 张`);
console.log(`  starterCard=false: ${cards.length - starters.length} 张`);

console.log('\n=== isToken ===');
console.log(`  isToken=true: ${cards.filter((c) => c.isToken).length} 张（不可构筑）`);

console.log('\n=== 按 setId 排序，看最新卡包 ===');
const bySet = tally((c) => c.setId);
const nums = bySet.map(([k]) => Number(k)).filter((n) => Number.isFinite(n)).sort((a, b) => b - a);
console.log('  最大的 10 个 setId: ' + nums.slice(0, 10).join(', '));

console.log('\n=== 原始字段名（第 1 张卡的 key）===');
console.log('  ' + Object.keys(cards[0]).join(', '));

console.log('\n=== rotation=true（环境内）按卡包分布 ===');
const rot = cards.filter((c) => c.rotation);
console.log(`rotation=true 合计 ${rot.length} 张\n`);
const bySetRot = new Map();
for (const c of rot) bySetRot.set(c.setId, (bySetRot.get(c.setId) ?? 0) + 1);
for (const [k, v] of [...bySetRot].sort((a, b) => a[0] - b[0])) {
  const total = cards.filter((c) => c.setId === k).length;
  const set = cards.find((c) => c.setId === k)?.set ?? '(token)';
  console.log(`  setId=${String(k).padEnd(6)} ${String(v).padStart(4)}/${String(total).padEnd(4)} 张   ${set}`);
}

const outIds = [...new Set(cards.filter((c) => !c.rotation && !c.isToken).map((c) => c.setId))].sort((a, b) => a - b);
console.log('\n=== 已退环境的卡包 ===');
for (const k of outIds) {
  const total = cards.filter((c) => c.setId === k).length;
  const set = cards.find((c) => c.setId === k)?.set ?? '?';
  console.log(`  setId=${String(k).padEnd(6)} ${String(total).padStart(4)} 张   ${set}`);
}

console.log('\n=== 环境内卡池的职业分布 ===');
const byCls = new Map();
for (const c of rot) {
  if (c.isToken) continue;
  byCls.set(c.cls, (byCls.get(c.cls) ?? 0) + 1);
}
for (const [k, v] of [...byCls].sort((a, b) => b[1] - a[1])) console.log(`  ${String(k).padEnd(8)} ${v} 张`);
