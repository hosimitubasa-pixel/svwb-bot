// 机制诊断（shaping-6b）：纹章触发次数到底是不是通往胜利的路？
//
// 背景：期数项（expectTrig × deckCount）在 bench 上**显著负向** −3.36pp
// （te025, SE 0.72, t=−4.67, 14/16 降），且加剂量只更差（te1 −4.26）。
// 这不是「剂量不对」的形态（那是零点最优的倒 V），而是**单向悬崖** ⇒
// 要么项的实现带错了符号，要么这个量根本不是胜率的正相关代理。
//
// 本探针回答后者：按「终局纹章触发次数」给对局分组，看胜率怎么走。
// 若「触发 3 次」的胜率并不高于「触发 1 次」，那方向 1 的目标本身就错，
// 不该再去调这个项的系数，而应直接换方向 2（跨回合 rollout）。
//
// 判据：组间胜率差要大于二项 SE（≈ sqrt(p(1-p)/n)）。

import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i < 0 || i + 1 >= process.argv.length ? dflt : process.argv[i + 1];
}
const IDX = Number(arg('--deck-index', 11));
const GAMES = Number(arg('--games', 60));
const MAX_TURNS = Number(arg('--max-turns', 40));
const MAX_STEPS = 500;
const ANA_ID = '10714110';
const MAX_TRIG = 3;

const ruleset = await loadRuleset();
const cards = loadCards();
const deck = loadDecks().decks[IDX];

const heuristicDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

// 一整局内纹章「已激发次数」的轨迹最大值 = 终局兑现的总次数
function trigOf(st) {
  const zone = Array.isArray(st?.me?.emblems) ? st.me.emblems : [];
  let trig = 0;
  for (const e of zone) {
    if (String(e?.grantCardId ?? e?.cardId ?? '') !== ANA_ID) continue;
    const cd = Number(e.countdown);
    if (Number.isFinite(cd)) trig += Math.max(0, MAX_TRIG - cd);
  }
  return trig;
}
function anaPlayedEver(st) {
  const cem = Array.isArray(st?.me?.cemetery?.entries) ? st.me.cemetery.entries : [];
  return cem.some((c) => String(c?.cardId ?? '') === ANA_ID);
}

const rows = [];
for (let gid = 0; gid < GAMES; gid += 1) {
  const ad = createMockAdapter({
    ruleset, cards, decks: [deck, deck],
    seed: 20260201 + gid * 7919,
    gameId: `probe-s6b-${gid}`,
    maxTurns: MAX_TURNS,
    mySeat: gid % 2 === 0 ? 'first' : 'second',
    opponentDecider: heuristicDecider,
  });
  let maxTrig = 0;
  let litEver = false;
  let steps = 0;
  let lastTurn = 0;
  for (let s = 0; s < MAX_STEPS; s += 1) {
    if (ad.isOver()) break;
    const st = await ad.readState();
    const t = trigOf(st);
    if (t >= 0 && Array.isArray(st?.me?.emblems) && st.me.emblems.some((e) => String(e?.grantCardId ?? '') === ANA_ID)) litEver = true;
    if (t > maxTrig) maxTrig = t;
    lastTurn = Number(st?.turn) || lastTurn;
    const chosen = heuristicDecider(st, ruleset);
    const r = await ad.doAction(chosen);
    if (!r.ok) break;
    steps += 1;
  }
  const st = await ad.readState();
  const res = ad.result ? ad.result() : null;
  const w0 = res ? String(res.winner ?? '') : '';
  let finalTrig = trigOf(st);
  if (finalTrig < maxTrig) finalTrig = maxTrig;
  rows.push({
    gid, won: w0 === 'me', drawn: w0 === 'draw', litEver: litEver || anaPlayedEver(st), finalTrig,
    turns: lastTurn, steps,
    oppHp: Number(st?.opponent?.health ?? 0) || 0,
    myHp: Number(st?.me?.health ?? 0) || 0,
  });
}

const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
// 与 bench.mjs 同口径：draw 不计入分母（bench L1278: w / (w + l)）
const wr = (a) => {
  const dec = a.filter((r) => !r.drawn);
  return dec.length ? 100 * dec.filter((r) => r.won).length / dec.length : 0;
};
const seBin = (n, p) => (n > 0 ? Math.sqrt((p / 100) * (1 - p / 100) / n) * 100 : 0);

console.log(`\n=== 局数 ${rows.length} / 总胜率 ${wr(rows).toFixed(2)}% ===`);
console.log(`安娜提玛落地过的对局 ${rows.filter((r) => r.litEver).length}（${(100 * rows.filter((r) => r.litEver).length / rows.length).toFixed(1)}%）`);
console.log(`\n[1] 按「终局纹章已激发次数」分组（判据：组间差 > 二项 SE）`);
for (const k of [0, 1, 2, 3]) {
  const g = rows.filter((r) => (r.litEver ? r.finalTrig : 0) === k);
  if (!g.length) { console.log(`  触发 ${k} 次：n=0`); continue; }
  const p = wr(g);
  console.log(`  触发 ${k} 次：n=${String(g.length).padStart(2)}  胜率 ${p.toFixed(1)}% ± ${seBin(g.length, p).toFixed(1)}  平均回合 ${mean(g.map((r) => r.turns)).toFixed(1)}  平均我方剩余 HP ${mean(g.map((r) => r.myHp)).toFixed(1)}`);
}
console.log(`\n[2] 二分组：「落地且至少触发 1 次」 vs 「未落地」`);
const lit = rows.filter((r) => r.litEver && r.finalTrig >= 1);
const unlit = rows.filter((r) => !r.litEver || r.finalTrig === 0);
console.log(`  触发≥1：n=${lit.length}  胜率 ${wr(lit).toFixed(1)}% ± ${seBin(lit.length, wr(lit)).toFixed(1)}`);
console.log(`  未触发：n=${unlit.length}  胜率 ${wr(unlit).toFixed(1)}% ± ${seBin(unlit.length, wr(unlit)).toFixed(1)}`);
if (lit.length && unlit.length) {
  const d = wr(lit) - wr(unlit);
  const sed = Math.sqrt(seBin(lit.length, wr(lit)) ** 2 + seBin(unlit.length, wr(unlit)) ** 2);
  console.log(`  差 ${d >= 0 ? '+' : ''}${d.toFixed(2)}pp  SE ${sed.toFixed(2)}  t=${(d / Math.max(1e-9, sed)).toFixed(2)}`);
}
console.log('\n  ⇒ 若「触发越多胜率越低」，则方向 1 的目标本身错，应放弃该项、直接做方向 2。');
