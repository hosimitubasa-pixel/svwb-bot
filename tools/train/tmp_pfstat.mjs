// perFirstCap（首步保底预算）对照统计。
//
// 口径：**推进沿用旧行为**（perFirstCap=0），于是在与 tmp_capstat 完全相同的 371 个
// 决策点上逐点比较「开 perFirstCap 会怎么选」，直接回答「这次修复到底改了多少决策」。
//
// 用法：node tools/train/tmp_pfstat.mjs [seed] [games] [nodeCap] [perFirstCap]
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { buildDeployOpts, pickDeployAction, loadDeployModel } from '../../src/decide/deploy.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { enumerateActions } from '../../src/core/legality.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';
import { makeTeLeaf } from './te-defaults.mjs';
import { makeComboNeedOf } from '../../src/decide/combo-gate.js';

const SEED = Number(process.argv[2] ?? 20260201);
const GAMES = Number(process.argv[3] ?? 8);
const CAP = Number(process.argv[4] ?? 20000);
const PF = Number(process.argv[5] ?? 600);

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[142];
const oppDeck = lib.decks[39];
const needOf = makeComboNeedOf(cards);
const nmOf = (id) => cards.cards.find((c) => String(c.id) === String(id))?.name ?? `#${id}`;
const model = (() => { try { return loadDeployModel(142).model; } catch { return null; } })();
const opts = buildDeployOpts(deck, model);
const oppOpts = { weights: resolvePhi(oppDeck), phi: resolvePhi(oppDeck) };
const oppDecide = (st) => { const r = pickDeployAction(st, ruleset, oppOpts); return r?.action ?? r; };

const te = makeTeLeaf(opts.valueFn, { comboGateW: 0, comboNeedOf: needOf });
const mk = (pf) => ({ nodeCap: CAP, drawCap: 2, oppBoardAtkPenalty: 0, perFirstCap: pf });

const env = new VectorEnv({
  ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed: SEED,
  maxTurns: 40, deckMode: 'vsPool', seatMode: 'alternate', opponentDecider: oppDecide,
});
await env.observe();

const stat = {
  dec: 0, diff: 0, up: 0, down: 0, deltaSum: 0, deltaMax: 0, deltaMin: 0,
  pfTrunc: 0, oldTrunc: 0, nodeSumOld: 0, nodeSumPf: 0,
};
const diffs = [];
const turnDist = new Map();
const nodeHist = [];

const desc = (a) => {
  if (!a) return '(无)';
  if (a.type === 'PLAY_CARD') return nmOf(a.cardId);
  return a.type;
};

let curTurn = null;
let out = 0;
let gameIdx = 0;

for (let step = 0; out < GAMES; step += 1) {
  if (step > 400000) break;
  const st = env.stateAt[0];
  const acts = env.actions[0];
  if (!st || !Array.isArray(acts) || acts.length === 0) { await env.observe(); continue; }
  if (curTurn !== st.turn) { curTurn = st.turn; gameIdx = out; }

  const all = enumerateActions(st, ruleset);

  // 旧行为（推进用这个，保证与 tmp_capstat 同一条轨迹）
  te.refresh(st);
  const r0 = enumerateTurnEnds(st, ruleset, { ...mk(0), valueFn: te.valueFn });
  // 新行为
  te.refresh(st);
  const r1 = enumerateTurnEnds(st, ruleset, { ...mk(PF), valueFn: te.valueFn });

  stat.dec += 1;
  stat.nodeSumOld += r0.nodes;
  stat.nodeSumPf += r1.nodes;
  nodeHist.push(r1.nodes);
  if (r0.exact === false) stat.oldTrunc += 1;
  if (r1.exact === false) stat.pfTrunc += 1;

  if (r0.index !== r1.index) {
    stat.diff += 1;
    const d = r1.value - r0.value;
    stat.deltaSum += d;
    if (d > 0) stat.up += 1; else if (d < 0) stat.down += 1;
    stat.deltaMax = Math.max(stat.deltaMax, d);
    stat.deltaMin = Math.min(stat.deltaMin, d);
    const key = `T${st.turn}`;
    turnDist.set(key, (turnDist.get(key) ?? 0) + 1);
    diffs.push({
      game: gameIdx, turn: st.turn, pp: st.me.resource, hand: (st.me.hand ?? []).length,
      from: desc(all[r0.index]), to: desc(all[r1.index]),
      v0: r0.value, v1: r1.value, d,
    });
  }

  // 推进：旧行为
  const picked = all[r0.index] ?? { type: 'END_TURN' };
  let ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
  if (ai < 0) { const e = acts.findIndex((x) => x?.type === 'END_TURN'); ai = e >= 0 ? e : acts.length - 1; }
  const res = await env.step([ai]);
  await env.observe();
  if (res.termReason[0] !== null) { out += 1; curTurn = null; }
}

nodeHist.sort((a, b) => a - b);
const q = (p) => nodeHist[Math.min(nodeHist.length - 1, Math.floor(nodeHist.length * p))] ?? 0;
console.log(`=== seed ${SEED} games=${GAMES} nodeCap=${CAP} perFirstCap=${PF} ===`);
console.log(`A7 决策 ${stat.dec} 次｜首步与旧行为不同 ${stat.diff} 次 = ${(stat.diff / Math.max(1, stat.dec) * 100).toFixed(1)}%`);
console.log(`  其中变好 ${stat.up} 次、变差 ${stat.down} 次｜Δ 合计 ${stat.deltaSum.toFixed(2)}｜均值 ${(stat.deltaSum / Math.max(1, stat.diff)).toFixed(2)}｜最大 ${stat.deltaMax.toFixed(2)}｜最小 ${stat.deltaMin.toFixed(2)}`);
console.log(`截断率：旧 ${(stat.oldTrunc / Math.max(1, stat.dec) * 100).toFixed(1)}% → 新 ${(stat.pfTrunc / Math.max(1, stat.dec) * 100).toFixed(1)}%`);
console.log(`平均节点：旧 ${(stat.nodeSumOld / Math.max(1, stat.dec)).toFixed(0)} → 新 ${(stat.nodeSumPf / Math.max(1, stat.dec)).toFixed(0)}（+${((stat.nodeSumPf / Math.max(1, stat.nodeSumOld) - 1) * 100).toFixed(0)}%）`);
console.log(`新行为节点分位 p50=${q(0.5)} p90=${q(0.9)} p99=${q(0.99)} max=${nodeHist[nodeHist.length - 1] ?? 0}`);
if (turnDist.size) console.log(`首步改变回合分布: ${[...turnDist].map(([k, v]) => `${k}×${v}`).join(' ')}`);
if (diffs.length) {
  console.log('\n--- 首步改变明细（按 Δ 降序）---');
  diffs.sort((a, b) => b.d - a.d);
  for (const f of diffs) {
    console.log(`g${f.game} T${f.turn} PP${f.pp} 手${f.hand}: ${f.from} (${f.v0.toFixed(2)}) → ${f.to} (${f.v1.toFixed(2)})  Δ${f.d.toFixed(2)}`);
  }
}
