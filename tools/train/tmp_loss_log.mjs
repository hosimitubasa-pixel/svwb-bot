// 输局回放：deck 63（部署口径 r12mix1）vs 指定对手卡组（heur），把输掉的对局逐步打印。
// 目的：看「对梦魇/龙只赢 3~11%」到底输在哪一步。
//
// 口径与 bench 一致：
//   我方 = r12mix1（rollout 12 步，叶值 Φ + 1·V(PhiVec)）
//   对手 = heur（scoreCandidates 的 heuristic 分支 + KEYWORD_VALUE，即 bench 的 --opp heur）
import { writeFileSync } from 'node:fs';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout, rolloutTo } from '../../src/decide/rollout.js';
import { applyActionLocally } from '../../src/core/legality.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards, resolveActionTuning } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, loadPhiModel, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 63));
const OPP = Number(arg('opp-deck', 0));
const GAMES = Number(arg('games', 6));
const BASE = Number(arg('seed', 20260101));
const MAXT = Number(arg('max-turns', 40));
const MY = String(arg('decider', 'mix1')); // mix1 | heur
// 对手策略：heur（bench 的 --opp heur）| mix1（我方同口径，白盒镜像）。
// 镜像输局才是「同套牌同强度」下能归因到具体决策的场景。
const OPP_MODE = String(arg('opp-mode', 'heur'));
const ALL = arg('all', '') === '1';
// --debug 1：只在选 END_TURN 时打印候选分数（原行为）
// --debug 2：每步都打印候选分数（查决策失误用）
const DEBUGV = arg('debug', '');
const DEBUG = DEBUGV === '1' || DEBUGV === '2';
const DEBUG_ALL = DEBUGV === '2';
// --plain 1：干净对局流。不打印候选、不打印分数、动作一律用卡牌名称。
const PLAIN = arg('plain', '') === '1';
const OUT = String(arg('out', ''));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
// `--opp-tol pre,after,count`：敌方小随从容忍（heuristic.js 的 VALUE.oppTolerate*）。
// 不给 ⇒ 0,0,0 ⇒ 与历史口径逐位一致。给 `2,1,1` 就是 bench 的 r12mixT211。
const TOL_RAW = String(arg('opp-tol', '')).trim();
if (TOL_RAW) {
  const [t1, t2, t3] = TOL_RAW.split(',').map((s) => Number(s) || 0);
  W.oppTolerateAtk = t1 || 0;
  W.oppTolerateAtkAfter = t2 || 0;
  W.oppTolerateCountAfter = t3 || 0;
}

// 动作对象常常只带 cardId（如 ACTIVATE:90031210），日志里要换成卡名。
const NAME_BY_ID = new Map();
for (const c of (cards.cards ?? [])) {
  if (c?.id != null) NAME_BY_ID.set(String(c.id), c.name ?? String(c.id));
}
const cardName = (id) => NAME_BY_ID.get(String(id)) ?? String(id);

const heurOpts = { keywords: KEYWORD_VALUE };
const MIX_LAMBDA = Number(arg('mix-lambda', 1));
const IDLE_PENALTY = Number(arg('idle-penalty', 0)) || 0;
// V 表：**必须显式给**，否则 learnedPhiValue 不传模型时会静默回落到 deck 63 的表。
// （这正是之前「16.23% keyCards 那簇」被判无效的原因。）
const PHI_MODEL_PATH = String(arg('phi-model', '') || '');
const PHI_MODEL = PHI_MODEL_PATH ? loadPhiModel(PHI_MODEL_PATH) : null;
// 卡组自带的动作层旋钮：bench 是靠 `for (const [k,v] of Object.entries(tune)) opts[k]=v`
// 铺进 rollout opts 的，这里照样铺，否则 SEP 白名单/加分在回放里是失效的。
const DECK_TUNING = resolveActionTuning(deck);
// `evolveKeyCards` 是卡组里的字段名，rollout 读的是 `opts.keyCards`（bench L949 做同样的搬运）。
// 不搬运 ⇒ 白名单在回放里是死的，SEP 落点会和 bench 不一致。
const TUNE = { ...DECK_TUNING };
const TUNE_KEY_CARDS = Array.isArray(TUNE.evolveKeyCards) && TUNE.evolveKeyCards.length ? TUNE.evolveKeyCards : null;
delete TUNE.evolveKeyCards;
const mixOpts = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: 12,
  ...(deck?.phiEndTurnNoApply === true ? { endTurnNoApply: true } : {}),
  ...(IDLE_PENALTY > 0 ? { idlePenalty: IDLE_PENALTY } : {}),
  ...(TUNE_KEY_CARDS ? { keyCards: TUNE_KEY_CARDS } : {}),
  ...TUNE,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + MIX_LAMBDA * v;
  },
};

