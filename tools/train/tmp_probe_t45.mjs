// 决策点探针：复现 130 vs 10 的某一局，在指定回合打印我方全部候选动作与打分。
// 用法：node tools/train/tmp_probe_t45.mjs --seed 20307615 --turns 4,5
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
const OPP = Number(arg('opp-deck', 10));
const SEED = Number(arg('seed', 20307615));
const WANT = String(arg('turns', '4,5')).split(',').map(Number);
const MAXT = Number(arg('max-turns', 40));
const TOPN = Number(arg('top', 30));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_MODEL = loadPhiModel('data/phi-learned-d130-pw.json');
// 诊断用：按名字覆盖 V 系数（与 bench.mjs 的 --set-dims 同语义，m.a === raw.w）。
// 例：--set-dims x.oppBoardAtk=-1.8516,x.oppBoardHp=-1.8516
{
  const spec = String(arg('set-dims', '')).trim();
  if (spec && Array.isArray(PHI_MODEL.a)) {
    PHI_MODEL.a = PHI_MODEL.a.slice();
    const done = [];
    for (const one of spec.split(',')) {
      const eq = one.indexOf('=');
      if (eq < 0) continue;
      const name = one.slice(0, eq).trim();
      const val = Number(one.slice(eq + 1));
      const i = PHI_VECTOR_NAMES.indexOf(name);
      if (i < 0 || !Number.isFinite(val)) { done.push(`!!${one}`); continue; }
      done.push(`${name}:${PHI_MODEL.a[i].toFixed(4)}->${val}`);
      PHI_MODEL.a[i] = val;
    }
    console.log(`[V 表] 覆盖 ${done.join(' ')}`);
  }
}
const TUNE = { ...resolveActionTuning(deck) };
delete TUNE.evolveKeyCards;
const MIX_LAMBDA = Number(arg('mix-lambda', 3));
const ANA_CARDS = String(arg('anathema-cards', '')).split(',').map((s) => s.trim()).filter(Boolean);
const ANA_PLAY = Number(arg('ana-play', 0)) || 0;
const ANA_EVO = Number(arg('ana-evo', 0)) || 0;
if (ANA_CARDS.length) {
  TUNE.anathemaCards = ANA_CARDS;
  if (ANA_PLAY !== 0) TUNE.anathemaPlayAnaBias = ANA_PLAY;
  if (ANA_EVO !== 0) TUNE.anathemaEvoMissingBias = ANA_EVO;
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

const env = new VectorEnv({
  ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed: SEED,
  maxTurns: MAXT, deckMode: 'vsPool', opponentDecider: heurPick,
});
await env.observe();

const out = [];
const log = (s) => { out.push(s); console.log(s); };

function sideDump(st) {
  const me = st.me, op = st.opponent;
  const fmt = (s) => (s.board ?? []).map((u, i) => `[${i}]${u.name} ${u.attack}/${u.health}${u.evolved ? '✦' : ''}`).join('  ') || '空';
  return [
    `  我 hp${me.health} pp${me.resource}/${me.maxResource} ep${me.epRemaining} sep${me.sepRemaining} combo${me.counters?.combo ?? 0}`,
    `  我场 ${fmt(me)}`,
    `  我手 ${(me.hand ?? []).map((c, i) => `[${i}]${c.name}(${c.cost})`).join('  ') || '空'}`,
    `  敌 hp${op.health} 场 ${fmt(op)}`,
    `  我护符 ${(me.amulets ?? []).map((a) => a.name).join(',') || '无'}`,
  ].join('\n');
}

function descAct(st, a, acts) {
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

let over = null;
for (let n = 0; n < 4000; n += 1) {
  const st = env.stateAt[0];
  const acts = env.actions[0];
  if (!st || !Array.isArray(acts) || acts.length === 0) break;

  const turnNo = Number(st.turn) || 0;
  let ai = -1;
  if (st.activePlayer === 'me') {
    if (WANT.includes(turnNo)) {
      log(`\n########## T${turnNo} 我方决策点（共 ${acts.length} 个候选） ##########`);
      log(sideDump(st));
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
      const rows = actions.map((a, i) => ({ i, a, sc: scores[i] }));
      rows.sort((x, y) => y.sc - x.sc);
      log(`----- 打分 Top ${Math.min(TOPN, rows.length)} -----`);
      for (const r of rows.slice(0, TOPN)) {
        log(`  ${r.sc.toFixed(3).padStart(9)}  #${String(r.i).padStart(3)}  ${descAct(st, r.a)}`);
      }
      const picked = actions[argmaxIndex(scores)];
      log(`>>> 实际选中: ${descAct(st, picked)}`);
    }
    const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
    const picked = actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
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
  if (Number(st.turn) > Math.max(...WANT) + 3) break;
}
log(`\n结果: ${over ?? '未结束'}`);
