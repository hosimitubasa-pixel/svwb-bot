// 纯概率：40 张牌库找 3 张安娜提玛，进化回合上手率。
//
//   node tools/train/tmp_calc_ana_prob.mjs
const C = (n, k) => {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 0; i < k; i += 1) r = (r * (n - i)) / (i + 1);
  return r;
};
// 40 张库、3 张目标、看过 n 张，至少 1 张目标的概率
const pSee = (n, deck = 40, hits = 3) => 1 - C(deck - hits, n) / C(deck, n);
const pct = (x) => `${(x * 100).toFixed(2)}%`;

const DECK = 40;
const HITS = 3;

console.log('');
console.log('════════════════════════════════════════════════════════════════');
console.log(`40 张牌库 / ${HITS} 张安娜提玛 · 进化回合上手率（≥1 张在手）`);
console.log('════════════════════════════════════════════════════════════════');

console.log('');
console.log('【口径 A：不换牌】起手 k 张 + 抽 n 张 = 看过 k+n 张');
console.log('');
console.log('  先手（起手 4，T5 进化，T1-T5 抽 5 张 = 9 张）');
console.log('  后手（起手 5，T4 进化，T1-T4 抽 4 张 = 9 张）');
console.log('');
console.log('  看过张数   先手4+抽N   后手5+抽N   额外过牌 D');
for (let N = 4; N <= 16; N += 1) {
  const a = pSee(N); // 先手：起手4 + (N-4) 抽
  const b = pSee(N); // 后手：起手5 + (N-5) 抽 ；总看过张数相同 ⇒ 概率相同
  const extra = N - 9;
  const mark = a >= 0.6 ? '  ← ≥60%' : '';
  console.log(`  ${String(N).padStart(6)}     ${pct(a).padStart(9)}   ${pct(b).padStart(9)}   ${String(extra).padStart(6)}${mark}`);
}

console.log('');
console.log('【口径 B：换牌（最优：起手有安娜就留，没有则全换 k 张）】');
console.log('');
const pm = (k) => 1 - C(DECK - HITS, k) / C(DECK, k); // 一手 k 张含安娜的概率
for (const [seat, k, n] of [['先手', 4, 5], ['后手', 5, 4]]) {
  const p1 = pm(k);
  const pBoth = p1 + (1 - p1) * p1; // 首抽或重抽命中
  const left = DECK - k;            // 两次都没中 ⇒ 牌库剩 40-k 张，仍含 3 张安娜
  const pMiss = (1 - p1) * (1 - p1);
  console.log(`  ${seat}：起手 ${k} 张，T${seat === '先手' ? 5 : 4} 进化，自然抽 ${n} 张`);
  console.log(`    起手直接命中            : ${pct(p1)}`);
  console.log(`    换牌重抽再命中（累计）  : ${pct(pBoth)}   （换牌净增益 +${((pBoth - p1) * 100).toFixed(2)}pp）`);
  console.log(`    两次都没中              : ${pct(pMiss)}  ⇒ 牌库 ${left} 张含 3 张安娜`);
  console.log(`    ⇒ 不加额外过牌，进化回合在手率 = ${pct(pBoth + pMiss * pSee(n, left, HITS))}`);
  console.log('    额外过牌 D 后的在手率：');
  for (let D = 0; D <= 8; D += 1) {
    const v = pBoth + pMiss * pSee(n + D, left, HITS);
    console.log(`      D=${D}（自然抽 ${n} + 额外 ${D} = ${n + D} 张）  ${pct(v)}${v >= 0.6 ? '  ← ≥60%' : ''}`);
  }
  console.log('');
}

console.log('════════════════════════════════════════════════════════════════');
console.log('【要找的交点】');
console.log('');
let foundA = null;
for (let N = 4; N <= 20; N += 1) { if (pSee(N) >= 0.6) { foundA = N; break; } }
console.log(`  不换牌：需看过 ${foundA} 张 ⇒ 额外过牌 ${foundA - 9} 张，上手率 ${pct(pSee(foundA))}`);
console.log(`          现状（9 张）只有 ${pct(pSee(9))}`);
console.log('');
// 换牌口径（先手）交点
{
  const k = 4; const n = 5;
  const p1 = pm(k); const pBoth = p1 + (1 - p1) * p1; const pMiss = (1 - p1) * (1 - p1);
  const left = DECK - k;
  if (pBoth + pMiss * pSee(n, left, HITS) >= 0.6) {
    console.log(`  换牌 4 张（先手）：额外过牌 0 张时 ${pct(pBoth + pMiss * pSee(n, left, HITS))} ⇒ 已经 ≥60%，不需要额外过牌`);
  } else {
    for (let D = 0; D <= 12; D += 1) {
      const v = pBoth + pMiss * pSee(n + D, left, HITS);
      if (v >= 0.6) { console.log(`  换牌 4 张（先手）：需额外过牌 ${D} 张 ⇒ ${pct(v)}`); break; }
    }
  }
}
console.log('');
console.log('【参考：给"过 2 张"换个算法 —— 每次过牌本身也要花掉一张手牌/费用】');
console.log('');
console.log('  看过张数   P(进化回合有安娜)   比 9 张多');
for (const N of [9, 10, 11, 12, 13, 14, 15]) {
  console.log(`  ${String(N).padStart(6)}     ${pct(pSee(N)).padStart(9)}        +${((pSee(N) - pSee(9)) * 100).toFixed(2)}pp`);
}
console.log('');