// 诊断用：对手每步的候选与分数。对手 decider 拿到的是 viewer='opponent' 的投影，
// 所以这里的 st.me 就是对手自己（含它自己的手牌）——正是复盘要看的视角。
// 只旁观，不改决策：分数与 argmax 和原实现完全一致。
const oppTrace = [];
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', heurOpts);
  const pick = argmaxIndex(scores);
  try {
    if (PLAIN) {
      oppTrace.push(`        [敌] ${nm(actions[pick])}`);
      return actions[pick] ?? { type: 'END_TURN' };
    }
    const ord = Array.from(scores.keys()).sort((x, y) => scores[y] - scores[x]).slice(0, 6);
    oppTrace.push(`        [敌择] t${st.turn} PP${st.me.resource}/${st.me.maxResource}`
      + ` 敌HP${st.me.health} 我HP${st.opponent.health} 敌手[${handStr(st.me.hand)}] 敌场[${boardStr(st.me.board)}]`
      + ` 候选${actions.length} → ${nm(actions[pick])}`
      + `  [分] ${ord.map((j) => `${nm(actions[j])}=${scores[j].toFixed(1)}`).join('  ')}`);
  } catch { /* 诊断失败不影响对局 */ }
  return actions[pick] ?? { type: 'END_TURN' };
};
const mixDecide = (st) => {
  const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const oppDecide = OPP_MODE === 'heur' ? heurDecide : mixDecide;
// 诊断用：把「本步的候选与分数」留在外面，供 --debug 1 打印。
// 空过（PP 满、手牌多、场面空却选 END_TURN）只有在看到分数时才能定位是
// 「没得打」还是「打分偏好空场」。
const DBG = { acts: null, scores: null, st: null };
const LEAF_TURN = Number(arg('leaf-turn', 0)) || 0;
const myDecide = MY === 'heur'
  ? heurDecide
  : (st) => {
    const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
    DBG.acts = actions;
    DBG.scores = scores;
    DBG.st = st;
    return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
  };

const nm = (x) => {
  if (!x) return '?';
  const t = x.type ?? '?';
  if (t === 'END_TURN') return '结束回合';
  // 名称优先：动作对象自带的 name，退化到 cardId 查表（ACTIVATE/EVOLVE 只带 cardId）。
  const label = x.name ?? (x.cardId != null ? cardName(x.cardId) : '');
  const tgt = x.targetUid != null ? ` -> u${x.targetUid}` : (x.target != null ? ` ->${JSON.stringify(x.target)}` : '');
  if (PLAIN) return label ? `${t} ${label}${tgt}` : `${t}${tgt}`;
  const who = x.name ? `(${x.name})` : (x.cardId != null ? `:${x.cardId}` : '');
  return `${t}${who}${x.targetUid != null ? `->u${x.targetUid}` : (x.target != null ? `->${JSON.stringify(x.target)}` : '')}`;
};
const unitStr = (u) => {
  const a = u.atk ?? u.attack ?? '?';
  const h = u.hp ?? u.health ?? '?';
  return `${u.name ?? u.cardId}(${a}/${h})`;
};
const boardStr = (b) => (Array.isArray(b) && b.length ? b.map(unitStr).join(' ') : '-');
const handStr = (h) => (Array.isArray(h) && h.length
  ? h.map((c) => `${c.name ?? c.cardId}${c.cost != null ? `(${c.cost})` : ''}`).join(' ')
  : '-');
const amuletStr = (a) => (Array.isArray(a) && a.length
  ? a.map((u) => {
    const st = u.stack != null ? `[土${u.stack}]` : '';
    const cd = u.countdown != null ? `(吟${u.countdown})` : '';
    return `${u.name ?? u.cardId}${st}${cd}`;
  }).join(' ')
  : '-');
const line = (st) => {
  const me = st.me;
  const op = st.opponent;
  if (PLAIN) {
    return `t${String(st.turn).padStart(2)} ${st.activePlayer === 'me' ? '我方' : '敌方'}`
      + ` | 我 HP${me.health} PP${me.resource ?? '?'}/${me.maxResource} 场[${boardStr(me.board)}] 护[${amuletStr(me.amulets)}]`
      + ` | 敌 HP${op.health} 场[${boardStr(op.board)}] 护[${amuletStr(op.amulets)}]`;
  }
  // 「土0」这个字段原来是 earthRiteFired（本局**已发动**秘术的次数），不是场上土片数；
  // 土之印是护符、落在 amulets 里，而「场[]」只打 board。两处都补上，避免误读成「没上土」。
  return `t${String(st.turn).padStart(2)} ${st.activePlayer === 'me' ? '我' : '敌'}`
    + ` | 我 HP${me.health} PP${me.resource ?? '?'}/${me.maxResource} 手[${handStr(me.hand)}] 秘${me.earthRiteFired ?? 0} 场[${boardStr(me.board)}] 护[${amuletStr(me.amulets)}]`
    + ` | 敌 HP${op.health} 手${op.handCount} 场[${boardStr(op.board)}] 护[${amuletStr(op.amulets)}]`;
};

const out = [];
let losses = 0;
let wins = 0;
let draws = 0;

for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919) >>> 0;
  const env = new VectorEnv({
    ruleset,
    cards,
    deckPool: [deck, oppDeck],
    cardIdx,
    numEnvs: 1,
    seed,
    maxTurns: MAXT,
    deckMode: 'vsPool',
    opponentDecider: oppDecide,
  });
  await env.observe();
  const buf = [];
  let prevPlayed = 0;
  let over = null;
  let steps = 0;
  for (; steps < 5000; steps += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;
    const picked = myDecide(st);
    let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    const endIdx = acts.findIndex((x) => x?.type === 'END_TURN');
    if (a < 0) a = endIdx >= 0 ? endIdx : acts.length - 1;
    buf.push(PLAIN
      ? `${line(st)}   => ${nm(acts[a])}`
      : `${line(st)}  候选${acts.length} → ${nm(acts[a])}`);
    // 空过时打印前 6 名候选分数：能一眼看出「打牌」比 END_TURN 低多少分。
    // --debug 2 时每步都打印，用于逐手复盘。
    if (!PLAIN && DEBUG && (DEBUG_ALL || picked?.type === 'END_TURN') && DBG.acts && DBG.scores && DBG.acts.length === acts.length) {
      const topN = DEBUG_ALL ? 8 : 6;
      const order = Array.from(DBG.scores.keys()).sort((x, y) => DBG.scores[y] - DBG.scores[x]).slice(0, topN);
      buf.push(`        [分] ${order.map((i) => `${nm(DBG.acts[i])}=${DBG.scores[i].toFixed(1)}`).join('  ')}`);
    }
    // --leaf-turn N：在指定回合把每个候选的叶值拆开（pv = 手写 positionValue，lv = 学到的 V）。
    // 用于定位「明明该杀 6/6 却杀了 4/2」这类反向打分：看是 pv 还是 lv 在反向。
    if (LEAF_TURN && st && st.turn === LEAF_TURN && DBG.st === st
      && DBG.acts && DBG.scores && DBG.acts.length === acts.length) {
      const ord = Array.from(DBG.scores.keys()).sort((x, y) => DBG.scores[y] - DBG.scores[x]);
      for (const i of ord) {
        const a = DBG.acts[i];
        const isEnd = a?.type === 'END_TURN';
        const skip = mixOpts.endTurnNoApply && isEnd;
        let nx = st;
        if (!skip) { try { nx = applyActionLocally(st, a, ruleset); } catch { nx = st; } }
        const rb = skip ? { state: nx, steps: 0 } : rolloutTo(nx, ruleset, mixOpts);
        const pv = positionValue(rb.state, { weights: W, keywords: KEYWORD_VALUE });
        const lv = learnedPhiValue(rb.state, { weights: W, keyCards: KC }, null);
        const rs = rb.state;
        buf.push(`        [叶] ${nm(a)} sc=${DBG.scores[i].toFixed(1)} steps=${rb.steps}`
          + ` pv=${pv.toFixed(1)} lv=${lv.toFixed(1)} | 我HP${rs.me.health} 场[${boardStr(rs.me.board)}]`
          + ` 敌HP${rs.opponent.health} 场[${boardStr(rs.opponent.board)}]`);
      }
    }
    const res = await env.step([a]);
    over = res.termReason[0];
    await env.observe();
    const stN = env.stateAt[0];
    // 对手整回合在这一次 step 内跑完，它的逐步决策在这里一次性倒出来。
    if (oppTrace.length > 0) buf.push(...oppTrace.splice(0));
    if (stN && !PLAIN) {
      const played = stN.playedByOpponent ?? [];
      if (played.length > prevPlayed) {
        buf.push(`        [敌出牌] ${played.slice(prevPlayed).join(', ')}`);
        prevPlayed = played.length;
      }
    }
    if (over !== null) break;
  }
  // 胜负以 termReason 为准（bench 同口径）：'me' | 'opponent' | 'draw' | 其他=异常
  const winner = String(over ?? '?');
  const isLoss = winner === 'opponent';
  if (winner === 'draw') draws += 1;
  else if (isLoss) losses += 1;
  else if (winner === 'me') wins += 1;
  const r = env.envs[0]?.result?.() ?? {};
  const head = `=== 局 seed=${seed} vs deck${OPP} ${oppDeck?.name ?? ''} | winner=${winner} turns=${r?.turns ?? st0turn(env)} steps=${steps + 1} ===`;
  if (isLoss || ALL) {
    out.push(head, ...buf, '');
  } else {
    out.push(head.replace('===', '=== (非负)'), '');
  }
  if (g === 0 && DEBUG) out.push(`[debug] result=${JSON.stringify(r)}`, `[debug] mySeat=${st0seat(env)}`, '');
}

function st0seat(env) {
  try {
    return env.stateAt[0]?.mySeat ?? '?';
  } catch { return '?'; }
}
function st0turn(env) {
  try {
    return env.stateAt[0]?.turn ?? '?';
  } catch { return '?'; }
}

const summary = `[汇总] deck${MAIN} vs deck${OPP} ${oppDeck?.name ?? ''}: ${GAMES} 局，胜 ${wins} / 负 ${losses} / 平 ${draws}（我方=${MY}，对手=${OPP_MODE}）`;
const text = [summary, '', ...out].join('\n');
if (OUT) writeFileSync(OUT, text, 'utf8');
console.log(text.split('\n').slice(0, 400).join('\n'));
console.log(`\n[写完] ${OUT || '(仅 stdout)'}  共 ${text.split('\n').length} 行`);
