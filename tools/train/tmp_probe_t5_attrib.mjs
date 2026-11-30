// T5 决策归因探针：复现指定 seed 的某一回合，把 argmax 与「用户设想的线」逐项拆开评分。
//
// 用法（复现「不换牌 · 局 #6」的 T5）：
//   node tools/train/tmp_probe_t5_attrib.mjs --game 6 --turn 5
//
// 只回答一个问题：当前 argmax 之所以压过另一个候选，差在哪个评分项上。
// 评分链路（src/decide/rollout.js）：
//   next = applyActionLocally(state, action)
//   leaf = rolloutTo(next, ruleset, opts).state     // 12 步贪心续打
//   sc   = ensembleValue(leaf) − opponentSwing(leaf).gain × threatWeight
//          + 各 anathema* bias
// ensembleValue 在给了 valueFn 时直接接管 = positionValue(leaf) + learnedPhiValue(leaf)。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { argmaxIndex, scoreCandidates, opponentSwing } from '../../src/decide/search.js';
import { scoreCandidatesRollout, rolloutTo, ROLLOUT } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import {
  learnedPhiValue, phiLearnedScore, PHI_LEARNED_TERMINAL, loadPhiModel, describePhiModel,
} from '../../src/decide/phi-learned.js';
import { phiVector, PHI_VECTOR_NAMES } from '../../src/decide/phi-vector.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};

const MAIN = Number(arg('deck', 130));
const OPP = Number(arg('opp-deck', 11));
const GAME = Number(arg('game', 6));
const BASE = Number(arg('seed', 20260301));
const WANT_TURN = Number(arg('turn', 5));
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

const NAME = new Map();
for (const c of cards.cards) {
  NAME.set(Number(c.cardId ?? c.id), {
    name: c.nameChs || c.name || String(c.cardId),
    cost: Number(c.cost ?? 99),
    atk: Number(c.attack ?? c.atk ?? 0),
    hp: Number(c.life ?? c.hp ?? 0),
  });
}
const rawId = (c) => Number(c?.cardId ?? c?.id);
const nameOf = (c) => NAME.get(rawId(c))?.name ?? `#${rawId(c)}`;
const handOf = (st) => (Array.isArray(st?.me?.hand) ? st.me.hand : []);
const boardOf = (st, side) => {
  const s = side === 'me' ? st?.me : (st?.opponent ?? st?.opp ?? st?.foe);
  return Array.isArray(s?.board) ? s.board : [];
};
const stat = (c) => {
  const i = NAME.get(rawId(c));
  const a = Number(c?.attack ?? c?.atk ?? i?.atk ?? 0);
  const h = Number(c?.health ?? c?.life ?? i?.hp ?? 0);
  const ev = c?.superEvolved ? '超进化' : (c?.evolved ? '已进化' : '');
  return `${nameOf(c)}(${Number(c?.cost ?? i?.cost ?? 0)}费 ${a}/${h}${ev ? ' ' + ev : ''})`;
};
const listStr = (arr) => (arr.length ? arr.map(stat).join('  ') : '（空）');
const turnOf = (st) => Number(st?.turn ?? st?.turnCount ?? 0);
const hpStr = (st) => `${Number(st?.me?.health ?? 0)} vs ${Number((st?.opponent ?? st?.opp ?? st?.foe)?.health ?? 0)}`;

