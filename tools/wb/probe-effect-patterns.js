// 统计环境卡池里卡牌文本的效果句式分布，给 extract-effects 的扩展找依据。
// 目的：不靠猜正则，先看清官方文案到底怎么写 buff / 计数 / 条件效果。
import { loadCards } from '../../src/knowledge/cards.js';

const lib = loadCards();
// 环境范围 = 基础卡牌 + 6 个新卡包（见 docs/architecture.md 的范围约定）
const SCOPE = new Set([10000, 10004, 10005, 10006, 10007, 10008, 10009]);
const setOf = (c) => c.setId ?? c.set?.id ?? c.set;
const pool = lib.cards.filter((c) => SCOPE.has(setOf(c)));

console.log(`卡库总数 ${lib.cards.length}，环境内 ${pool.length}\n`);

const PATTERNS = [
  ['任务 / 目标任务', /任务/],
  ['对局级计数（这场对局/本局）', /这场对局|本场对局|本局/],
  ['本回合计数（连击语义）', /本回合/],
  ['手牌相关', /手牌/],
  ['场面全体（自己场上的）', /自己场上|自己的其他随从|自己的全体/],
  ['数值 buff 写法 +X/+X', /\+\d+\/\+\d+/],
  ['攻击力/生命值 上升', /攻击力|生命值/],
  ['获得关键词', /获得【/],
  ['入场曲', /【入场曲】/],
  ['谢幕曲', /【谢幕曲】/],
  ['攻击时', /【攻击时】/],
  ['回合结束时', /【回合结束时】/],
  ['条件句（如果/若/当）', /如果|若|当.*时/],
  ['费用减少', /费用-\d|费用 -\d/],
  ['费用增加', /费用\+\d|费用 \+\d/],
  ['+X（连击等变量）', /X为|X 为/],
];

console.log('=== 句式命中数（环境内） ===');
for (const [label, re] of PATTERNS) {
  const hit = pool.filter((c) => re.test(c.text ?? ''));
  console.log(`${String(hit.length).padStart(4)}  ${label}`);
  for (const c of hit.slice(0, 2)) {
    console.log(`        · ${c.name}｜${(c.text ?? '').replace(/\n/g, ' ').slice(0, 78)}`);
  }
}

// 关键词频次：哪些关键词根本没被规则集实现，一眼看出
const kw = new Map();
for (const c of pool) for (const k of c.keywords ?? []) kw.set(k, (kw.get(k) ?? 0) + 1);
console.log(`\n=== 环境内关键词出现次数（共 ${kw.size} 种）===`);
console.log(
  [...kw.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k}×${n}`)
    .join('  '),
);
