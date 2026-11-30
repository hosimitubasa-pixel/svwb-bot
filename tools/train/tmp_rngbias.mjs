// 诊断：换牌（mulligan）为什么会系统性压低开局质量？
//
// 纯洗牌统计，不跑对局。复刻 mock-game.js 的两条随机路径：
//   · 不换牌：牌库 = shuffle(deck, makeRng(seed))，起手 = 前 5 张；
//   · 换牌  ：起手 = 先洗出的前 5 张按 keep() 过滤，剩下的换成牌库第 6..(6+m) 张，
//             再把（剩余牌库 ∪ 弃掉的牌）用 makeRng(seed ^ 0x9e3779b9) 重洗。
// 关心的是**起手 5 张的 1 费张数与平均费用**——若两组分布一致，说明洗牌无偏，
// 换牌掉分只能来自策略层（keep 名单选错牌）；若不一致，说明 LCG/派生种子有偏。
//
// 用法：node tools/train/tmp_rngbias.mjs [--seeds 20260201,...] [--games 60]
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { makeMulligan } from '../../src/decide/mulligan.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const DECK_INDEX = Number(arg('deck-index', 142));
const GAMES = Number(arg('games', 60));
const SEEDS = String(arg('seeds', '20260201,20260202,20260203,20260204,20260205,20260206,20260207,20260208'))
  .split(',').map(Number).filter(Number.isFinite);
const PRESET = String(arg('mulligan-preset', 'user')).trim();

// —— 与 mock-game.js L69-79 逐位相同 ——
function makeRng(seed = 1) {
  let s = (seed >>> 0) || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}
function shuffle(arr, rng) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const { cards } = await loadCards();
const cardById = new Map();
for (const c of cards) cardById.set(Number(c.cardId ?? c.id), c);
const { decks } = await loadDecks();
const deck = decks[DECK_INDEX];
if (!deck) throw new Error(`没有第 ${DECK_INDEX} 个卡组`);
// 卡组文件只有卡名 + count，要展开成 40 张实体（顺序取卡组文件顺序，与引擎一致）。
const pile = [];
for (const e of deck.cards) {
  const c = cards.find((x) => x.name === e.name);
  if (!c) throw new Error(`卡库里找不到 ${e.name}`);
  for (let i = 0; i < (e.count ?? 1); i += 1) pile.push(c);
}
console.log(`卡组 ${DECK_INDEX} ${deck.name}：${pile.length} 张`);

const spec = PRESET ? makeMulligan(PRESET) : null;
const HAND = 5; // ruleset 起手张数（先手 4 张 + 首抽；这里只统计「开局手牌」量级）

function costOf(c) {
  return Number(c?.cost ?? 0) || 0;
}

const rows = [];
for (const S of SEEDS) {
  for (let k = 0; k < GAMES; k += 1) {
    // vec_env.js L131-133 的派生 seed（单 env、ep = k）
    const seed = ((S * 100003 + 0 * 7919 + k * 104729) >>> 0) >>> 0;
    // ① 不换牌
    const noMull = shuffle(pile, makeRng(seed));
    const handNo = noMull.slice(0, HAND);
    // ② 换牌（与 mock-game.js L3573-3589 逐位同构）
    const libA = shuffle(pile, makeRng(seed));
    const handA = libA.slice(0, HAND);
    const pileRest = libA.slice(HAND);
    const keep = [];
    const toss = [];
    for (const c of handA) { if (spec && spec.keep(c)) keep.push(c); else toss.push(c); }
    const need = HAND - keep.length;
    for (const c of pileRest.slice(0, need)) keep.push(c);
    const libAfter = shuffle([...pileRest.slice(need), ...toss], makeRng((seed ^ 0x9e3779b9) >>> 0));
    rows.push({
      seed, k,
      c1No: handNo.filter((c) => costOf(c) <= 1).length,
      avgNo: handNo.reduce((s, c) => s + costOf(c), 0) / handNo.length,
      // 前 10 张（初手 5 + 随后 5）里的 1 费张数：这才是「T1-T4 连击垫子」的真实供给。
      t10No: noMull.slice(0, 10).filter((c) => costOf(c) <= 1).length,
      t10M: [...keep, ...libAfter.slice(0, 5)].filter((c) => costOf(c) <= 1).length,
      c1M: keep.filter((c) => costOf(c) <= 1).length,
      avgM: keep.reduce((s, c) => s + costOf(c), 0) / keep.length,
      kept: keep.length,
    });
  }
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sd = (xs) => {
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
};
const c1No = rows.map((r) => r.c1No);
const c1M = rows.map((r) => r.c1M);
const avgNo = rows.map((r) => r.avgNo);
const avgM = rows.map((r) => r.avgM);
const t10No = rows.map((r) => r.t10No);
const t10M = rows.map((r) => r.t10M);
const pad = (s, n) => String(s).padEnd(n);
console.log(`\n=== ${rows.length} 组开局（${SEEDS.length} seed × ${GAMES} 局）· 预设 ${PRESET || '(无)'} ===`);
console.log(`${pad('口径', 10)}${pad('初手1费', 12)}${pad('初手均费', 12)}${pad('前10张1费', 12)}SD`);
for (const [name, a, b, t] of [['不换牌', c1No, avgNo, t10No], ['换牌', c1M, avgM, t10M]]) {
  console.log(`${pad(name, 10)}${pad(mean(a).toFixed(3), 12)}${pad(mean(b).toFixed(3), 12)}${pad(mean(t).toFixed(3), 12)}${sd(t).toFixed(3)}`);
}
// 逐局配对差
const d1 = rows.map((r) => r.c1M - r.c1No);
const dAvg = rows.map((r) => r.avgM - r.avgNo);
const dT10 = rows.map((r) => r.t10M - r.t10No);
const se = (xs) => sd(xs) / Math.sqrt(xs.length);
console.log(`\n配对差（换牌 − 不换牌）：初手1费 ${mean(d1).toFixed(3)} ± ${se(d1).toFixed(3)}；初手均费 ${mean(dAvg).toFixed(3)} ± ${se(dAvg).toFixed(3)}；前10张1费 ${mean(dT10).toFixed(3)} ± ${se(dT10).toFixed(3)}`);
console.log(`初手 1 费张数分布：不换牌 ${store(c1No)}｜换牌 ${store(c1M)}`);
console.log(`前 10 张 1 费张数分布：不换牌 ${store(t10No)}｜换牌 ${store(t10M)}`);

function store(xs) {
  const hist = new Map();
  for (const x of xs) hist.set(x, (hist.get(x) ?? 0) + 1);
  return [...hist.entries()].sort((a, b) => a[0] - b[0]).map(([v, n]) => `${v}:${n}`).join(' ');
}