const handAt = (st, i) => (handOf(st)[i] ? stat(handOf(st)[i]) : `手#${i}`);
const boardAt = (st, i) => (boardOf(st, 'me')[i] ? stat(boardOf(st, 'me')[i]) : `场#${i}`);
const amuletAt = (st, i) => {
  const a = Array.isArray(st?.me?.amulets) ? st.me.amulets : [];
  return a[i] ? stat(a[i]) : `符#${i}`;
};
const describe = (st, a) => {
  if (!a) return '?';
  switch (a.type) {
    case 'PLAY_CARD': return `打出 ${handAt(st, a.handIndex)}`;
    case 'FUSION': return `融合 ${handAt(st, a.handIndex)} ← ${handAt(st, a.materialIndex)}`;
    case 'ACTIVATE': return `启动护符 ${amuletAt(st, a.amuletIndex)}`;
    case 'ATTACK': {
      const b = boardOf(st, 'opp');
      const tgt = a.targetKind === 'LEADER' ? '敌方主战者' : (b[a.targetIndex] ? stat(b[a.targetIndex]) : `敌#${a.targetIndex}`);
      return `攻击 ${boardAt(st, a.attackerIndex)} → ${tgt}`;
    }
    case 'EVOLVE': return `${a.mode === 'super' ? '超进化' : '进化'} ${boardAt(st, a.attackerIndex)}`;
    case 'END_TURN': case 'PASS': case 'WAIT': return '结束回合';
    default: return String(a.type);
  }
};

const mixOpts = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: 12,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + v;
  },
  anathemaCards: [ANA],
  anathemaMaxTrig: Number(arg('max-trig', 3)),
  anathemaPlayAnaBias: Number(arg('play-ana-bias', 25)),
  anathemaEvoMissingBias: Number(arg('evo-missing-bias', 25)),
  anathemaFuelBias: Number(arg('fuel-bias', 40)),
  anathemaFuelNoEmb: Number(arg('fuel-no-emb', 1)),
  anathemaDearPlayBias: Number(arg('dear-play-bias', 60)),
};

const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const seed = (BASE + GAME * 7919 + OPP * 104729) >>> 0;
console.log(`复现 deck${MAIN} vs deck${OPP} · 局 #${GAME} · seed=${seed} · 目标 T${WANT_TURN}`);

const env = new VectorEnv({
  ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: 40,
  deckMode: 'vsPool', opponentDecider: heurDecide, mulligan: null,
});
await env.observe();

let target = null;
let history = [];
for (let steps = 0; steps < 6000; steps += 1) {
  const st = env.stateAt[0];
  const acts = env.actions[0];
  if (!st || !Array.isArray(acts) || acts.length === 0) break;
  const mine = st.activePlayer === 'me';
  if (mine && turnOf(st) === WANT_TURN) {
    target = st;
    break;
  }
  // 沿本探针的策略走前几回合，保持与 probe_ana_log 同一路径
  if (mine) {
    const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
    const idx = argmaxIndex(scores);
    history.push(`T${turnOf(st)} ▶ ${describe(st, actions[idx])}`);
    const res = await env.step([idx]);
    await env.observe();
    if (res.termReason?.[0] != null) break;
  } else {
    const idx = acts.findIndex((a) => a?.type === 'END_TURN' || a?.type === 'PASS' || a?.type === 'WAIT');
    history.push(`T${turnOf(st)} 〔对手回合〕`);
    const res = await env.step([idx >= 0 ? idx : 0]);
    await env.observe();
    if (res.termReason?.[0] != null) break;
  }
}

if (!target) {
  console.log(`没走到 T${WANT_TURN} 我方回合（对局提前结束）。历史：`);
  console.log(history.join('\n'));
  process.exit(0);
}

console.log('');
console.log('══════════ 目标局面 ══════════');
console.log(`T${turnOf(target)} 我方   HP ${hpStr(target)}   PP ${Number(target?.me?.pp ?? target?.me?.resource ?? 0)}/${Number(target?.me?.maxResource ?? 0)}`);
console.log(`  我手牌(${handOf(target).length}): ${listStr(handOf(target))}`);
console.log(`  我场面: ${listStr(boardOf(target, 'me'))}`);
console.log(`  敌场面: ${listStr(boardOf(target, 'opp'))}`);
console.log(`  EP ${Number(target?.me?.epRemaining ?? 0)}  SEP ${Number(target?.me?.sepRemaining ?? 0)}  combo ${Number(target?.me?.counters?.combo ?? 0)}`);
console.log('  到达路径：');
for (const h of history) console.log(`    ${h}`);

