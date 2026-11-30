// 单回合决策点探针：复现某一局，把指定回合里**我方每一个决策点的全部候选动作分数**
// 打印出来（降序），用来回答「它为什么选了这一手」。
//
// 与 tmp_replay.mjs / bench.mjs 口径完全一致（同一 mixOpts / V 表 / actionTuning），
// 否则看到的分不是线上真正用来决策的分。
//
// 用法：
//   node tools/train/tmp_probe_turn.mjs --deck 142 --opp-deck 39 --seed 20260101 --turn 3,5,7
//   node tools/train/tmp_probe_turn.mjs --deck 142 --opp-deck 39 --seed 20260101 --turn 3 --top 20 --mix-lambda 1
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
const argsAll = (name) => {
  const out = [];
  for (let i = 0; i < process.argv.length; i += 1) {
    if (process.argv[i] === `--${name}` && process.argv[i + 1] != null) out.push(process.argv[i + 1]);
  }
  return out;
};

const MAIN = Number(arg('deck', 142));
const OPP = Number(arg('opp-deck', 39));
const SEED = Number(arg('seed', 20260101));
const TOP = Number(arg('top', 14));
const MAXT = Number(arg('max-turns', 40));
const MAX_STEPS = Number(arg('max-steps', 4000));
// `--turn` 可重复，也接受逗号分隔
const TURNS = new Set(
  argsAll('turn').flatMap((s) => String(s).split(',')).map((s) => Number(s.trim())).filter((n) => Number.isFinite(n)),
);
if (TURNS.size === 0) TURNS.add(3);

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_JSON = String(arg('phi-model', 'data/phi-learned-d11-blend-pw.json'));
const PHI_MODEL = loadPhiModel(PHI_JSON);
const TUNE = { ...resolveActionTuning(deck) };
// 命令行旋钮覆盖（可重复，逗号分隔）：--tune threatTargetBias=3,mustClearBias=20
// 用来在同一局面上逐剂量验证候选排序是否真的翻转，不必改 deck JSON。
for (const spec of argsAll('tune').flatMap((s) => String(s).split(','))) {
  const m = /^([A-Za-z0-9_]+)=(-?[0-9.]+)$/.exec(String(spec).trim());
  if (m) TUNE[m[1]] = Number(m[2]);
}
const MIX_LAMBDA = Number(arg('mix-lambda', 1));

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
const heurOpts = { keywords: KEYWORD_VALUE };
const heurPick = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', heurOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const myScored = (st) => scoreCandidatesRollout(st, ruleset, mixOpts);
const myPick = (st) => {
  const { actions, scores } = myScored(st);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

// ---- 精简动作描述（只求认得出是哪一手）----
const uName = (side, i) => {
  const b = Array.isArray(side) ? side[Number(i)] : null;
  if (!b) return `#${i}`;
  return `${b.name ?? b.cardId} ${b.attack}/${b.health}${b.evolved ? '*' : ''}${(b.grants ?? []).includes('barrier') ? '[屏]' : ''}`;
};
const describe = (st, act) => {
  if (!act) return '（无）';
  switch (act.type) {
    case 'END_TURN': return '结束回合';
    case 'PLAY_CARD': {
      const c = st?.me?.hand?.[Number(act.handIndex)];
      let s = `打出「${c?.name ?? `#${act.handIndex}`}」(${c?.cost ?? '?'}费)`;
      if (act.playMode) s += `【${act.playMode}】`;
      if (Number.isFinite(Number(act.targetIndex))) {
        if (String(act.targetZone ?? '') === 'own') s += ` → 我方 ${uName(st?.me?.board, act.targetIndex)}`;
        else {
          const t = st?.opponent?.board?.[Number(act.targetIndex)];
          if (t) s += ` → 敌方 ${uName(st?.opponent?.board, act.targetIndex)}`;
          else if (Number.isInteger(act.targetHandIndex)) s += ` → 手牌#${act.targetHandIndex}`;
          else s += ` → 目标#${act.targetIndex}`;
        }
      }
      if (Number.isInteger(act.targetHandIndex) && !Number.isFinite(Number(act.targetIndex))) {
        s += ` → 手牌#${act.targetHandIndex}`;
      }
      return s;
    }
    case 'ATTACK':
      return act.targetKind === 'LEADER'
        ? `「${uName(st?.me?.board, act.attackerIndex)}」打脸`
        : `「${uName(st?.me?.board, act.attackerIndex)}」打「${uName(st?.opponent?.board, act.targetIndex)}」`;
    case 'EVOLVE':
      return `${act.mode === 'super' ? '超进化' : '进化'}「${uName(st?.me?.board, act.attackerIndex)}」`;
    case 'ACTIVATE':
      return `启动护符#${act.amuletIndex}`;
    default: return `${act.type} ${JSON.stringify(act).slice(0, 80)}`;
  }
};

const env = new VectorEnv({
  ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed: SEED,
  maxTurns: MAXT, deckMode: 'vsPool', opponentDecider: heurPick,
});
await env.observe();

console.log(`deck ${MAIN} (${deck.name}) vs ${OPP} (${oppDeck.name})  seed ${SEED}`);
console.log(`phi ${PHI_JSON}  lambda ${MIX_LAMBDA}  steps 12  目标回合 ${[...TURNS].join(',')}`);
console.log('');

let over = null;
let stepNo = 0;
for (let n = 0; n < MAX_STEPS; n += 1) {
  const st = env.stateAt[0];
  const acts = env.actions[0];
  if (!st || !Array.isArray(acts) || acts.length === 0) break;
  const isMe = st.activePlayer === 'me';
  const turn = Number(st.turn) || 0;

  if (isMe && TURNS.has(turn)) {
    const { actions: cand, scores } = myScored(st);
    const best = argmaxIndex(scores);
    const order = cand.map((_, i) => i).sort((a, b) => scores[b] - scores[a]);
    console.log(`── T${turn} 决策点 #${stepNo}  pp ${st.me?.resource}/${st.me?.maxResource}  combo ${st.me?.counters?.combo ?? 0}  sep ${st.me?.sepRemaining}  hp ${st.me?.health}  候选 ${cand.length} ──`);
    console.log(`   我方场: ${(st.me?.board ?? []).map((u, i) => `${i}:${uName(st.me.board, i)}`).join('  ') || '空'}`);
    console.log(`   敌方场: ${(st.opponent?.board ?? []).map((u, i) => `${i}:${uName(st.opponent.board, i)}`).join('  ') || '空'}`);
    if (process.env.DBG_RESOLVE === '1') {
      const { threatOfFoe, reachDamageUpperBound } = await import('../../src/decide/rollout.js');
      const rows = (st.opponent?.board ?? []).map((u, i) => `#${i} hp=${u?.health} th=${threatOfFoe(st, i)} reach=${reachDamageUpperBound(st, i)}`);
      console.log(`   [resolve] ${rows.join('  ')}`);
      const { effectsOf } = await import('../../src/core/effects.js');
      const hand = st.me?.hand ?? [];
      const hd = hand.slice(0, 8).map((c) => {
        let fx;
        try { fx = effectsOf(c); } catch { fx = undefined; }
        return `${c?.name ?? c?.cardId}(cost=${c?.cost},atk=${c?.atk},buff=${JSON.stringify(fx?.onPlay?.buff ?? null)})`;
      });
      console.log(`   [hand] res=${st.me?.resource} ${hd.join(' ')}`);
      console.log(`   [keys] ${JSON.stringify(Object.keys(hand[0] ?? {}))}`);
    }
    for (const i of order.slice(0, TOP)) {
      const mark = i === best ? '<<< 选中' : '';
      console.log(`   ${scores[i].toFixed(2).padStart(10)}  ${describe(st, cand[i])} ${mark}`);
    }
    console.log('');
  }

  // 用与线上一致的策略推进
  let ai = -1;
  if (isMe) {
    const picked = myPick(st);
    ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
  } else {
    const picked = heurPick(st);
    ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
  }
  if (ai < 0) ai = acts.findIndex((x) => x?.type === 'END_TURN');
  if (ai < 0) ai = acts.length - 1;

  const turnOf = turn;
  const sres = await env.step([ai]);
  over = sres?.termReason?.[0] ?? null;
  if (over) {
    console.log(`终局 T${turnOf}  结果 ${over}  termInfo ${JSON.stringify(sres?.termInfo?.[0] ?? null)}`);
    break;
  }
  await env.observe();
  stepNo += 1;
}
if (!over) console.log(`未终局（步数上限 ${MAX_STEPS}）`);
