// 验证探针：10714110 操嵩のアナテマ・ダストデイズ 的【入场曲】「使自己的【连击】+1」
// 在卡表里是否存在。
//
// 背景（用户第 N 次纠正）：
//   T6 打出安娜 + 另一张牌，log 显示「连击 2」，用户认为应该是 3（纹章 gate combo>=3 该过）。
//   两种可能：①引擎没实现【入场曲】连击+1；②log 不按引擎写。
//   本探针用「同 seed 双跑」直接判定：baseline vs 运行时补上 counter op。
//
//   node tools/train/tmp_probe_combo_fix.mjs --seed 21459834 --deck 130 --opp-deck 11
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { argmaxIndex, scoreCandidates } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL, loadPhiModel } from '../../src/decide/phi-learned.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};

const MAIN = Number(arg('deck', 130));
const OPP = Number(arg('opp-deck', 11));
const SEED = Number(arg('seed', 21459834));
const MAXT = Number(arg('max-turns', 40));
const PHI_PATH = String(arg('phi-model', 'data/phi-learned-d11-blend-pw.json')).trim();

const ANA = 10714110;

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_MODEL = PHI_PATH ? loadPhiModel(PHI_PATH) : null;

const NAMEOF = new Map();
for (const c of cards.cards) {
  NAMEOF.set(Number(c.cardId ?? c.id), {
    name: c.nameChs || c.name || c.nameJa || String(c.cardId ?? c.id),
    cost: Number(c.cost ?? 99),
  });
}
const rawId = (c) => Number(c?.cardId ?? c?.id);
const nameOf = (c) => {
  const id = rawId(c);
  const i = NAMEOF.get(id);
  if (i?.name) return i.name;
  const n = c?.nameChs || c?.name || c?.nameJa || c?.cardName;
  return n ? String(n) : (Number.isFinite(id) ? `#${id}` : '?');
};
const handOf = (st) => (Array.isArray(st?.me?.hand) ? st.me.hand : []);
const boardOf = (st, which) => {
  const side = which === 'me' ? st?.me : (st?.opponent ?? st?.opp ?? st?.foe);
  return Array.isArray(side?.board) ? side.board : [];
};
const embZone = (st) => {
  const z = Array.isArray(st?.me?.emblems) ? st.me.emblems
    : (Array.isArray(st?.me?.emblemZone) ? st.me.emblemZone : []);
  return z.filter((e) => e && typeof e === 'object');
};
// 连击 = 本回合已打出张数，住在 me.counters.combo（ruleset.counters.combo，scope=turn）
const comboOf = (st) => Number(st?.me?.counters?.combo ?? 0) || 0;

const describe = (st, a) => {
  if (!a) return '?';
  switch (a.type) {
    case 'PLAY_CARD': {
      const h = handOf(st);
      return `打出 ${h[a.handIndex] ? nameOf(h[a.handIndex]) : `手#${a.handIndex}`}`;
    }
    case 'EVOLVE': {
      const b = boardOf(st, 'me');
      return `${a.mode === 'super' ? '超进化' : '进化'} ${b[a.attackerIndex] ? nameOf(b[a.attackerIndex]) : `场#${a.attackerIndex}`}`;
    }
    case 'ATTACK': {
      const b = boardOf(st, 'me');
      return `攻击 ${b[a.attackerIndex] ? nameOf(b[a.attackerIndex]) : `场#${a.attackerIndex}`}`;
    }
    case 'END_TURN': return '结束回合';
    default: return String(a.type);
  }
};

const opts = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: 12,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + 1 * v;
  },
  anathemaCards: [ANA],
  anathemaMaxTrig: 3,
  anathemaPlayAnaBias: 25,
  anathemaEvoMissingBias: 25,
  anathemaFuelBias: 40,
  anathemaFuelNoEmb: 1,
  anathemaDearPlayBias: 60,
};

const RESULT_CN = { me: '胜', opponent: '负', draw: '平' };

