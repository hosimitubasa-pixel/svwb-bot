// 负局逐回合扫描：对指定 seed 的整局，把我方每个决策点压成一行，标记异常模式。
//
// 与 tmp_probe_t45.mjs 的区别：
//   · 那个只打印指定回合的**全部候选**（每次决策跑两遍 rollout，慢）；
//   · 这个是**全回合**、每点只跑一遍 rollout，只打 top1/top2 和诊断标记，用来找「哪一回合开始歪」。
//
// 诊断标记（都是「引擎能做得更好却没做」的可疑信号）：
//   TAIL   —— 选中 END_TURN 且还有剩余 PP 或可攻击随从 ⇒ 可能过早收手
//   TIGHT  —— top1 与 top2 分差 < TIGHT 阈值 ⇒ 该点近乎随机，任何打分偏差都会翻盘
//   FACE   —— 选中的是打脸，而敌场还有随从 ⇒ 配合血量对称口径检查是否该解场
//   LETHAL —— 存在斩杀候选却未选
//
// 用法：
//   node tools/train/tmp_scan_loss.mjs --opp-deck 57 --seeds 20402643,20426400
//   node tools/train/tmp_scan_loss.mjs --opp-deck 98 --seeds 20307615 --tight 4 --top 3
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
import { PHI_VECTOR_NAMES } from '../../src/decide/phi-vector.js';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : d;
};
const MAIN = Number(arg('deck', 130));
const OPP = Number(arg('opp-deck', 11));
const MAXT = Number(arg('max-turns', 40));
const TOPN = Math.max(1, Number(arg('top', 3)));
const TIGHT = Number(arg('tight', 3));
const MAX_STEPS = Number(arg('max-steps', 4000));
const SEEDS = String(arg('seeds', ''))
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_MODEL = loadPhiModel('data/phi-learned-d130-pw.json');
{
  const spec = String(arg('set-dims', '')).trim();
  if (spec && Array.isArray(PHI_MODEL.a)) {
    PHI_MODEL.a = PHI_MODEL.a.slice();
    for (const one of spec.split(',')) {
      const eq = one.indexOf('=');
      if (eq < 0) continue;
      const nmDim = one.slice(0, eq).trim();
      const val = Number(one.slice(eq + 1));
      const i = PHI_VECTOR_NAMES.indexOf(nmDim);
      if (i >= 0 && Number.isFinite(val)) PHI_MODEL.a[i] = val;
    }
  }
}
const TUNE = { ...resolveActionTuning(deck) };
delete TUNE.evolveKeyCards;
const MIX_LAMBDA = Number(arg('mix-lambda', 3));
// 透传 actionTuning 的 CLI 覆盖（与 bench 同名的常用几条）。
for (const [flag, key] of [
  ['anathema-fuel-bias', 'anathemaFuelBias'],
  ['anathema-fuel-no-emb', 'anathemaFuelNoEmb'],
  ['anathema-fuel-mode-strict', 'anathemaFuelModeStrict'],
  ['anathema-play-ana-bias', 'anathemaPlayAnaBias'],
  ['anathema-evo-missing-bias', 'anathemaEvoMissingBias'],
  ['moel-return-prefer-bias', 'moelReturnPreferBias'],
]) {
  const raw = arg(flag, undefined);
  if (raw !== undefined && Number.isFinite(Number(raw))) TUNE[key] = Number(raw);
}

const mixOpts = {
  keywords: KEYWORD_VALUE, weights: W, steps: 12, ...TUNE, keyCards: KC,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + MIX_LAMBDA * v;
  },
};
const heurPick = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const CARD_NAME = new Map();
for (const c of cards.cards ?? []) {
  const id = String(c?.cardId ?? c?.id ?? '');
  if (id) CARD_NAME.set(id, c.nameJa ?? c.name ?? id);
}
const nm = (id) => CARD_NAME.get(String(id)) ?? `#${id}`;

function descAct(st, a) {
  const me = st.me, op = st.opponent;
  if (!a) return '?';
  switch (a.type) {
    case 'END_TURN': return '结束回合';
    case 'PLAY_CARD': {
      const own = st.activePlayer === 'me' ? me.hand?.[a.handIndex]?.name : nm(a.cardId);
      let s = `打出 ${own}`;
      if (a.playMode) s += `(${a.playMode})`;
      if (Number.isFinite(Number(a.targetIndex))) {
        const t = a.targetZone === 'own' ? me.board?.[a.targetIndex] : op.board?.[a.targetIndex];
        s += ` → ${t?.name ?? '?'}`;
      }
      return s;
    }
    case 'ATTACK': {
      const sd = st.activePlayer === 'me' ? me : op;
      const od = st.activePlayer === 'me' ? op : me;
      const at = sd.board?.[a.attackerIndex]?.name ?? '?';
      if (a.targetKind === 'LEADER') return `${at} → 主战者`;
      return `${at} → ${od.board?.[a.targetIndex]?.name ?? '?'}`;
    }
    case 'EVOLVE': {
      const sd = st.activePlayer === 'me' ? me : op;
      return `${a.mode === 'super' ? '超进化' : '进化'} ${sd.board?.[a.attackerIndex]?.name ?? '?'}`;
    }
    case 'ACTIVATE': return `启动 ${me.amulets?.[a.amuletIndex]?.name ?? '?'}`;
    default: return a.type;
  }
}

