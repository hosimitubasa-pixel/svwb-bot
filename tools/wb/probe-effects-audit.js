// 审计两件事：
//   ① 含「本随从+N/+N」的卡都挂在什么触发条件前缀下——决定自涨身材能不能安全提取；
//   ② 任务门槛（协作/唤灵/奥义/解放奥义/土之秘术）卡的完整文案——决定额外效果是否可解析。
import { loadCards } from '../../src/knowledge/cards.js';

const lib = loadCards();
const SCOPE = new Set([10000, 10004, 10005, 10006, 10007, 10008, 10009]);
const setOf = (c) => c.setId ?? c.set?.id ?? c.set;
const pool = lib.cards.filter((c) => SCOPE.has(setOf(c)));

// ---- ① 自身涨身材的触发条件分布 ----
const selfBuff = /本随从\+\d+\/\+\d+/;
const tally = new Map();
const sample = new Map();
for (const c of pool) {
  const text = c.text ?? '';
  const hit = selfBuff.exec(text);
  if (!hit) continue;
  // 取命中片段之前最近的一个【...】标记，作为触发条件
  const marks = [...text.slice(0, hit.index).matchAll(/【[^】]+】/g)];
  const cond = marks.length ? marks[marks.length - 1][0] : '(无前缀)';
  tally.set(cond, (tally.get(cond) ?? 0) + 1);
  if (!sample.has(cond)) sample.set(cond, c);
}

console.log('=== ① 「本随从+N/+N」按触发条件归类 ===');
for (const [cond, n] of [...tally].sort((a, b) => b[1] - a[1])) {
  console.log(`${String(n).padStart(3)}  ${cond}   例：${sample.get(cond).name}｜${(sample.get(cond).text ?? '').replace(/\n/g, ' ⏎ ').slice(0, 70)}`);
}

// ---- ② 任务门槛卡 ----
const QUEST = /【(协作|唤灵|奥义|解放奥义|土之秘术)_?(\d*)】/g;
const quests = pool.filter((c) => [...(c.text ?? '').matchAll(QUEST)].length > 0);
console.log(`\n=== ② 任务门槛卡 ${quests.length} 张的完整文案 ===`);
for (const c of quests) {
  console.log(`\n· ${c.name}（${c.cls} ${c.cost}费 ${c.atk ?? '-'}/${c.life ?? '-'}）`);
  console.log(`  ${(c.text ?? '').replace(/\n/g, ' ⏎ ')}`);
}
