// 还原指定 seed/回合：看清「出牌集合 vs 顺序」，以及「首次规划 vs 实际落子」是否一致。
// 用法：node tools/train/tmp_t7.mjs [seed] [turn] [comboGateW]
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { buildDeployOpts, pickDeployAction, loadDeployModel } from '../../src/decide/deploy.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { enumerateActions } from '../../src/core/legality.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';
import { makeTeLeaf, makeTeOpts } from './te-defaults.mjs';
import { makeComboNeedOf } from '../../src/decide/combo-gate.js';

const SEED = Number(process.argv[2] ?? 20260201);
const WANT_TURN = Number(process.argv[3] ?? 7);
const W = Number(process.argv[4] ?? 0);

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

const te = makeTeLeaf(opts.valueFn, { comboGateW: W, comboNeedOf: needOf });
const teCap = { nodeCap: 20000, drawCap: 2, oppBoardAtkPenalty: 0 };

const desc = (a) => {
  if (!a) return '(无)';
  if (a.type === 'PLAY_CARD') {
    const need = needOf(a.cardId);
    return `出牌 ${nmOf(a.cardId)}${need ? `[need${need}]` : ''}`;
  }
  if (a.type === 'ATTACK') return `攻击 #${a.attackerIndex ?? a.unitIndex ?? '?'}→${a.targetIndex != null ? `#${a.targetIndex}` : '脸'}`;
  if (a.type === 'EVOLVE') return `进化 #${a.unitIndex ?? a.boardIndex ?? '?'}`;
  if (a.type === 'ACTIVATE') return `启动 #${a.amuletIndex ?? a.boardIndex ?? '?'}`;
  return a.type;
};

const env = new VectorEnv({
  ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed: SEED,
  maxTurns: 40, deckMode: 'vsPool', seatMode: 'alternate', opponentDecider: oppDecide,
});
await env.observe();

let turn = -1;
let seen = new Map();          // turn → 决策点序号
let plan = null;               // 本回合首次规划（动作序列快照）
let planTurn = -1;
let stepInTurn = 0;
const perTurn = new Map();     // turn → 实际动作序列

for (let step = 0; step < 4000; step += 1) {
  const st = env.stateAt[0];
  const acts = env.actions[0];
  if (!st || !Array.isArray(acts) || acts.length === 0) { await env.observe(); continue; }
  if (st.turn !== turn) { turn = st.turn; stepInTurn = 0; }
  stepInTurn += 1;
  const k = seen.get(turn) ?? 0;
  seen.set(turn, k + 1);

  te.refresh(st);
  const r = enumerateTurnEnds(st, ruleset, { ...teCap, valueFn: te.valueFn });
  const all = enumerateActions(st, ruleset);
  const planned = r.exact && r.index != null ? all[r.index] : null;
  if (stepInTurn === 1) { plan = (r.moves ?? []).map(desc); planTurn = turn; }
  const pp = st?.me?.resource;
  const hand = (st?.me?.hand ?? []).map((c) => `${nmOf(c.cardId)}(${c.cost}${needOf(c.cardId) ? `,n${needOf(c.cardId)}` : ''})`);
  const combo = Number(st?.me?.counters?.combo) || 0;

  if (turn === WANT_TURN) {
    console.log(`\n── T${turn} 第 ${stepInTurn} 步 ── PP=${pp}/${st?.me?.maxResource} combo=${combo}`);
    console.log(`   手牌: ${hand.join(', ') || '(空)'}`);
    console.log(`   A7 规划整线: ${(r.moves ?? []).map(desc).join(' → ') || '(结束回合)'}   叶值 ${r.value.toFixed(1)}${r.exact ? '' : ' [截断]'}`);
    console.log(`   A7 本步选中: ${desc(planned)}`);
    if (stepInTurn === 1) console.log(`   ★ 本回合首次规划: ${plan.join(' → ')}`);
  }

  const arr = perTurn.get(turn) ?? [];
  const chosen = planned ?? acts.find((x) => x?.type === 'END_TURN') ?? acts[acts.length - 1];
  arr.push(desc(chosen));
  perTurn.set(turn, arr);

  if (turn === WANT_TURN && chosen?.type === 'END_TURN') {
    console.log(`\n   回合结束。实际执行序列: ${arr.join(' → ')}`);
    if (planTurn === turn) console.log(`   首次规划序列:   ${plan.join(' → ')}`);
    const a = arr.slice(0, -1);
    const b = plan.filter((x) => x.startsWith('出牌')).slice(0, a.length);
    console.log(`   出牌顺序一致: ${JSON.stringify(a.filter((x) => x.startsWith('出牌'))) === JSON.stringify(b) ? '是' : '否'}`);
  }

  // 注意：`chosen` 来自 `enumerateActions(st,...)`，与 `acts`（env.actions）不是同一批对象，
  // 必须按 JSON 内容匹配；用 indexOf 会永远 -1 ⇒ 每回合静默落到 END_TURN。
  let ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(chosen));
  if (ai < 0) {
    ai = acts.findIndex((x) => x?.type === 'END_TURN');
    if (ai < 0) ai = acts.length - 1;
  }
  const res = await env.step([ai]);
  if (res.termReason[0] !== null) break;
  await env.observe();
  if (turn > WANT_TURN) break;
}

console.log('\n=== 全回合决策点数 ===');
console.log([...seen.entries()].map(([t, n]) => `T${t}:${n}`).join('  '));
