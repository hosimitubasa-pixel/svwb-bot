// P3 门控诊断：直接跑臂，打印门控率与「门控把 argmax 改成了什么」。
// 用法：node tools/train/tmp_gate_probe.mjs --deck-index 130 --opp-deck 11 --games 3 --seed 20260101 --gate 20
import process from 'node:process';
import { loadRuleset } from '../../src/core/ruleset.js';
import { loadDeck } from '../../src/core/deck.js';
import { resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';
import { positionValue } from '../../src/decide/value.js';
import { learnedPhiValue, loadPhiModel, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';
import { scoreCandidatesRollout, MIX_GATE_STATS } from '../../src/decide/rollout.js';
import { enumerateActions } from '../../src/core/legality.js';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const DECK_INDEX = Number(arg('deck-index', 130));
const GATE = Number(arg('gate', 20));

const ruleset = loadRuleset();
const deck = loadDeck(DECK_INDEX);
const w = resolvePhi(deck);
const KEY_CARDS = resolvePhiKeyCards(deck);
const model = loadPhiModel(new URL('../../data/phi-learned-d130-pw.json', import.meta.url));
const leafOpts = { weights: w, keywords: { } };
const LAM = 3;

const pure = (st) => positionValue(st, leafOpts);
const mixed = (st) => {
  const v = learnedPhiValue(st, w ? { weights: w, keyCards: KEY_CARDS } : { keyCards: KEY_CARDS }, model);
  if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
  return positionValue(st, leafOpts) + LAM * v;
};

const optsPlain = { steps: 12, weights: w, valueFn: mixed };
const optsGate = { steps: 12, weights: w, valueFn: mixed, valueFnPure: pure, mixGate: GATE, mixTopK: 3 };

// 用 mock-game 起局，逐回合打到我方决策点做对比。
const { initMatch, stepMatch } = await import('../../src/match/mock-game.js').catch(() => ({}));
console.log('mock-game exports:', Object.keys(await import('../../src/match/mock-game.js')).join(','));

// 直接从牌库抽初始手牌，构造一个有动作的场面做反复比较
const st0 = {
  turn: 4,
  me: { health: 20, resource: 4, hand: deck.cards.slice(0, 5).map((c) => ({ ...c })), board: [], deck: deck.cards.slice(5), maxResource: 4 },
  opponent: { health: 20, resource: 4, hand: [], board: [{ cardId: '10001110', attack: 2, health: 3, id: 'u1' }], deck: [], maxResource: 4 },
};
console.log('actions:', enumerateActions(st0, ruleset).length);

const a = scoreCandidatesRollout(st0, ruleset, optsPlain);
const b = scoreCandidatesRollout(st0, ruleset, optsGate);
const srt = (arr) => Array.from(arr).map((v, i) => [i, v]).sort((x, y) => y[1] - x[1]);
console.log('plain top:', srt(a.scores).slice(0, 4).map(([i, v]) => `${i}:${v.toFixed(1)}`).join(' '));
console.log('gate  top:', srt(b.scores).slice(0, 4).map(([i, v]) => `${i}:${v.toFixed(1)}`).join(' '));
console.log('MIX_GATE_STATS:', JSON.stringify(MIX_GATE_STATS));
