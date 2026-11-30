// 逐回合出牌序列扫描：把每回合「第几张打出什么牌 / 当时连击 / 是否门槛牌」全列出来，
// 专门用来人工核对「出牌顺序」是否符合预期。
// 用法：node tools/train/tmp_turnscan.mjs [seed] [games] [comboGateW] [arm]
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
const W = Number(process.argv[4] ?? 0);
const ARM = String(process.argv[5] ?? 'a7');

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

const env = new VectorEnv({
  ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed: SEED,
  maxTurns: 40, deckMode: 'vsPool', seatMode: 'alternate', opponentDecider: oppDecide,
});
await env.observe();

let curTurn = null;
let plays = [];       // {pos, name, need, comboHere, ppAfter}
let turnPP = 0;
let out = 0;
let gameIdx = 0;
const flags = [];

const flush = () => {
  if (curTurn === null) return;
  const total = plays.length;
  const thresh = plays.filter((p) => p.need);
  let mark = '';
  // 关注点：门槛牌出现在第 1~2 张，而本回合出牌 >= 3（说明「应该往后挪」）
  const early = thresh.filter((p) => p.pos <= 2 && total >= 3);
  if (early.length) mark = ' ⚠门槛牌过早';
  const seq = plays.length
    ? plays.map((p) => `#${p.pos}${p.name}${p.need ? `<n${p.need},combo${p.comboHere}>` : ''}`).join(' → ')
    : '(无出牌)';
  if (total > 0) console.log(`g${gameIdx} T${String(curTurn).padStart(2)} PP${turnPP} 出${total}张: ${seq}${mark}`);
  if (early.length) flags.push({ game: gameIdx, turn: curTurn, seq });
};

for (let step = 0; out < GAMES; step += 1) {
  if (step > 400000) break;
  const st = env.stateAt[0];
  const acts = env.actions[0];
  if (!st || !Array.isArray(acts) || acts.length === 0) { await env.observe(); continue; }
  if (curTurn !== st.turn) {
    flush();
    curTurn = st.turn;
    gameIdx = out;
    plays = [];
    turnPP = Number(st?.me?.maxResource) || 0;
  }
  let picked = null;
  if (ARM === 'a7') {
    te.refresh(st);
    const r = enumerateTurnEnds(st, ruleset, { ...teCap, valueFn: te.valueFn });
    const all = enumerateActions(st, ruleset);
    picked = all[r.index] ?? null;
  } else {
    const raw = pickDeployAction(st, ruleset, opts);
    picked = raw?.action ?? raw;
  }
  picked = picked ?? { type: 'END_TURN' };
  let ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
  if (ai < 0) { const e = acts.findIndex((x) => x?.type === 'END_TURN'); ai = e >= 0 ? e : acts.length - 1; }
  const act = acts[ai];
  if (act?.type === 'PLAY_CARD') {
    const h = st.me.hand?.[act.handIndex];
    const id = String(h?.cardId ?? h?.id ?? '');
    plays.push({
      pos: plays.length + 1, name: nmOf(id), need: needOf(id),
      comboHere: (Number(st?.me?.counters?.combo) || 0) + 1,
    });
  }
  const res = await env.step([ai]);
  if (res.termReason[0] !== null) out += 1;
  await env.observe();
}
flush();

console.log(`\n=== seed ${SEED} arm=${ARM} gate=${W} games=${GAMES} ===`);
if (flags.length === 0) {
  console.log('⚠ 标记回合：0 个（没有出现「门槛牌在第1~2张且本回合出牌>=3」的回合）');
} else {
  console.log(`⚠ 标记回合：${flags.length} 个`);
  for (const f of flags) console.log(`  g${f.game} T${f.turn}: ${f.seq}`);
}
