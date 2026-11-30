// 决定性探针：同一决策点分别用 comboGateW=0 / 200 求解，看最优线（r.moves）是否改变。
// 若 index/moves 从不改变 ⇒ ⑧ 项在实际决策里被其它项完全压住（或根本没生效）。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { buildDeployOpts, pickDeployAction, loadDeployModel } from '../../src/decide/deploy.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';
import { makeTeLeaf, makeTeOpts } from './te-defaults.mjs';
import { makeComboNeedOf } from '../../src/decide/combo-gate.js';

const W = Number(process.argv[2] ?? 200);
const SEED = Number(process.argv[3] ?? 20260201);
const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[142];
const oppDeck = lib.decks[39];
const needOf = makeComboNeedOf(cards);
const model = (() => { try { return loadDeployModel(142).model; } catch { return null; } })();
const opts = buildDeployOpts(deck, model);
const oppOpts = { weights: resolvePhi(oppDeck), phi: resolvePhi(oppDeck) };
const oppDecide = (st) => { const r = pickDeployAction(st, ruleset, oppOpts); return r?.action ?? r; };

const te0 = makeTeLeaf(opts.valueFn, { comboNeedOf: needOf });
const teW = makeTeLeaf(opts.valueFn, { comboGateW: W, comboNeedOf: needOf });
const cap = { nodeCap: 20000, drawCap: 2, oppBoardAtkPenalty: 0 };

let pts = 0;
let idxDiff = 0;
let movesDiff = 0;
const posHist = new Map(); // r0 最优线里门槛牌的位置分布（1-based，只数 PLAY_CARD）
let reordCandidates = 0;
const examples = [];
const verboseList = [];
const nmOf = (id) => cards.cards.find((c) => String(c.id) === String(id))?.name ?? `#${id}`;

const env = new VectorEnv({
  ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed: SEED,
  maxTurns: 40, deckMode: 'vsPool', seatMode: 'alternate', opponentDecider: oppDecide,
});
await env.observe();
for (let step = 0; step < 4000; step += 1) {
  const st = env.stateAt[0];
  const acts = env.actions[0];
  if (!st || !Array.isArray(acts) || acts.length === 0) { await env.observe(); continue; }

  te0.refresh(st);
  const r0 = enumerateTurnEnds(st, ruleset, { ...cap, valueFn: te0.valueFn });
  teW.refresh(st);
  const rW = enumerateTurnEnds(st, ruleset, { ...cap, valueFn: teW.valueFn });
  pts += 1;
  if (r0.index !== rW.index) {
    idxDiff += 1;
    if (examples.length < 8) {
      const f = (r) => ind(r.index, acts);
      examples.push(`  首步翻转：${f(r0)} → ${f(rW)}｜叶值 ${r0.value.toFixed(1)} → ${rW.value.toFixed(1)}`);
    }
  } else if (JSON.stringify(r0.moves) !== JSON.stringify(rW.moves)) {
    movesDiff += 1;
    if (examples.length < 8) {
      examples.push(`  同首步但线不同：${line(r0.moves)} → ${line(rW.moves)}`);
    }
  }
  // r0（Φ 原口径）最优线里门槛牌的牌序位置
  let n = 0;
  let gateFirstAt = -1;
  for (const a of r0.moves ?? []) {
    if (a?.type !== 'PLAY_CARD') continue;
    n += 1;
    const need = needOf(a.cardId);
    if (need) {
      const k = `need${need}@第${n}张`;
      posHist.set(k, (posHist.get(k) ?? 0) + 1);
      if (n < need && gateFirstAt < 0) gateFirstAt = n;
    }
  }
  const plays0 = (r0.moves ?? []).filter((x) => x?.type === 'PLAY_CARD').length;
  if (gateFirstAt >= 0 && plays0 >= 3) {
    reordCandidates += 1;
    if (verboseList.length < 10) {
      verboseList.push(
        `  ── 决策点 #${pts}：PP=${st?.me?.resource}/${st?.me?.maxResource}`
        + ` 手牌=[${(st?.me?.hand ?? []).map((c) => `${nmOf(c.cardId)}(${c.cost})`).join(', ')}]`
        + `\n      gate0: ${line(r0.moves)}  叶值 ${r0.value.toFixed(1)}`
        + `\n      gateW: ${line(rW.moves)}  叶值 ${rW.value.toFixed(1)}  首步 ${ind(rW.index, acts)}`,
      );
    }
  }

  let a = (r0.exact && r0.index != null && acts[r0.index]) ? r0.index : acts.findIndex((x) => x?.type === 'END_TURN');
  if (a < 0) a = acts.length - 1;
  const res = await env.step([a]);
  if (res.termReason[0] !== null) break;
  await env.observe();
}

function ind(i, acts) { return i == null ? '(end)' : JSON.stringify(acts[i] ?? null); }
function line(mv) {
  return (mv ?? []).filter((x) => x?.type === 'PLAY_CARD')
    .map((x) => `${String(cards.cards.find((c) => String(c.id) === String(x.cardId))?.name ?? x.cardId)}`)
    .join('→') || '(无出牌)';
}

console.log(`comboGateW=${W}｜seed ${SEED}｜我方决策点 ${pts}`);
console.log(`首步翻转 ${idxDiff}｜同首步但路径不同 ${movesDiff}`);
console.log(`「门槛牌过早 + 最优线 ≥3 张牌」的可重排决策点 ${reordCandidates} 个`);
for (const e of examples) console.log(e);
for (const v of verboseList) console.log(v);
console.log('Φ 最优线里门槛牌的牌序位置分布：');
for (const [k, v] of [...posHist.entries()].sort()) console.log(`  ${k} ×${v}`);
