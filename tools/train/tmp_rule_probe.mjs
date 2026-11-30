// 规则验证探针：当 mix 决策想【空过】时，强制它做「明明能做」的事，看胜率。
//
// 依据用户的判断（已由 tmp_activate_probe.mjs 实测证实）：
//   · 明越花·阿罗 靠正常出牌就减到 0 费（回合 4 起有效费 0），不需要攒牌；
//     但现役 bot 在「有效费≤PP」的 71 个决策点里出了 0 次。
//   · 魔女的炼金炉 / 神域的物证 的【启动】在 106 个决策点里只点了 8 次，
//     空过时 PP 均 9.1。
//
// 这里在 mix 之上加一条「拒绝无意义空过」的规则，按 --rule 选择：
//   ar    : mix 想空过且能打 0 费明越花 ⇒ 打它
//   act   : mix 想空过且 PP≥1 且有点得起的启动 ⇒ 点它
//   both  : 先 act 后 ar（启动更便宜、还能抽牌）
//   off   : 纯 mix（对照组）
//
//   node tools/train/tmp_rule_probe.mjs --rule both --opp-deck 62 --games 40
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
import { effectiveCost } from '../../src/core/dynamic.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 63));
const OPP = Number(arg('opp-deck', 62));
const GAMES = Number(arg('games', 40));
const BASE = Number(arg('seed', 20260101));
const MAXT = Number(arg('max-turns', 40));
const STEPS = Number(arg('steps', 12));
const RULE = String(arg('rule', 'both')).trim();
const ARO_ID = '10534120';

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const MIX_LAMBDA = Number(arg('mix-lambda', 1));
const PHI_MODEL = loadPhiModel(String(arg('phi-model', '')).trim() || undefined);

const HP_GAIN = process.argv.includes('--my-hp-gain');
const END_NO_APPLY = process.argv.includes('--end-turn-no-apply');
const mixOpts = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: STEPS,
  keyCards: KC,
  endTurnNoApply: END_NO_APPLY,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE, myHpGain: HP_GAIN }) + MIX_LAMBDA * v;
  },
};
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const ppOf = (st) => Number(st.me?.resource ?? 0) || 0;

const T = { games: 0, wins: 0, overrides: 0, overAct: 0, overAro: 0, decisions: 0 };

for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
    deckMode: 'vsPool', opponentDecider: heurDecide,
  });
  await env.observe();
  T.games += 1;
  let over = null;
  for (let steps = 0; steps < 5000; steps += 1) {
    const st = env.stateAt[0];
    const envActs = env.actions[0];
    if (!st || !Array.isArray(envActs) || envActs.length === 0) break;
    const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
    let pos = argmaxIndex(scores);
    if (st.activePlayer === 'me') {
      T.decisions += 1;
      if (actions[pos]?.type === 'END_TURN' && RULE !== 'off') {
        const pickFrom = (pred) => {
          let bestI = -1;
          for (let i = 0; i < actions.length; i += 1) {
            if (pred(actions[i], i) && (bestI < 0 || scores[i] > scores[bestI])) bestI = i;
          }
          return bestI;
        };
        const doAct = () => pickFrom((a) => a?.type === 'ACTIVATE');
        const doAro = () => pickFrom((a) => {
          if (a?.type !== 'PLAY_CARD' || a.handIndex == null) return false;
          const c = st.me?.hand?.[a.handIndex];
          if (String(c?.cardId ?? '') !== ARO_ID) return false;
          return effectiveCost(c, st.me, ruleset) <= ppOf(st);
        });
        let idx = -1;
        let kind = '';
        if (RULE === 'act') { idx = doAct(); kind = 'act'; }
        else if (RULE === 'ar') { idx = doAro(); kind = 'ar'; }
        else { idx = doAct(); kind = 'act'; if (idx < 0) { idx = doAro(); kind = 'ar'; } }
        if (idx >= 0) {
          pos = idx;
          T.overrides += 1;
          if (kind === 'act') T.overAct += 1; else T.overAro += 1;
        }
      }
    }
    const picked = actions[pos] ?? { type: 'END_TURN' };
    let a = envActs.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (a < 0) a = envActs.findIndex((x) => x?.type === 'END_TURN');
    if (a < 0) a = envActs.length - 1;
    const res = await env.step([a]);
    over = res.termReason[0];
    await env.observe();
    if (over !== null) break;
  }
  if (over === 'me') T.wins += 1;
}

const rate = (T.wins / Math.max(1, T.games)) * 100;
console.log(`rule=${RULE}  deck ${MAIN} vs deck ${OPP}  局数 ${T.games}  胜 ${T.wins}  ${rate.toFixed(2)}%`);
console.log(`  决策点 ${T.decisions}  覆盖空过 ${T.overrides}（启动 ${T.overAct} / 明越花 ${T.overAro}）`);
console.log(`RULEPROBE\t${MAIN}\t${OPP}\t${RULE}\t${T.games}\t${rate.toFixed(2)}`);
