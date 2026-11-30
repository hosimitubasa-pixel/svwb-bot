// 空过统计：量化 deck 63（r12mix1）在对阵不同对手时"我方回合结束却几乎什么都没做"的比例。
// 只读诊断，不改任何决策逻辑。
//   node tools/train/tmp_idle_stats.mjs --decks 0,2,8,62 --games 4 --seed 20260101
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL, loadPhiModel } from '../../src/decide/phi-learned.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 63));
const OPPS = String(arg('decks', '0,2,8,62')).split(',').map((s) => s.trim()).filter((s) => s !== '').map(Number);
const GAMES = Number(arg('games', 4));
const BASE = Number(arg('seed', 20260101));
const MAXT = Number(arg('max-turns', 40));
const MY = String(arg('decider', 'mix1'));
// 「对手回合不模拟」（rollout.js 的 stopAtFoeTurn，默认关）。打开后 END_TURN 候选
// 不再享受「模拟里对手替我出牌」的虚假收益，空过率应当明显下降。
const STOP_FOE = Number(arg('stop-at-foe', 0)) === 1;
// V 表路径（与 bench 的 --phi-model 同义；留空复用默认表）。
const PHI_PATH = String(arg('phi-model', '')).trim();

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);

const heurOpts = { keywords: KEYWORD_VALUE };
const MIX_LAMBDA = 1;
// 叶子用的 V 表。留空 ⇒ 走 loadPhiModel 的 DEFAULT_URL（与 bench 不带 --phi-model 时一致）。
// 传了路径就与 `bench.mjs --phi-model <path>` 口径完全对齐。
const PHI_MODEL = PHI_PATH ? loadPhiModel(PHI_PATH) : null;
// 连击妖核心链的旋钮（与 bench.mjs 同名同义；默认全 0 = 基线口径）。
const ANA_KNOBS = {};
for (const [key, flag] of [
  ['anathemaPlayAnaBias', 'play-ana'],
  ['anathemaEvoMissingBias', 'evo-missing'],
  ['anathemaTurnEndTrigBias', 'turn-end-trig'],
]) {
  const n = Number(arg(flag, 0)) || 0;
  if (n !== 0) ANA_KNOBS[key] = n;
}
if (Object.keys(ANA_KNOBS).length > 0) {
  ANA_KNOBS.anathemaCards = ['10714110'];
  ANA_KNOBS.anathemaMaxTrig = 3;
}
const mixOpts = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: 12,
  ...(STOP_FOE ? { stopAtFoeTurn: 1 } : {}),
  ...ANA_KNOBS,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + MIX_LAMBDA * v;
  },
};

const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', heurOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const DBG = { acts: null, scores: null };
const myDecide = MY === 'heur'
  ? heurDecide
  : (st) => {
    const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
    DBG.acts = actions;
    DBG.scores = scores;
    return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
  };

const atkSum = (b) => (Array.isArray(b) ? b.reduce((s, u) => s + (u?.atk ?? u?.attack ?? 0), 0) : 0);
const rows = [];

for (const OPP of OPPS) {
  const oppDeck = lib.decks[OPP];
  // myTurns：我方主动结束回合的次数（= 我方回合数）
  // emptyEnd：结束回合时我方场上攻击力为 0
  // idle3 / idle3Empty：结束回合时还剩 >=3 PP / 且空场
  // hiPpDeci：所有「我方、还剩 >=3 PP」的决策点
  // hiPpEndTop：其中 END_TURN 打分严格高于所有打牌的次数（= 主动放弃这一回合）
  // giveUp：我方空场 + 敌方场攻 >=3 + 剩 >=3 PP，仍然选 END_TURN
  const st0 = {
    games: 0, wins: 0, losses: 0, draws: 0, myTurns: 0, emptyEnd: 0,
    idle3: 0, idle3Empty: 0, idle5: 0, ppLeftSum: 0,
    hiPpDeci: 0, hiPpEndTop: 0, giveUp: 0, giveUpOpp: 0,
  };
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
      const acts = env.actions[0];
      if (!st || !Array.isArray(acts) || acts.length === 0) break;
      const picked = myDecide(st);
      let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
      const endIdx = acts.findIndex((x) => x?.type === 'END_TURN');
      if (a < 0) a = endIdx >= 0 ? endIdx : acts.length - 1;
      if (st.activePlayer === 'me') {
        const pp = st.me.resource ?? 0;
        const myAtk = atkSum(st.me.board);
        const oppAtk = atkSum(st.opponent.board);
        // 打分口径：END_TURN 是否严格高于所有打牌候选（口径无偏：对所有决策点都统计）
        let endIsMax = false;
        if (MY !== 'heur' && DBG.acts && DBG.scores && DBG.acts.length === acts.length) {
          let bestEnd = -Infinity;
          let bestOther = -Infinity;
          for (let i = 0; i < DBG.acts.length; i += 1) {
            const sc = DBG.scores[i];
            if (typeof sc !== 'number' || !Number.isFinite(sc)) continue;
            if (DBG.acts[i]?.type === 'END_TURN') { if (sc > bestEnd) bestEnd = sc; } else if (sc > bestOther) bestOther = sc;
          }
          if (bestEnd > -Infinity && bestOther > -Infinity && bestEnd > bestOther) endIsMax = true;
        }
        if (pp >= 3) {
          st0.hiPpDeci += 1;
          if (endIsMax) st0.hiPpEndTop += 1;
          if (endIsMax && myAtk === 0 && oppAtk >= 3) { st0.giveUp += 1; st0.giveUpOpp += oppAtk; }
        }
        if (acts[a].type === 'END_TURN') {
          st0.myTurns += 1;
          st0.ppLeftSum += pp;
          if (myAtk === 0) st0.emptyEnd += 1;
          if (pp >= 3) { st0.idle3 += 1; if (myAtk === 0) st0.idle3Empty += 1; }
          if (pp >= 5) st0.idle5 += 1;
        }
      }
      const res = await env.step([a]);
      over = res.termReason[0];
      await env.observe();
      if (over !== null) break;
    }
    st0.games += 1;
    const w = String(over ?? '?');
    if (w === 'me') st0.wins += 1;
    else if (w === 'opponent') st0.losses += 1;
    else if (w === 'draw') st0.draws += 1;
  }
  rows.push({ OPP, name: oppDeck?.name ?? '', ...st0 });
}

const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '-');
const out = [];
out.push(`[空过统计] deck${MAIN}（${MY}） vs 各对手，seed ${BASE}，每对手 ${GAMES} 局`);
out.push('对手 | 局数 W-L-D | 我方回合 | 结束空场 | 剩PP>=3 | 其中空场 | 剩PP>=5 | 平均剩PP | 高PP决策点 | 其中END_TURN严格第一 | 空场+敌场攻>=3却收手');
for (const r of rows) {
  out.push(`deck${r.OPP} ${r.name} | ${r.games} ${r.wins}-${r.losses}-${r.draws} | ${r.myTurns} | ${pct(r.emptyEnd, r.myTurns)} | ${pct(r.idle3, r.myTurns)} | ${pct(r.idle3Empty, r.myTurns)} | ${pct(r.idle5, r.myTurns)} | ${(r.ppLeftSum / Math.max(1, r.myTurns)).toFixed(2)} | ${r.hiPpDeci} | ${pct(r.hiPpEndTop, r.hiPpDeci)} (${r.hiPpEndTop}/${r.hiPpDeci}) | ${r.giveUp} (平均敌场攻 ${(r.giveUpOpp / Math.max(1, r.giveUp)).toFixed(1)})`);
}
const text = out.join('\n');
console.log(text);