console.log('');
console.log(`Φ 模型：${PHI_PATH}`);
console.log(`  ${describePhiModel(PHI_MODEL)}`);

const threatWeight = Number(ROLLOUT.threatWeight);
const lethal = Number(ROLLOUT.lethal);

const { actions, scores, nexts } = scoreCandidatesRollout(target, ruleset, mixOpts);
const rows = [];
for (let i = 0; i < actions.length; i += 1) {
  const a = actions[i];
  const nx = nexts[i];
  let leaf = nx;
  let leafSteps = 0;
  try {
    const rolled = rolloutTo(nx, ruleset, mixOpts);
    leaf = rolled.state;
    leafSteps = rolled.steps;
  } catch { /* 保持 nx */ }
  const vec = phiVector(leaf, { weights: W, keyCards: KC });
  const tIdx = PHI_VECTOR_NAMES.indexOf('x.terminal');
  const terminal = tIdx >= 0 ? vec[tIdx] : 0;
  const vPos = positionValue(leaf, { weights: W, keywords: KEYWORD_VALUE });
  const vLearn = terminal !== 0 ? 0 : phiLearnedScore(vec, PHI_MODEL);
  const valueFn = Math.abs(learnedPhiValue(leaf, { weights: W, keyCards: KC }, PHI_MODEL)) >= PHI_LEARNED_TERMINAL
    ? learnedPhiValue(leaf, { weights: W, keyCards: KC }, PHI_MODEL)
    : vPos + vLearn;
  const sw = opponentSwing(leaf);
  const pen = Math.abs(valueFn) < lethal ? sw.gain * threatWeight : 0;
  const core = valueFn - pen;
  rows.push({
    i, a, desc: describe(target, a), score: scores[i], valueFn, vPos, vLearn, pen, core,
    bias: scores[i] - core, steps: leafSteps, vec, leaf, sw,
  });
}
rows.sort((x, y) => y.score - x.score);

const f = (x) => (Math.abs(x) >= lethal ? (x > 0 ? '+LETHAL' : '-LETHAL') : x.toFixed(3));
console.log('');
console.log('══════════ 候选评分（按总分降序）══════════');
console.log('排名  动作                                         总分       valueFn   pos基础   Φ(V)    敌反击罚   残差(bias) 步  原始动作/落点');
for (const r of rows) {
  const raw = JSON.stringify(r.a);
  const after = `→我场[${boardOf(r.leaf, 'me').map(nameOf).join(',') || '空'}] 敌场[${boardOf(r.leaf, 'opp').map(nameOf).join(',') || '空'}]`;
  console.log(`${String(rows.indexOf(r) + 1).padStart(3)}  ${r.desc.padEnd(44)}${f(r.score).padStart(9)}${f(r.valueFn).padStart(10)}${r.vPos.toFixed(2).padStart(9)}${r.vLearn.toFixed(2).padStart(9)}${(-r.pen).toFixed(2).padStart(10)}${r.bias.toFixed(2).padStart(11)}${String(r.steps).padStart(4)}  ${raw} ${after}`);
}

const best = rows[0];
console.log('');
console.log(`▶ argmax = ${best.desc}（总分 ${f(best.score)}）`);

// 找出「打出安娜提玛」「打出魅禄」两个候选做逐维 Φ 对照
const anaRow = rows.find((r) => r.a?.type === 'PLAY_CARD'
  && rawId(handOf(target)[Number(r.a.handIndex)]) === ANA);
const other = rows.filter((r) => r !== anaRow).slice(0, 3);

const perfDim = (ra, rb) => {
  const out = [];
  const names = PHI_VECTOR_NAMES;
  for (let d = 0; d < names.length; d += 1) {
    const da = (ra?.vec?.[d] ?? 0) - (rb?.vec?.[d] ?? 0);
    if (Math.abs(da) < 1e-9) continue;
    const w = PHI_MODEL?.kind === 'mlp' ? null : PHI_MODEL?.a?.[d];
    out.push({ name: names[d], dv: da, w, contrib: w != null ? w * da : null });
  }
  out.sort((x, y) => Math.abs(y.contrib ?? y.dv) - Math.abs(x.contrib ?? x.dv));
  return out;
};

