// nodeCap 截断影响面统计：A7 每次决策记录 exact/nodes；对撞顶的决策点用 10× cap 重解，
// 看首步会不会变（即「枚举顺序吃光预算」是否真的改变了出牌）。
// 用法：node tools/train/tmp_capstat.mjs [seed] [games] [nodeCap]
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
const mk = (cap) => ({ nodeCap: cap, drawCap: 2, oppBoardAtkPenalty: 0 });

const env = new VectorEnv({
  ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed: SEED,
  maxTurns: 40, deckMode: 'vsPool', seatMode: 'alternate', opponentDecider: oppDecide,
});
await env.observe();

const stat = { dec: 0, trunc: 0, changed: 0, deltaSum: 0, deltaMax: 0, flipTurnDist: new Map() };
const flips = [];
const nodeHist = [];

let curTurn = null;
let out = 0;
let gameIdx = 0;

for (let step = 0; out < GAMES; step += 1) {
  if (step > 400000) break;
  const st = env.stateAt[0];
  const acts = env.actions[0];
  if (!st || !Array.isArray(acts) || acts.length === 0) { await env.observe(); continue; }
  if (curTurn !== st.turn) { curTurn = st.turn; gameIdx = out; }

  te.refresh(st);
  const r = enumerateTurnEnds(st, ruleset, { ...mk(CAP), valueFn: te.valueFn });
  const all = enumerateActions(st, ruleset);
  stat.dec += 1;
  nodeHist.push(r.nodes);
  let useIdx = r.index;

  if (r.exact === false) {
    stat.trunc += 1;
    // 10× 重解，看首步是否改变
    te.refresh(st);
    const r2 = enumerateTurnEnds(st, ruleset, { ...mk(CAP * 10), valueFn: te.valueFn });
    if (r2.index !== r.index) {
      stat.changed += 1;
      stat.deltaSum += (r2.value - r.value);
      stat.deltaMax = Math.max(stat.deltaMax, r2.value - r.value);
      const key = `T${st.turn}`;
      stat.flipTurnDist.set(key, (stat.flipTurnDist.get(key) ?? 0) + 1);
      flips.push({
        game: gameIdx, turn: st.turn, pp: st.me.resource, hand: (st.me.hand ?? []).length,
        from: nmOf(all[r.index]?.cardId) + (all[r.index]?.type === 'PLAY_CARD' ? '' : `(${all[r.index]?.type})`),
        to: nmOf(all[r2.index]?.cardId) + (all[r2.index]?.type === 'PLAY_CARD' ? '' : `(${all[r2.index]?.type})`),
        d: r2.value - r.value, v0: r.value, v1: r2.value,
      });
    }
    useIdx = r2.exact === false ? r.index : r2.index;
  }

  const picked = all[useIdx] ?? { type: 'END_TURN' };
  let ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
  if (ai < 0) { const e = acts.findIndex((x) => x?.type === 'END_TURN'); ai = e >= 0 ? e : acts.length - 1; }
  const res = await env.step([ai]);
  await env.observe();
  if (res.termReason[0] !== null) { out += 1; curTurn = null; }
}

nodeHist.sort((a, b) => a - b);
const q = (p) => nodeHist[Math.min(nodeHist.length - 1, Math.floor(nodeHist.length * p))] ?? 0;
console.log(`=== seed ${SEED} games=${GAMES} nodeCap=${CAP} ===`);
console.log(`A7 决策 ${stat.dec} 次｜截断(exact=false) ${stat.trunc} 次 = ${(stat.trunc / Math.max(1, stat.dec) * 100).toFixed(1)}%`);
console.log(`截断后用 ${CAP * 10} 重解 → 首步改变 ${stat.changed} 次 = 占全部决策 ${(stat.changed / Math.max(1, stat.dec) * 100).toFixed(1)}%｜占截断 ${(stat.changed / Math.max(1, stat.trunc) * 100).toFixed(1)}%`);
console.log(`叶值提升合计 ${stat.deltaSum.toFixed(2)}｜均值 ${(stat.deltaSum / Math.max(1, stat.changed)).toFixed(2)}｜最大 ${stat.deltaMax.toFixed(2)}`);
console.log(`决策节点数分位 p50=${q(0.5)} p90=${q(0.9)} p99=${q(0.99)} max=${nodeHist[nodeHist.length - 1] ?? 0}`);
if (stat.flipTurnDist.size) console.log(`首步翻转回合分布: ${[...stat.flipTurnDist].map(([k, v]) => `${k}×${v}`).join(' ')}`);
if (flips.length) {
  console.log('\n--- 首步翻转明细 ---');
  for (const f of flips) {
    console.log(`g${f.game} T${f.turn} PP${f.pp} 手${f.hand}: ${f.from} (${f.v0.toFixed(2)}) → ${f.to} (${f.v1.toFixed(2)})  Δ${f.d.toFixed(2)}`);
  }
}
