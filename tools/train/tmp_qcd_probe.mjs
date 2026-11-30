// 鹿王(10714120)/曲千代(10914110) 生命周期探针 —— 回答「超进化到底有没有优先它们」。
//
// 上一版 `tmp_sep_draw.mjs` 只统计了「**场上**有 key 却超进化了别人」，得到 0~1 次，
// 于是看起来优先级没失灵。但那只覆盖了一半情况：t7 拿到超进化点时，key 很可能压根
// 还躺在手上（曲千代 3 费 3 张、鹿王 6 费 2 张），或者已经死在场上。
// 这个探针把口径补齐：
//
//   A. key 每次「进手 → 打出 → 离场」的回合，以及打出时的连击/PP。
//   B. t>=7 每个我的回合，key 在手几张、在场几张、手牌里的 key 出得起费吗。
//   C. 每次超进化发生时，**手上**是否还有出得起的 key —— 这才是「优先」的真正考验。
//      （场上的情况已经量过，几乎没违规；如果手上的也几乎没违规，就说明瓶颈是
//       「t7 时手里根本没有 key」即抽牌问题，而不是评估权重问题。）
//
// 用法：node tools/train/tmp_qcd_probe.mjs --games 24 --out tmp_qcd_probe.log
import { writeFileSync } from 'node:fs';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards, resolveActionTuning } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, loadPhiModel, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 130));
const OPP = Number(arg('opp-deck', 11));
const GAMES = Number(arg('games', 24));
const BASE = Number(arg('seed', 20260101));
const MAXT = Number(arg('max-turns', 40));
const OUT = String(arg('out', 'tmp_qcd_probe.log'));
const MIX_LAMBDA = Number(arg('mix-lambda', 3));

const KEY_DEER = '10714120'; // 冰界鹿王 cost6 ×2
const KEY_QCD = '10914110'; // 煙管の咎人・マガチヨ cost3 ×3
const KEYS = new Set([KEY_DEER, KEY_QCD]);

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_MODEL = loadPhiModel('data/phi-learned-d130-pw.json');

const TUNE = { ...resolveActionTuning(deck) };
delete TUNE.evolveKeyCards;
const GDW_RAW = arg('gate-dmg-wait', null);
if (GDW_RAW != null) TUNE.gateDmgWait = Number(GDW_RAW) || 0;
const mixOpts = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: 12,
  ...TUNE,
  keyCards: KC,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + MIX_LAMBDA * v;
  },
};

const NAME_BY_ID = new Map();
for (const c of (cards.cards ?? [])) {
  if (c?.id != null) NAME_BY_ID.set(String(c.id), c.nameJa ?? c.name ?? String(c.id));
}
const cardName = (id) => NAME_BY_ID.get(String(id)) ?? String(id);
const COST_BY_ID = new Map();
for (const c of (cards.cards ?? [])) {
  if (c?.id != null) COST_BY_ID.set(String(c.id), Number(c.cost) || 0);
}

const heurOpts = { keywords: KEYWORD_VALUE };
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', heurOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const myDecide = (st) => {
  const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const handOf = (st) => (Array.isArray(st?.me?.hand) ? st.me.hand : []);
const boardOf = (st) => (Array.isArray(st?.me?.board) ? st.me.board : []);
const idOf = (u) => String(u?.cardId ?? u?.id ?? '');
const comboSelf = (st) => Number(st?.me?.counters?.combo ?? 0) || 0;

// ---- 统计桶 ----
const st01 = {
  games: 0, wins: 0, losses: 0, draws: 0,
  // A. 生命周期
  drawIn: new Map(),      // id -> 进手次数
  drawTurnHist: new Map(),// `id|turn` -> n
  playTurnHist: new Map(),// `id|turn` -> n
  playCombo: new Map(),   // `id|comboBucket` -> n
  playWasted: new Map(),  // id -> 打出时 combo+1 < 3 的次数（抽牌段白扔）
  playTotal: new Map(),   // id -> 打出总次数
  diedTurnHist: new Map(),// `id|turn` -> 离场次数
  // B. t>=7 每回合的 key 可得性
  turnSnap: new Map(),    // turn -> { n, hand, board, playable }
  // C. 超进化时的取舍
  superTotal: 0,
  superKey: 0,
  superWithKeyOnBoard: 0,   // 场上有 key
  superWithKeyOnBoardMissed: 0,
  superWithKeyInHandPlayable: 0, // 手上有出得起的 key
  superWithKeyInHandPlayableMissed: 0,
  superByCard: new Map(),   // id -> { name, n, turns:[] }
  superTurn: new Map(),
  // D. 超进化点消耗在几费
  superCostHist: new Map(),
};
const bump = (m, k, n = 1) => m.set(k, (m.get(k) ?? 0) + n);

