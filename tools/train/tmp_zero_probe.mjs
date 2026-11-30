// 只读诊断：deck11 对局里「连击填充弹」到底出现了几次、是什么牌、什么时候被打出。
//
// 动机：用户指出真正的填充弹是「妖精 + 鹿王给的 0 费法术」，不是 1 费引擎牌。
//   妖精      = 90011110 フェアリー    1 费 1/1 突进（token）
//   森林的奥秘 = 90011310 森の神秘      0 费，回复 1 点生命（鹿王 10714120 入场曲给 2 张）
// 要判断「达标后压低填充弹」这条规则（rollout 2d）有没有作用对象，先数清频率：
// 有多少决策点手里有它们、其中多少落在「combo>=3 且纹章在世」的触发窗口内。
//
//   node tools/train/tmp_zero_probe.mjs --decks 0,2,11,62 --games 8 \
//        --phi-model data/phi-learned-d11-blend-pw.json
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

const MAIN = Number(arg('deck', 11));
const OPPS = String(arg('decks', '11')).split(',').map((s) => Number(s.trim())).filter(Number.isFinite);
const GAMES = Number(arg('games', 8));
const BASE = Number(arg('seed', 20260201));
const MAXT = Number(arg('max-turns', 40));
const PHI_PATH = String(arg('phi-model', '')).trim();
const ANA = 10714110;
const FAIRY = 90011110;
const MYSTERY = 90011310;

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_MODEL = PHI_PATH ? loadPhiModel(PHI_PATH) : null;
const nameOf = new Map();
const costOf = new Map();
for (const c of cards.cards) {
  nameOf.set(Number(c.id), c.nameJa ?? c.name ?? String(c.id));
  costOf.set(Number(c.id), Number(c.cost));
}

const heurOpts = { keywords: KEYWORD_VALUE };
const mixOpts = {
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
};
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', heurOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const myDecide = (st) => {
  const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const anaEmblem = (p) => (p?.emblems ?? []).find((e) => e && e.grantCardId === ANA) ?? null;
const origCost = (c) => {
  const v = Number(c?.originalCost ?? c?.cost);
  return Number.isFinite(v) ? v : null;
};
const idOf = (c) => Number(c?.cardId ?? c?.id);

// 三类目标：妖精、森林的奥秘、以及「费用 <=1 的全部牌」作对照。
const GROUPS = [
  { key: '妖怪精', ids: new Set([FAIRY]) },
  { key: '森林奥秘', ids: new Set([MYSTERY]) },
  { key: '两者合计', ids: new Set([FAIRY, MYSTERY]) },
  { key: '费用<=1对照', ids: null },
];
const stat = new Map();
for (const g of GROUPS) stat.set(g.key, { handPts: 0, winPts: 0, winHandPts: 0, plays: 0, playsWin: 0, firstTurnSum: 0, firstTurnN: 0 });
const appear = new Map();   // cardId -> 决策点出现次数

let decPoints = 0;
let winPoints = 0;          // combo>=3 且纹章在世（= 2d 规则触发窗口）
let myTurns = 0;
let emblemTurns = 0;        // 我方回合数中纹章在场的次数
let combo3Turns = 0;        // 我方回合数中 combo>=3 的回合数（不论纹章）