async function runOne(SEED) {
  const lines = [];
  const log = (s) => { lines.push(s); };
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed: SEED,
    maxTurns: MAXT, deckMode: 'vsPool', opponentDecider: heurPick,
  });
  await env.observe();
  let over = null;
  let nDec = 0;
  const flags = { TAIL: 0, TIGHT: 0, FACE: 0, LETHAL: 0 };

  for (let n = 0; n < MAX_STEPS; n += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;

    let ai = -1;
    if (st.activePlayer === 'me') {
      nDec += 1;
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
      const picked = actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
      const rows = actions.map((a, i) => ({ a, sc: scores[i] }));
      rows.sort((x, y) => y.sc - x.sc);
      const t1 = rows[0], t2 = rows[1];
      const gap = t2 ? t1.sc - t2.sc : Infinity;

      // ---- 诊断 ----
      const me = st.me, op = st.opponent;
      const myBoard = me.board ?? [];
      const canAtk = myBoard.filter((u) => u.canAttack && !u.hasAttackedThisTurn).length;
      const marks = [];
      if (picked.type === 'END_TURN') {
        const ppLeft = Number(me.resource) || 0;
        const handPlayable = (me.hand ?? []).filter((c) => (Number(c.cost) || 0) <= ppLeft).length;
        if (ppLeft > 0 || canAtk > 0) {
          marks.push(`TAIL(pp${ppLeft} 可攻${canAtk} 可打${handPlayable})`);
          flags.TAIL += 1;
        }
      }
      if (gap < TIGHT) { marks.push(`TIGHT(Δ${gap.toFixed(2)})`); flags.TIGHT += 1; }
      const lethal = rows.find((r) => Math.abs(r.sc) >= 1000);
      if (lethal && Math.abs(t1.sc) < 1000) { marks.push('LETHAL-MISS'); flags.LETHAL += 1; }
      if (picked.type === 'ATTACK' && picked.targetKind === 'LEADER' && (op.board ?? []).length > 0) {
        marks.push(`FACE(敌场${op.board.length})`);
        flags.FACE += 1;
      }

      const boardStr = myBoard.map((u) => `${u.name}${u.attack}/${u.health}${u.evolved ? '✦' : ''}`).join(',') || '空';
      const oppStr = (op.board ?? []).map((u) => `${u.name}${u.attack}/${u.health}${u.evolved ? '✦' : ''}`).join(',') || '空';
      const handStr = (me.hand ?? []).map((c) => `${c.name}(${c.cost})`).join(',') || '空';
      const top = rows.slice(0, TOPN).map((r) => `${r.sc.toFixed(2)}:${descAct(st, r.a)}`).join(' | ');
      log(
        `T${String(st.turn).padStart(2)}#${String(nDec).padStart(2)}`
        + ` 我hp${String(me.health).padStart(2)} pp${me.resource}/${me.maxResource} ep${me.epRemaining} sep${me.sepRemaining} c${me.counters?.combo ?? 0}`
        + ` | 我场 ${boardStr}`
        + ` | 敌hp${String(op.health).padStart(2)} 场 ${oppStr}`
        + ` | 手 ${handStr}`
        + `\n        cand${String(acts.length).padStart(2)} >> ${descAct(st, picked)}   [${top}]${marks.length ? '  <<< ' + marks.join(' ') : ''}`,
      );

      ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
      if (ai < 0) ai = acts.findIndex((x) => x?.type === 'END_TURN');
      if (ai < 0) ai = acts.length - 1;
    } else {
      ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(heurPick(st)));
      if (ai < 0) ai = acts.findIndex((x) => x?.type === 'END_TURN');
      if (ai < 0) ai = acts.length - 1;
    }

    const r = await env.step([ai]);
    over = r?.termReason?.[0] ?? null;
    if (over) break;
    await env.observe();
  }
  const st = env.stateAt[0];
  const tail = `结果 ${over ?? '未结束'}  决策 ${nDec} 次  我hp${st?.me?.health ?? '?'} 敌hp${st?.opponent?.health ?? '?'}`
    + `  标记 TAIL=${flags.TAIL} TIGHT=${flags.TIGHT} FACE=${flags.FACE} LETHAL=${flags.LETHAL}`;
  return { lines, tail };
}

for (const s of SEEDS) {
  const { lines, tail } = await runOne(s);
  console.log(`\n================ seed ${s}  (130 vs ${OPP}) ================`);
  for (const l of lines) console.log(l);
  console.log(tail);
}
