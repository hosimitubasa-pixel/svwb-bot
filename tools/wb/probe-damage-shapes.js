// 「造成伤害」句式的形态普查：把每句里的数字/数量抽象成占位符后归类，
// 看形态有多集中。形态集中才能用有限规则覆盖，否则只能上 LLM 标注。
import { loadCards } from '../../src/knowledge/cards.js';

const lib = loadCards();
const SCOPE = new Set([10000, 10004, 10005, 10006, 10007, 10008, 10009]);
const setOf = (c) => c.setId ?? c.set?.id ?? c.set;
const pool = lib.cards.filter((c) => SCOPE.has(setOf(c)));

const shapes = new Map();
const sampleOf = new Map();
let total = 0;

for (const c of pool) {
  for (const raw of (c.text ?? '').split(/[。\n]/)) {
    const sent = raw.trim();
    if (!/造成[\dX]+点伤害/.test(sent)) continue;
    total += 1;
    const shape = sent
      .replace(/<[^>]+>/g, '')
      .replace(/[\dX]+点伤害/g, '{D}点伤害')
      .replace(/随机\d+个/g, '随机{N}个')
      .replace(/\d+个/g, '{N}个')
      .replace(/\d+次/g, '{N}次')
      .replace(/『[^』]+』/g, '『卡名』')
      .replace(/「[^」]+」/g, '「效果」')
      .replace(/^\s+/, '');
    shapes.set(shape, (shapes.get(shape) ?? 0) + 1);
    if (!sampleOf.has(shape)) sampleOf.set(shape, c.name);
  }
}

console.log(`「造成伤害」共 ${total} 处，${shapes.size} 种形态：\n`);
for (const [shape, n] of [...shapes].sort((a, b) => b[1] - a[1])) {
  console.log(`${String(n).padStart(3)}  ${shape}   ←${sampleOf.get(shape)}`);
}

// 带 X 的（数值由其它因素决定）单列出来：这类不能当定值处理
const withX = [...shapes].filter(([s]) => /\{D\}点伤害/.test(s) && /X/.test(s));
console.log(`\n其中含 X 变量的形态：${withX.length} 种`);
