// 只读诊断：为什么「手上有解场卡、敌方场上有随从」时 argmax 还是 END_TURN。
//
// 两件事：
//  1) 边际刻度体检——把真实局面的敌方随从删掉一个，看 total（positionValue + λ·V）涨多少分，
//     再和 boardValue 的账面价（oppUnitDiscount 已含）比。账面价就是「能解场却没解」该拿到的分。
//  2) 抓一个典型机会点，把 END_TURN 与最佳解场候选的分数拆成 positionValue 各段 + V 逐维贡献，
//     定位是哪一段把解场压下去的。
//
//   node tools/train/tmp_clear_diag.mjs --opp-deck 62 --games 4 --seed 20260101
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue, boardValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL, loadPhiModel } from '../../src/decide/phi-learned.js';
import { phiVector, PHI_VECTOR_NAMES, PHI_VECTOR_IDX } from '../../src/decide/phi-vector.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 63));
const OPP = Number(arg('opp-deck', 62));
const GAMES = Number(arg('games', 4));
const BASE = Number(arg('seed', 20260101));
const MAXT = Number(arg('max-turns', 40));
const STEPS = Number(arg('steps', 12));
const MAX_CASES = Number(arg('cases', 2));

const CLEAR_IDS = new Set(['10131320', '10731120', '90031310', '11034120', '10534120']);
const CLEAR_NAME = {
  10131320: '暴风破', 10731120: '小型怪兽', 90031310: '玛纳利亚魔弹',
  11034120: '劫焰奇美拉', 10534120: '明越花',
};

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const MODEL = loadPhiModel();
const LAMBDA = 1;

const total = (st) => {
  const v = learnedPhiValue(st, { weights: W, keyCards: KC }, MODEL);
  if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return { t: v, pv: NaN, v };
  return { t: positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + LAMBDA * v,
    pv: positionValue(st, { weights: W, keywords: KEYWORD_VALUE }), v };
};
const mixOpts = {
  keywords: KEYWORD_VALUE, weights: W, steps: STEPS, keyCards: KC,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + LAMBDA * v;
  },
};
const heurOpts = { keywords: KEYWORD_VALUE };
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', heurOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const clone = (s) => JSON.parse(JSON.stringify(s));
const foeBoard = (st) => (st.opponent?.board ?? []).filter((u) => u && u.health > 0);
const out = [];
const push = (s) => { out.push(s); };

// ---- 1) 边际刻度：删掉一个敌方随从，total 涨多少 ----
let marg = { n: 0, sumDelta: 0, sumBook: 0, sumPv: 0, sumV: 0, pos: 0 };
const marginals = [];
const recordMarginal = (st) => {
  const fb = foeBoard(st);
  if (fb.length === 0) return;
  const a = total(st);
  if (!Number.isFinite(a.t) || Math.abs(a.t) >= PHI_LEARNED_TERMINAL) return;
  for (const u of fb) {
    // 按下标删（同名牌可能有多个，按 id 删会删错）
    const idx = (st.opponent.board ?? []).indexOf(u);
    const s3 = clone(st);
    s3.opponent.board.splice(idx, 1);
    const b = total(s3);
    if (!Number.isFinite(b.t) || Math.abs(b.t) >= PHI_LEARNED_TERMINAL) continue;
    const book = boardValue([u], { weights: W, keywords: KEYWORD_VALUE })
      * (Number(W.unitWeight) || 1) * (Number(W.oppUnitDiscount) || 1);
    marg.n += 1;
    marg.sumDelta += b.t - a.t;
    marg.sumBook += book;
    marg.sumPv += b.pv - a.pv;
    marg.sumV += b.v - a.v;
    if (u.evolved) marg.pos += 1;
    if (marginals.length < 14) {
      marginals.push(`    敌 ${u.attack}/${u.health}${u.evolved ? '(进化)' : ''} ${(u.cardId ?? u.id) && ''} 删除后 Δtotal=${(b.t - a.t).toFixed(2)}（ΔpositionValue=${(b.pv - a.pv).toFixed(2)}, ΔV=${(b.v - a.v).toFixed(2)}）账面应得 ${book.toFixed(2)}`);
    }
  }
};