for (const OPP of OPPS) {
  const oppDeck = lib.decks[OPP];
  for (let g = 0; g < GAMES; g += 1) {
    const seed = (BASE + g * 7919 + OPP * 104729) >>> 0;
    const env = new VectorEnv({
      ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
      deckMode: 'vsPool', opponentDecider: heurDecide,
    });
    await env.observe();
    const turnSeen = new Set();
    for (let steps = 0; steps < 5000; steps += 1) {
      const st = env.stateAt[0];
      const acts = env.actions[0];
      if (!st || !Array.isArray(acts) || acts.length === 0) break;
      const picked = myDecide(st);
      let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
      const endIdx = acts.findIndex((x) => x?.type === 'END_TURN');
      if (a < 0) a = endIdx >= 0 ? endIdx : acts.length - 1;
      const act = acts[a];

      if (st.activePlayer === 'me') {
        const turn = Number(st.turn) || 0;
        const hand = Array.isArray(st.me.hand) ? st.me.hand : [];
        const combo = Number(st.me.counters?.combo ?? 0) || 0;
        const em = !!anaEmblem(st.me);
        const inWin = combo >= 3 && em;
        const isEnd = act?.type === 'END_TURN';
        const playedId = act?.type === 'PLAY_CARD' && act?.cardId != null ? Number(act.cardId) : null;

        decPoints += 1;
        if (inWin) winPoints += 1;
        if (isEnd) {
          myTurns += 1;
          if (em) emblemTurns += 1;
          if (combo >= 3) combo3Turns += 1;
        }
        for (const c of hand) {
          const id = idOf(c);
          appear.set(id, (appear.get(id) ?? 0) + 1);
        }
        for (const grp of GROUPS) {
          const s = stat.get(grp.key);
          const has = grp.ids
            ? hand.some((c) => grp.ids.has(idOf(c)))
            : hand.some((c) => {
              const oc = origCost(c);
              return oc !== null && oc >= 0 && oc <= 1;
            });
          if (has) {
            s.handPts += 1;
            if (inWin) s.winHandPts += 1;
            if (!turnSeen.has(`${grp.key}`)) {
              // 首次出现的回合数（按组，只记一次/局）
            }
          }
          const playedInGroup = playedId !== null && (grp.ids
            ? grp.ids.has(playedId)
            : (() => { const oc = costOf.get(playedId); return Number.isFinite(oc) && oc >= 0 && oc <= 1; })());
          if (playedInGroup) {
            s.plays += 1;
            if (inWin) s.playsWin += 1;
            if (!turnSeen.has(grp.key)) {
              turnSeen.add(grp.key);
              s.firstTurnSum += turn;
              s.firstTurnN += 1;
            }
          }
        }
        if (inWin) for (const grp of GROUPS) { const s = stat.get(grp.key); if (grp.ids ? hand.some((c) => grp.ids.has(idOf(c))) : false) s.winPts += 1; }
      }

      const res = await env.step([a]);
      await env.observe();
      if (res.termReason?.[0] != null) break;
    }
  }
}

const pct = (a, b) => (b > 0 ? `${((a / b) * 100).toFixed(1)}%` : 'n/a');
const games = OPPS.length * GAMES;
console.log(`deck11 填充弹探针：对手 ${OPPS.join(',')} × ${GAMES} 局 = ${games} 局，seed ${BASE}，ent25 口径`);
console.log('');
console.log(`我方决策点                    ${decPoints}`);
console.log(`触发窗口点(combo>=3 且纹章在世)  ${winPoints}  (${pct(winPoints, decPoints)} of 决策点)`);
console.log(`我方收手 ${myTurns} 次：纹章在世 ${emblemTurns} (${pct(emblemTurns, myTurns)})，combo>=3 ${combo3Turns} (${pct(combo3Turns, myTurns)})`);
console.log('');
console.log('组别            手握该牌的决策点   其中窗口内   打出次数   其中窗口内   首打平均回合');
for (const grp of GROUPS) {
  const s = stat.get(grp.key);
  const ft = s.firstTurnN ? (s.firstTurnSum / s.firstTurnN).toFixed(2) : 'n/a';
  console.log(
    grp.key.padEnd(14),
    String(s.handPts).padStart(6) + ` (${pct(s.handPts, decPoints)})`.padEnd(10),
    String(s.winHandPts).padStart(6) + ` (${pct(s.winHandPts, winPoints)})`.padEnd(12),
    String(s.plays).padStart(7),
    String(s.playsWin).padStart(9),
    String(ft).padStart(10),
  );
}
console.log('');
console.log('手牌中出现最多的 12 张（按决策点计数）：');
const sorted = [...appear.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
for (const [id, n] of sorted) {
  console.log(`  ${String(n).padStart(6)} 次  ${id}  ${costOf.get(id) ?? '?'}费  ${nameOf.get(id) ?? id}`);
}