if (anaRow) {
  console.log('');
  console.log(`══════════ 「${anaRow.desc}」 vs 各高分支的 Φ 逐维差 ══════════`);
  for (const r of other) {
    const diffs = perfDim(anaRow, r);
    const netPhi = diffs.reduce((s, d) => s + (d.contrib ?? 0), 0);
    console.log('');
    console.log(`  [安娜] − [${r.desc}]   总分差 ${(anaRow.score - r.score).toFixed(2)}   Φ总分差 ${(anaRow.vLearn - r.vLearn).toFixed(2)}（逐维合计 ${netPhi.toFixed(2)}）   pos差 ${(anaRow.vPos - r.vPos).toFixed(2)}   反击罚差 ${(-anaRow.pen + r.pen).toFixed(2)}   bias差 ${(anaRow.bias - r.bias).toFixed(2)}`);
    for (const d of diffs.slice(0, 10)) {
      console.log(`      ${d.name.padEnd(26)} Δx=${String(d.dv.toFixed(3)).padStart(9)}  a=${String(d.w == null ? '-' : d.w.toFixed(3)).padStart(8)}  贡献差 ${String((d.contrib ?? 0).toFixed(3)).padStart(9)}`);
    }
    console.log(`      — 安娜侧落点: 我场 ${listStr(boardOf(anaRow.leaf, 'me'))} / 敌场 ${listStr(boardOf(anaRow.leaf, 'opp'))} / HP ${hpStr(anaRow.leaf)}`);
    console.log(`      — 对照侧落点: 我场 ${listStr(boardOf(r.leaf, 'me'))} / 敌场 ${listStr(boardOf(r.leaf, 'opp'))} / HP ${hpStr(r.leaf)}`);
  }
} else {
  console.log('');
  console.log('（该局面手牌里没有安娜提玛，跳过逐维对照）');
}

// ── 固定同一 T5 局面，只换 bias 做敏感性扫描 ──────────────────────────────
// 前面的 --fuel-bias 会改变前几回合路径、连局面都不同，所以必须先把 target 冻结，
// 再对同一个 state 重算评分，才能回答「是哪个评分项决定了这个候选」。
const SWEEP = [
  ['生产配置 fuel=40 playAna=25', {}],
  ['fuel=0（关掉燃料偏置）', { fuelBias: 0 }],
  ['fuel=0 + playAna=0（只剩 Φ+pos）', { fuelBias: 0, playAnaBias: 0 }],
  ['fuel=40 + playAna=80（把安娜抬到同档）', { playAnaBias: 80 }],
  ['fuel=40 + playAna=105（越过魅禄的 80）', { playAnaBias: 105 }],
];
console.log('');
console.log('══════════ 同一局面的 bias 敏感性扫描 ══════════');
for (const [label, over] of SWEEP) {
  const o = { ...mixOpts };
  if (over.fuelBias != null) o.anathemaFuelBias = over.fuelBias;
  if (over.playAnaBias != null) o.anathemaPlayAnaBias = over.playAnaBias;
  const r = scoreCandidatesRollout(target, ruleset, o);
  const idx = argmaxIndex(r.scores);
  const top = Array.from(r.scores)
    .map((s, i) => ({ s, d: describe(target, r.actions[i]) }))
    .sort((x, y) => y.s - x.s)
    .slice(0, 3);
  console.log(`  ${label}`);
  console.log(`    argmax = ${describe(target, r.actions[idx])}  (${r.scores[idx].toFixed(2)})`);
  for (const t of top) console.log(`      ${t.s.toFixed(2).padStart(9)}  ${t.d}`);
}