async function runOne(label) {
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed: SEED, maxTurns: MAXT,
    deckMode: 'vsPool',
    opponentDecider: (st) => {
      // 对手用纯启发式 argmax（与生产探针同口径）
      const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
      return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
    },
    mulligan: null,
  });
  await env.observe();
  const rows = [];
  let result = 'unfinished';
  let finalTurn = 0;
  let anaPlayCombo = null;
  let anaPlayTurn = null;
  for (let i = 0; i < 6000; i += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;
    const turn = Number(st?.turn ?? 0);
    const isMe = st.activePlayer === 'me';
    let stepIdx = 0;
    let a = acts[0];
    if (isMe) {
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, opts);
      stepIdx = argmaxIndex(scores);
      a = actions[stepIdx] ?? { type: 'END_TURN' };
    } else {
      stepIdx = acts.findIndex((x) => x?.type === 'END_TURN' || x?.type === 'PASS' || x?.type === 'WAIT');
      if (stepIdx < 0) stepIdx = 0;
      a = acts[stepIdx];
    }
    const before = comboOf(st);
    const txt = describe(st, a);
    const res = await env.step([stepIdx]);
    await env.observe();
    const nst = env.stateAt[0];
    const after = comboOf(nst);
    const embs = embZone(nst).map((e) => String(e.name ?? e.cardName ?? e.id ?? '?'));
    if (isMe) {
      rows.push({ turn, txt, before, after, embs });
      if (a.type === 'PLAY_CARD' && Number((handOf(st)[Number(a.handIndex)] ?? {}).cardId ?? 0) === ANA) {
        if (anaPlayCombo == null) { anaPlayCombo = after; anaPlayTurn = turn; }
      }
      if (a.type === 'EVOLVE' && Number((boardOf(st, 'me')[Number(a.attackerIndex)] ?? {}).cardId ?? 0) === ANA) {
        if (anaPlayTurn == null) anaPlayTurn = turn;
      }
    }
    finalTurn = turn;
    const tr = res?.termReason?.[0];
    if (tr != null) { result = tr; break; }
  }
  console.log(`\n${'='.repeat(78)}\n【${label}】seed=${SEED}  deck=${MAIN} vs ${OPP}  结果=${RESULT_CN[result] ?? result}  终局T${finalTurn}`);
  const anaRows = rows.filter((r) => /安娜|安纳提玛|达斯特/.test(r.txt) || /★/.test(r.txt));
  console.log(`  安娜相关动作 ${anaRows.length} 条；首次打出安娜后 combo = ${anaPlayCombo ?? '未打出'}`);
  for (const r of anaRows) {
    console.log(`   T${r.turn} ${r.txt.padEnd(22)} 连击 ${r.before}→${r.after}${r.embs.length ? `  纹章[${r.embs.join(',')}]` : ''}`);
  }
  // 印出安娜所在回合的整回合上下文
  const tAna = anaPlayTurn;
  if (tAna != null) {
    console.log(`  --- T${tAna} 我方整回合 ---`);
    for (const r of rows.filter((x) => x.turn === tAna)) {
      console.log(`     ${r.txt.padEnd(22)} 连击 ${r.before}→${r.after}${r.embs.length ? `  纹章[${r.embs.join(',')}]` : ''}`);
    }
  }
  return { result, combos: rows.map((r) => r.txt + ':' + r.after) };
}

const anaCard = cards.cards.find((c) => Number(c.cardId ?? c.id) === ANA);
console.log('=== 卡表现状 ===');
console.log('  name:', anaCard?.nameChs || anaCard?.nameJa || anaCard?.name);
console.log('  text:', String(anaCard?.text ?? '').slice(0, 200));
console.log('  effects:', JSON.stringify(anaCard?.effects));

const base = await runOne('baseline（现状）');

// 运行时补上【入场曲】的「使自己的【连击】+1」
// op 形状与 10011120 ストレイビーストマン 一致（该卡提取正确）。
anaCard.effects ??= {};
anaCard.effects.onPlay ??= {};
anaCard.effects.onPlay.counter ??= [{ name: 'combo', amount: 1 }];
console.log('\n=== 已注入 effects.onPlay.counter = [{name:"combo",amount:1}] ===');
console.log('  effects:', JSON.stringify(anaCard.effects));

const patched = await runOne('patched（补上连击+1）');

console.log(`\n${'='.repeat(78)}\n结论：baseline 结果=${RESULT_CN[base.result] ?? base.result}  patched 结果=${RESULT_CN[patched.result] ?? patched.result}`);
console.log('若 patched 的「打出安娜」后 combo 比 baseline 大 1，即证明是卡表提取漏项、引擎机制本身可用。');
