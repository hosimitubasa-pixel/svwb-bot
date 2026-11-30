// 全量局面采样器：跑 vs39 真实对局，把**每个我方回合的起点局面**原样 dump 成 fixture。
//
// 为什么要这个：现有的 `logs/scenes_vs39.json` 是「A4 漏解」的**精选失败样本**（67 个），
// 在那上面量 perfirst 的解场代价必然偏向 perfirst（A4 平均打脸只有 0.09，已经是瘫痪局面）。
// 要回答「什么情况下该解、解多少」，必须拿到**不按胜负/漏解过滤**的局面分布，
// 也就是生产 A4 真实会遇到的全部回合起点。
//
// 口径：
//   · 对局推进策略 = 生产 A4（scoreCandidatesRollout + argmax），对手 = heuristic，
//     与 bench 完全一致，所以采样到的局面就是生产分布；
//   · seed 用 bench 那套（直接给 `--seeds 20260201,...`），**不要**用 replay 的 BASE+g*7919；
//   · 每回合只取起点（第一个决策点），与 scenes_vs39.json 同粒度。
//
// 用法：
//   node tools/train/tmp_pf_scenes.mjs --games 32 --seed 20260201 --out logs/scenes_all_vs39.json
//   node tools/train/tmp_pf_scenes.mjs --seeds 20260201,20260202 --out logs/scenes_all_vs39.json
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
const MAIN = Number(arg('deck', 142));
const OPP = Number(arg('opp-deck', 39));
const GAMES = Number(arg('games', 32));
const BASE = Number(arg('seed', 20260201));
const OUT = String(arg('out', 'logs/scenes_all_vs39.json'));
const MAXT = Number(arg('max-turns', 40));
const MAX_STEPS = Number(arg('max-steps', 4000));
const MIX_LAMBDA = Number(arg('mix-lambda', 1));
const PHI_JSON = String(arg('phi-model', 'data/phi-learned-d11-blend-pw.json'));

const seedsArg = arg('seeds', null);
const SEEDS = seedsArg
  ? String(seedsArg).split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n))
  : Array.from({ length: GAMES }, (_, g) => (BASE + g) >>> 0);

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_MODEL = loadPhiModel(PHI_JSON);
const TUNE = { ...resolveActionTuning(deck) };

// 生产 A4 的 opts 口径（与 bench 的 r12mix 臂一致）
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
const myPick = (st) => {
  const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const out = [];
const stats = [];
for (const seed of SEEDS) {
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed,
    maxTurns: MAXT, deckMode: 'vsPool', opponentDecider: heurPick,
  });
  await env.observe();
  let over = null;
  let dumpedTurn = -1;
  let nTurn = 0;
  for (let n = 0; n < MAX_STEPS; n += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;
    // 只在「我方回合的第一个决策点」采样：此时本回合还没有任何动作被执行。
    const isMyTurnStart = st.activePlayer === 'me' && Number(st.turn) !== dumpedTurn;
    if (isMyTurnStart) {
      dumpedTurn = Number(st.turn);
      nTurn += 1;
      out.push({
        id: `${seed}_t${st.turn}_${nTurn}`,
        seed,
        turn: Number(st.turn) || 0,
        pp: Number(st?.me?.resource) || 0,
        maxPp: Number(st?.me?.maxResource) || 0,
        handCount: (st?.me?.hand ?? []).length,
        foeBoard: (st?.opponent?.board ?? []).filter((u) => (u?.health ?? 0) > 0).length,
        state: JSON.parse(JSON.stringify(st)),
      });
    }
    const picked = st.activePlayer === 'me' ? myPick(st) : heurPick(st);
    let ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (ai < 0) ai = acts.findIndex((x) => x?.type === 'END_TURN');
    if (ai < 0) ai = acts.length - 1;
    const sres = await env.step([ai]);
    over = sres?.termReason?.[0] ?? null;
    if (over) break;
    await env.observe();
  }
  const tag = over === 'me' ? '胜' : over === 'opponent' ? '负' : '平';
  stats.push(`seed ${seed}  ${tag}  采样 ${nTurn} 个回合起点`);
  console.log(stats[stats.length - 1]);
}

writeFileSync(OUT, JSON.stringify({ deck: MAIN, oppDeck: OPP, scenes: out }, null, 0), 'utf8');
const withFoe = out.filter((s) => s.foeBoard > 0).length;
console.log(`\n共采样 ${out.length} 个我方回合起点（其中敌方有场面 ${withFoe} 个）→ ${OUT}`);