const lines = [];
for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed,
    maxTurns: MAXT, deckMode: 'vsPool', opponentDecider: heurDecide,
  });
  await env.observe();
  let prevHand = new Map();   // id -> count
  let prevBoard = new Map();
  let over = null;
  const gameLog = [];

  for (let steps = 0; steps < 5000; steps += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) {
      over = env.doneAt?.[0] ? 'done' : null;
      break;
    }
    // ---- 手牌/场面变化（每步观察，捕捉抽到与离场）----
    const hand = handOf(st);
    const board = boardOf(st);
    const curHand = new Map();
    for (const c of hand) { const id = idOf(c); if (KEYS.has(id)) curHand.set(id, (curHand.get(id) ?? 0) + 1); }
    for (const [id, n] of curHand) {
      const before = prevHand.get(id) ?? 0;
      if (n > before) { bump(st01.drawIn, id, n - before); bump(st01.drawTurnHist, `${id}|${st.turn}`, n - before); }
    }
    const curBoard = new Map();
    for (const u of board) { const id = idOf(u); if (KEYS.has(id)) curBoard.set(id, (curBoard.get(id) ?? 0) + 1); }
    for (const [id, n] of prevBoard) {
      const now = curBoard.get(id) ?? 0;
      if (now < n) bump(st01.diedTurnHist, `${id}|${st.turn}`, n - now);
    }
    prevHand = curHand; prevBoard = curBoard;

    // ---- B. t>=7 回合快照（每回合只记一次）----
    if (st.turn >= 7 && !st01.turnSnap.has(`${st.turn}|${g}`)) {
      st01.turnSnap.set(`${st.turn}|${g}`, true);
      const pp = Number(st?.me?.resource ?? 0) || 0;
      let handKey = 0; let boardKey = 0; let playableKey = 0;
      for (const [id, n] of curHand) {
        handKey += n;
        if ((COST_BY_ID.get(id) ?? 99) <= pp) playableKey += n;
      }
      for (const [, n] of curBoard) boardKey += n;
      const key = String(st.turn);
      if (!st01.turnSnap.has(key)) st01.turnSnap.set(key, { n: 0, hand: 0, board: 0, playable: 0 });
      const rec = st01.turnSnap.get(key);
      rec.n += 1; rec.hand += handKey; rec.board += boardKey; rec.playable += playableKey;
    }

    const picked = myDecide(st);
    let ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (ai < 0) ai = acts.findIndex((x) => x?.type === 'END_TURN');
    if (ai < 0) ai = acts.length - 1;
    const act = acts[ai];
    const ppNow = Number(st?.me?.resource ?? 0) || 0;

    // ---- 超进化取舍 ----
    if (act?.type === 'EVOLVE' && String(act.mode ?? '') === 'super') {
      st01.superTotal += 1;
      const u = boardOf(st)[Number(act.attackerIndex)];
      const id = idOf(u);
      const nm = cardName(id);
      if (!st01.superByCard.has(id)) st01.superByCard.set(id, { name: nm, n: 0, turns: [] });
      const rec = st01.superByCard.get(id);
      rec.n += 1; rec.turns.push(st.turn);
      bump(st01.superTurn, st.turn);
      bump(st01.superCostHist, COST_BY_ID.get(id) ?? 0);
      const isKey = KEYS.has(id);
      if (isKey) st01.superKey += 1;
      const boardKeyAvail = board.some((x) => KEYS.has(idOf(x)));
      if (boardKeyAvail) {
        st01.superWithKeyOnBoard += 1;
        if (!isKey) {
          st01.superWithKeyOnBoardMissed += 1;
          gameLog.push(`  ★t${st.turn} PP${ppNow} 场上有key却超进化 ${nm}`);
        }
      }
      let handKeyPlayable = 0;
      for (const [hid, n] of curHand) if ((COST_BY_ID.get(hid) ?? 99) <= ppNow) handKeyPlayable += n;
      if (handKeyPlayable > 0 && !isKey) {
        st01.superWithKeyInHandPlayable += 1;
        st01.superWithKeyInHandPlayableMissed += 1;
        gameLog.push(`  ◆t${st.turn} PP${ppNow} 手上有出得起的key(${handKeyPlayable})却超进化 ${nm}`);
      } else if (handKeyPlayable > 0 && isKey) {
        st01.superWithKeyInHandPlayable += 1;
      }
    }

    // ---- 打出 key ----
    if (act?.type === 'PLAY_CARD') {
      const hi = Number(act.handIndex ?? -1);
      const hc = hi >= 0 ? hand[hi] : null;
      const id = idOf(hc);
      if (KEYS.has(id)) {
        const combo = comboSelf(st);
        bump(st01.playTotal, id);
        bump(st01.playTurnHist, `${id}|${st.turn}`);
        bump(st01.playCombo, `${id}|${combo}`);
        // 曲千代 4 伤 gate combo>=3、抽牌段同为 combo>=3 ⇒ combo+1 < 3 即白扔
        if (combo + 1 < 3) bump(st01.playWasted, id);
        gameLog.push(`  ·t${st.turn} PP${ppNow} 打出 ${cardName(id)} 连击${combo}${combo + 1 < 3 ? ' [门槛未达]' : ''}`);
      }
    }

    const res = await env.step([ai]);
    over = res.termReason[0];
    await env.observe();
    if (over !== null) break;
  }
  st01.games += 1;
  if (String(over) === 'me') st01.wins += 1;
  else if (String(over) === 'opponent') st01.losses += 1;
  else st01.draws += 1;
  lines.push(`--- game ${g + 1} seed=${seed} ${over ?? 'step-limit'}${gameLog.length ? '' : '（无 key 相关事件）'}`);
  lines.push(...gameLog);
}

