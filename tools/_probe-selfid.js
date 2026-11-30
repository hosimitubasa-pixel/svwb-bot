// 自识别测试：把原型代表卡表当成"对手已打出的牌"，看推断能否认回自己。
//
// 运行: node tools/_probe-selfid.js
//
// 三种观测强度，越往下越接近真实对局：
//   全部   : 所有不同卡名都打出来（理论上限，必然接近满分，只用来做基线）
//   费用≤3 : 只打出低费卡（前期对局）
//   随机k  : 只打出 k 张（k=3/5/8），固定种子重复取平均 —— 这是最能暴露问题的场景

import { loadCards } from '../src/knowledge/cards.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { inferDecks } from '../src/knowledge/infer.js';

const cardLib = loadCards();
const lib = loadDecks();

// 固定种子伪随机，保证结果可复现
function makeRng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

function namesOf(deck, filter = null) {
  const out = [];
  const seen = new Set();
  for (const c of deck.decklist ?? []) {
    if (filter && !filter(c)) continue;
    if (seen.has(c.name)) continue;
    seen.add(c.name);
    out.push(c.name);
  }
  return out;
}

function evaluate(playedFor, label) {
  let top1 = 0;
  let top3 = 0;
  let unknown = 0;
  let n = 0;
  const misses = [];

  for (const d of lib.decks) {
    const played = playedFor(d);
    if (!played || played.length === 0) continue;
    n++;
    const state = { opponent: { heroClass: d.class }, playedByOpponent: played, events: [] };
    const r = inferDecks(state, lib);
    const ids = r.candidates.slice(0, 3).map((c) => c.deckId);
    if (r.unknown) unknown++;
    if (r.top?.deckId === d.id) top1++;
    else {
      const got = lib.decks.find((x) => x.id === r.top?.deckId);
      misses.push({
        want: d.id, got: r.top?.deckId ?? '(无)',
        conf: r.top?.confidence ?? 0,
        inTop3: ids.includes(d.id),
        samples: d.source?.sampleDecks ?? -1,
        gotSamples: got?.source?.sampleDecks ?? -1,
        played,
      });
    }
    if (ids.includes(d.id)) top3++;
  }

  const pct = (x) => ((x / n) * 100).toFixed(1).padStart(5);
  console.log(`${label.padEnd(22)} top1 ${pct(top1)}%   top3 ${pct(top3)}%   未识别 ${unknown}`);
  return { misses, n, top1, top3 };
}

console.log('=== 自识别（数字越高越好）===');
evaluate((d) => namesOf(d), '全部卡名(基线)');
evaluate((d) => namesOf(d, (c) => (cardLib.byId(c.id)?.cost ?? 99) <= 3), '费用≤3');

let worst = null;
for (const k of [3, 5, 8]) {
  // 每个 k 跑 15 轮不同种子，各原型取平均
  const acc = new Map();
  let totalTop1 = 0;
  let totalN = 0;
  let allMisses = [];
  for (let round = 0; round < 15; round++) {
    const rng = makeRng(1000 + round * 7919);
    const r = evaluateInner((d) => {
      const all = namesOf(d);
      if (all.length <= k) return all;
      // 洗牌取前 k
      const copy = [...all];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy.slice(0, k);
    });
    totalTop1 += r.top1;
    totalN += r.n;
    allMisses = allMisses.concat(r.misses);
    for (const [id, hit] of r.perDeck) acc.set(id, (acc.get(id) ?? 0) + (hit ? 1 : 0));
  }
  const rate = ((totalTop1 / totalN) * 100).toFixed(1).padStart(5);
  console.log(`随机 ${k} 张 (15轮均值)    top1 ${rate}%`);
  const persistent = [...acc].filter(([, v]) => v === 0);
  console.log(`     15 轮里一次都没认对的: ${persistent.length} 个 → ${persistent.map(([id]) => id).join(' ')}`);
  if (k === 3) worst = allMisses;
}

function evaluateInner(playedFor) {
  let top1 = 0;
  let n = 0;
  const misses = [];
  const perDeck = new Map();
  for (const d of lib.decks) {
    const played = playedFor(d);
    if (!played || played.length === 0) continue;
    n++;
    const state = { opponent: { heroClass: d.class }, playedByOpponent: played, events: [] };
    const r = inferDecks(state, lib);
    const hit = r.top?.deckId === d.id;
    perDeck.set(d.id, hit);
    if (hit) top1++;
    else {
      const got = lib.decks.find((x) => x.id === r.top?.deckId);
      misses.push({
        want: d.id, got: r.top?.deckId ?? '(无)',
        conf: r.top?.confidence ?? 0,
        samples: d.source?.sampleDecks ?? -1,
        gotSamples: got?.source?.sampleDecks ?? -1,
        played,
      });
    }
  }
  return { top1, n, misses, perDeck };
}

// 稀疏观测下，错认是否偏向单样本原型
if (worst?.length) {
  const wAvg = worst.reduce((s, m) => s + m.samples, 0) / worst.length;
  const gAvg = worst.reduce((s, m) => s + m.gotSamples, 0) / worst.length;
  console.log(`\n=== 随机3张时 ${worst.length} 个错认案例 ===`);
  console.log(`被错认原型平均样本 ${wAvg.toFixed(1)} → 错认成平均样本 ${gAvg.toFixed(1)}`);
  console.log(gAvg < wAvg * 0.7 ? '⚠ 明显偏向样本更少的原型（单样本原型占优）' : '未明显偏向少样本原型');
  console.log('\n前 10 例（含实际观测到的卡）:');
  for (const m of worst.slice(0, 10)) {
    console.log(`  ${m.want}(样本${m.samples}) → ${m.got}(样本${m.gotSamples}) ${(m.conf * 100).toFixed(0)}%`);
    console.log(`      观测: ${m.played.join('、')}`);
  }
}
