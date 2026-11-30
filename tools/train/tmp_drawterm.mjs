// draw-term caliber check: 两个叶子除「牌库 25 vs 24」外完全相同，差值必须正好 = +drawLowW
// （摸牌是奖励 ⇒ 叶值更高，符号为 +）。修复前这个差值与 drawLowW 无关、恒为 0。
import { makeTeLeaf } from './te-defaults.mjs';

let deck = 25;
const root = { bigCount: () => 0, hand: () => 1, foeHp: () => 13, me: { deckCount: () => deck } };
const mk = (hand, dk) => ({
  me: { hand: new Array(hand).fill({}), deckCount: dk, board: [], counters: { combo: 3 } },
  opponent: { board: [], health: 13 },
});
const st = mk(1, 25);
const leafSame = mk(0, 25);
const leafDraw = mk(0, 24);

for (const w of [0, 4, 10, 15, 20, 35]) {
  const te = makeTeLeaf(() => -40, { drawW: 1, drawLowW: w, lowHand: 5, lethal: 1000, root });
  te.refresh(st);
  deck = 25;
  const a = te.valueFn(leafSame);
  deck = 25;
  const b = te.valueFn(leafDraw);
  console.log(`drawLowW=${String(w).padStart(2)}  same=${a.toFixed(3)}  draw=${b.toFixed(3)}  diff=${(b - a).toFixed(3)}  want ${w}`);
}
