// 普查：环境内卡牌效果文本里到底有哪些「动作」？
// 目的：给效果结算器的 DSL 定范围——按出现频次决定先实现什么，而不是凭感觉列清单。
import { loadCards } from '../../src/knowledge/cards.js';

const lib = loadCards();
const SCOPE = new Set([10000, 10004, 10005, 10006, 10007, 10008, 10009]);
const setOf = (c) => c.setId ?? c.set?.id ?? c.set;
const pool = lib.cards.filter((c) => SCOPE.has(setOf(c)));

// 一个句子可命中多类，各自独立计数。正则只做「这句话是不是在干这件事」的粗筛，
// 不是提取规则——精确解析在后续 DSL 里做。
const VERBS = [
  ['造成伤害', /造成[\dX]+点伤害/],
  ['给予伤害', /给予.{0,6}?[\dX]+点伤害/],
  ['召唤', /召唤\d*个/],
  ['抽卡', /抽取?\d+张/],
  ['获得关键词', /获得【[^】]+】/],
  ['属性增减', /[+\-]\d+\/[+\-]\d+/],
  ['破坏', /破坏/],
  ['回复', /回复\d+点/],
  ['进化', /进化/],
  ['返回手牌', /返回手牌/],
  ['亡者召还', /亡者召还/],
  ['变身', /变身为|转变为/],
  ['费用变化', /费用(减少|增加)/],
  ['置入战场', /置入战场|置于战场/],
  ['消灭', /消灭/],
  ['返回牌组', /返回牌组/],
  ['洗牌', /洗牌|重新排列/],
  ['消失', /消失/],
  ['咏唱', /咏唱/],
];

const tally = new Map();
const examples = new Map();
for (const c of pool) {
  const text = c.text ?? '';
  for (const [name, re] of VERBS) {
    if (!re.test(text)) continue;
    tally.set(name, (tally.get(name) ?? 0) + 1);
    if (!examples.has(name)) examples.set(name, c);
  }
}

console.log(`环境内 ${pool.length} 张卡的效果动作分布（一卡可命中多类）：\n`);
for (const [name, n] of [...tally].sort((a, b) => b[1] - a[1])) {
  const pct = ((n / pool.length) * 100).toFixed(1);
  console.log(`${String(n).padStart(4)} (${pct.padStart(5)}%)  ${name.padEnd(10)} 例：${examples.get(name).name}`);
}

// 完全不包含上述任何动作的卡：这些是纯白板（只有关键词）
const pure = pool.filter((c) => !VERBS.some(([, re]) => re.test(c.text ?? '')));
console.log(`\n纯白板（无任何效果动作）：${pure.length} 张（${((pure.length / pool.length) * 100).toFixed(1)}%）`);
