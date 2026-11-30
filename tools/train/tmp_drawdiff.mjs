// 一次性诊断：A7 叶值加法层对 drawW / drawLowW 是否敏感。
// 背景：probe 显示 drawW=1/drawLowW=15 与 drawW=20/drawLowW=20 给出**逐位相同**的叶值，
// 怀疑 ③ 过牌项整块没执行（`on` 门控为 false，或 root.hand getter 没刷新）。
// 用法：node tools/train/tmp_drawdiff.mjs
import { makeTeLeaf } from './te-defaults.mjs';

const mkSide = (o) => ({ health: 20, resource: 5, hand: [], board: [], amulets: [], counters: {}, ...o });
const root = { me: mkSide({ hand: [1, 2, 3, 4], deckCount: 30 }), opponent: mkSide({}), turn: 6 };

const cases = [
  { drawW: 1, drawLowW: 1 },
  { drawW: 1, drawLowW: 15 },
  { drawW: 20, drawLowW: 20 },
  { drawW: 0, drawLowW: 0 },
];

// 终局：手牌 3（起点 4）、牌库 29（起点 30）、combo 3 ⇒ 净摸牌 = 3−4+3 = 2（且牌库 −1）
const leaf = { me: mkSide({ hand: [1, 2, 3], deckCount: 29, counters: { combo: 3 } }), opponent: mkSide({}), turn: 6 };

for (const c of cases) {
  const te = makeTeLeaf(() => -10, c);
  te.refresh(root);
  console.log(JSON.stringify(c).padEnd(30), '=>', te.valueFn(leaf));
}