// ---- 汇总 ----
const pct = (a, b) => (b > 0 ? `${((a / b) * 100).toFixed(1)}%` : '—');
const out = [];
out.push('='.repeat(72));
out.push(`deck130 鹿王/曲千代 生命周期探针  ${st01.games} 局  CGW=${TUNE.comboGateDrawWait ?? 0}  GDW=${TUNE.gateDmgWait ?? 0}  mixλ=${MIX_LAMBDA}`);
out.push(`战绩 ${st01.wins} 胜 / ${st01.losses} 负 / ${st01.draws} 平`);
out.push('');
out.push('【C】超进化取舍（核心问题）');
out.push(`  超进化总次数 ${st01.superTotal}，其中 key 牌 ${st01.superKey} (${pct(st01.superKey, st01.superTotal)})`);
out.push(`  场上有 key 却选了别人：${st01.superWithKeyOnBoardMissed} / ${st01.superWithKeyOnBoard} 次（占全部超进化 ${pct(st01.superWithKeyOnBoardMissed, st01.superTotal)}）`);
out.push(`  手上有「出得起」的 key 却选了别人：${st01.superWithKeyInHandPlayableMissed} / ${st01.superWithKeyInHandPlayable} 次`);
out.push('');
out.push('  超进化目标排行：');
const supSorted = [...st01.superByCard.entries()].sort((a, b) => b[1].n - a[1].n);
for (const [id, r] of supSorted) {
  out.push(`    ${KEYS.has(id) ? '★' : ' '} ${r.name.padEnd(22)} ${String(r.n).padStart(3)}  ${pct(r.n, st01.superTotal).padStart(6)}  t${[...new Set(r.turns)].join('/t')}`);
}
out.push(`  超进化按费用分布：${[...st01.superCostHist.entries()].sort((a, b) => a[0] - b[0]).map(([c, n]) => `${c}费×${n}`).join('  ')}`);
out.push(`  超进化按回合分布：${[...st01.superTurn.entries()].sort((a, b) => a[0] - b[0]).map(([t, n]) => `t${t}×${n}`).join('  ')}`);
out.push('');
out.push('【B】t>=7 每回合 key 可得性（每局每回合记一次）');
for (const t of [7, 8, 9, 10]) {
  const r = st01.turnSnap.get(String(t));
  if (!r) continue;
  out.push(`  t${t}: ${r.n} 回合样本  手上 key 均 ${(r.hand / r.n).toFixed(2)}  其中出得起 ${(r.playable / r.n).toFixed(2)}  场上 key 均 ${(r.board / r.n).toFixed(2)}`);
}
out.push('');
out.push('【A】key 生命周期');
for (const id of [KEY_QCD, KEY_DEER]) {
  const nm = cardName(id);
  out.push(`  ${nm} (${id}, ${COST_BY_ID.get(id)}费)`);
  out.push(`    进手 ${st01.drawIn.get(id) ?? 0} 次  打出 ${st01.playTotal.get(id) ?? 0} 次  离场 ${[...st01.diedTurnHist.entries()].filter(([k]) => k.startsWith(id)).reduce((a, [, n]) => a + n, 0)} 次`);
  const wasted = st01.playWasted.get(id) ?? 0;
  const tot = st01.playTotal.get(id) ?? 0;
  out.push(`    打出时门槛未达（连击+1<3）：${wasted} / ${tot}  ${pct(wasted, tot)}`);
  const ct = [...st01.playCombo.entries()].filter(([k]) => k.startsWith(id)).map(([k, n]) => `${k.split('|')[1]}→${n}`).join(' ');
  out.push(`    打出时连击分布：${ct || '—'}`);
  const pt = [...st01.playTurnHist.entries()].filter(([k]) => k.startsWith(id)).sort((a, b) => Number(a[0].split('|')[1]) - Number(b[0].split('|')[1])).map(([k, n]) => `t${k.split('|')[1]}×${n}`).join(' ');
  out.push(`    打出回合分布：${pt || '—'}`);
  const dt = [...st01.drawTurnHist.entries()].filter(([k]) => k.startsWith(id)).sort((a, b) => Number(a[0].split('|')[1]) - Number(b[0].split('|')[1])).map(([k, n]) => `t${k.split('|')[1]}×${n}`).join(' ');
  out.push(`    进手回合分布：${dt || '—'}`);
}
out.push('='.repeat(72));

const text = [...out, '', '===== 逐局明细 =====', ...lines].join('\n');
writeFileSync(OUT, text, 'utf8');
console.log(out.join('\n'));
console.log(`\n逐局明细已写入 ${OUT}`);