// ---- 遍历 ----
let cases = 0;
for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
    deckMode: 'vsPool', opponentDecider: heurDecide,
  });
  await env.observe();
  let over = null;
  for (let steps = 0; steps < 5000; steps += 1) {
    const st = env.stateAt[0];
    const envActs = env.actions[0];
    if (!st || !Array.isArray(envActs) || envActs.length === 0) break;
    let picked = null;
    if (st.activePlayer === 'me') {
      recordMarginal(st);
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
      const best = argmaxIndex(scores);
      picked = actions[best];
      const clearIdx = [];
      for (let i = 0; i < actions.length; i += 1) {
        const a = actions[i];
        if (a?.type !== 'PLAY_CARD' || a.handIndex == null) continue;
        const hid = String(st.me?.hand?.[a.handIndex]?.cardId ?? st.me?.hand?.[a.handIndex]?.id ?? '');
        if (CLEAR_IDS.has(hid)) clearIdx.push(i);
      }
      if (cases < MAX_CASES && clearIdx.length > 0 && picked?.type === 'END_TURN' && foeBoard(st).length >= 2) {
        cases += 1;
        let bi = -1;
        let bs = -Infinity;
        for (const i of clearIdx) if (scores[i] > bs) { bs = scores[i]; bi = i; }
        push(`【案例 ${cases}】第 ${g + 1} 局，敌方 ${foeBoard(st).length} 个随从，我方空? ${(st.me?.board ?? []).length === 0}`);
        push(`  手牌 ${(st.me?.hand ?? []).length} 张：${(st.me?.hand ?? []).map((c) => `${c?.cardId ?? c?.id}`).join(',')}`);
        push(`  敌场：${foeBoard(st).map((u) => `${u.attack}/${u.health}${u.evolved ? 'E' : ''}`).join(' ')}`);
        push(`  候选共 ${actions.length}；argmax=END_TURN 分 ${scores[best].toFixed(2)}；最佳解场 ${CLEAR_NAME[String(st.me?.hand?.[actions[bi].handIndex]?.cardId)] ?? ''} 分 ${scores[bi].toFixed(2)}；差 ${(scores[best] - scores[bi]).toFixed(2)}`);
        push('  argmax 前 6：' + actions.map((a, i) => [a, scores[i]])
          .sort((x, y) => y[1] - x[1]).slice(0, 6)
          .map(([a, s]) => `${a.type}${a.type === 'PLAY_CARD' ? `(${CLEAR_NAME[String(st.me?.hand?.[a.handIndex]?.cardId)] ?? (st.me?.hand?.[a.handIndex]?.cardId ?? st.me?.hand?.[a.handIndex]?.id) ?? ''})` : ''}=${s.toFixed(1)}`).join('  '));
        // 逐维拆解：END_TURN 现状 vs 假设「敌方随从全清」
        const nowV = phiVector(st, { weights: W, keyCards: KC });
        const clean = clone(st);
        clean.opponent.board = [];
        const cleanV = phiVector(clean, { weights: W, keyCards: KC });
        push('  Φ 逐维 × 系数（现状 → 全清后，只看差异 >0.01 的维）：');
        for (let i = 0; i < PHI_VECTOR_NAMES.length; i += 1) {
          const d = (cleanV[i] - nowV[i]) * (Number(MODEL.a[i]) || 0);
          if (Math.abs(d) > 0.01) {
            push(`    ${String(i).padStart(2)} ${PHI_VECTOR_NAMES[i].padEnd(20)} Φ ${nowV[i].toFixed(2)}→${cleanV[i].toFixed(2)}  ×a=${(Number(MODEL.a[i]) || 0).toFixed(3)}  ⇒ ΔV ${d >= 0 ? '+' : ''}${d.toFixed(2)}`);
          }
        }
        const a1 = total(st);
        const b1 = total(clean);
        push(`  合计：全清后 ΔpositionValue=${(b1.pv - a1.pv).toFixed(2)}，ΔV=${(b1.v - a1.v).toFixed(2)}，Δtotal=${(b1.t - a1.t).toFixed(2)}`);
        push(`  对照：账面 boardValue 合计 ${foeBoard(st).reduce((s, u) => s + boardValue([u], { weights: W, keywords: KEYWORD_VALUE }) * (W.unitWeight || 1) * (W.oppUnitDiscount || 1), 0).toFixed(2)}`);
        push('');
      }
    }
    if (!picked) {
      const r = scoreCandidatesRollout(st, ruleset, mixOpts);
      picked = r.actions[argmaxIndex(r.scores)] ?? { type: 'END_TURN' };
    }
    let a = envActs.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (a < 0) a = envActs.findIndex((x) => x?.type === 'END_TURN');
    if (a < 0) a = envActs.length - 1;
    const res = await env.step([a]);
    over = res.termReason[0];
    await env.observe();
    if (over !== null) break;
  }
}

const head = [];
head.push(`=== 解场诊断：deck ${MAIN} vs deck ${OPP}（对手 heur）${GAMES} 局 seed ${BASE} ===`);
head.push(`weights: unitWeight=${W.unitWeight} oppUnitDiscount=${W.oppUnitDiscount} faceDamage=${W.faceDamage} sigilWeight=${W.sigilWeight} boostWeight=${W.boostWeight} evolveBias=${W.evolveBias ?? 0}`);
head.push('');
head.push('--- 边际刻度：删掉 1 个敌方随从，total 涨多少 ---');
if (marg.n > 0) {
  head.push(`  样本 ${marg.n} 个（含进化 ${marg.pos}）`);
  head.push(`  平均 Δtotal = ${(marg.sumDelta / marg.n).toFixed(2)}   （其中 ΔpositionValue = ${(marg.sumPv / marg.n).toFixed(2)}，ΔV = ${(marg.sumV / marg.n).toFixed(2)}）`);
  head.push(`  当场局面的账面 boardValue 均值 = ${(marg.sumBook / marg.n).toFixed(2)}`);
  head.push(`  ⇒ 比值 Δtotal / 账面 = ${((marg.sumDelta / marg.n) / Math.max(1e-9, marg.sumBook / marg.n)).toFixed(2)}`);
  head.push('  前几个样本：');
  head.push(...marginals);
} else head.push('  （样本 0）');
head.push('');
head.push(...out);
console.log(head.join('\n'));
