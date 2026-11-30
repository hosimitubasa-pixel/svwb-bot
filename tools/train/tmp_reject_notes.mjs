// 执行拒绝挖掘：`vec_env.js` 在「枚举出来的动作被执行层拒绝」时**当场判负并重开**
// （L244-254）。所以一次拒绝 = 一个有效局被丢弃重打，bench 里 …/异常 N 就是它的次数。
// 本探针把 note 原文和发生位置捞出来，判断这是哪一类合法集分叉。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { TUNED_VALUE } from '../../src/decide/heuristic.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 142));
const OPP = Number(arg('opp-deck', 39));
const SEED = Number(arg('seed', 20260201));
const GAMES = Number(arg('games', 120));
const MAXT = Number(arg('max-turns', 40));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const WEIGHTS = { ...TUNED_VALUE, sigilWeight: 1.5 };
const opts = { weights: WEIGHTS, phi: resolvePhi(deck) };
const mk = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', opts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const env = new VectorEnv({
  ruleset,
  cards,
  deckPool: [deck, oppDeck],
  cardIdx,
  numEnvs: 1,
  seed: SEED,
  maxTurns: MAXT,
  deckMode: 'vsPool',
  seatMode: 'alternate',
  opponentDecider: mk,
});

await env.observe();
let done = 0;
let rejects = 0;
const notes = new Map();
const when = new Map();
const samples = [];
for (let step = 0; done < GAMES && step < 400000; step += 1) {
  const st = env.stateAt[0];
  const acts = env.actions[0];
  if (!st || !Array.isArray(acts) || acts.length === 0) { await env.observe(); continue; }
  const picked = mk(st);
  let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
  if (a < 0) {
    const endIdx = acts.findIndex((x) => x?.type === 'END_TURN');
    a = endIdx >= 0 ? endIdx : acts.length - 1;
  }
  const before = env.stats.rejected;
  const t0 = st.turn;
  const detail = {
    turn: t0,
    action: JSON.stringify(acts[a]),
    actsLen: acts.length,
    myBoard: (st.me.board ?? []).map((u) => `${u.name}[${(u.grants ?? []).join('|')}]`).join(' , '),
    foeBoard: (st.opponent.board ?? []).map((u) => `${u.name}(${u.attack}/${u.health})[${(u.grants ?? []).join('|')}]`).join(' , '),
  };
  const res = await env.step([a]);
  const t = res.termReason[0];
  if (env.stats.rejected > before) {
    rejects += 1;
    const note = env.stats.rejectNotes[env.stats.rejectNotes.length - 1] ?? '(no note)';
    notes.set(note, (notes.get(note) ?? 0) + 1);
    const key = `t${t0}`;
    when.set(key, (when.get(key) ?? 0) + 1);
    if (samples.length < 6) samples.push(detail);
  } else if (t !== null) {
    done += 1;
  }
  await env.observe();
}

const top = [...notes.entries()].sort((x, y) => y[1] - x[1]).slice(0, 12);
console.log(`有效局 ${done} / 执行拒绝 ${rejects} / 局数合计 ${done + rejects}`);
console.log(`平均每有效局拒绝 ${(rejects / Math.max(1, done)).toFixed(2)} 次`);
console.log('note TOP：');
for (const [n, c] of top) console.log(`  ${String(c).padStart(5)}  ${n}`);
console.log('发生回合分布：', JSON.stringify([...when.entries()].sort((x, y) => y[1] - x[1]).slice(0, 10)));
console.log('--- 现场样本 ---');
for (const d of samples) {
  console.log(`t${d.turn} 候选${d.actsLen} 动作 ${d.action}`);
  console.log(`   我场 ${d.myBoard || '(空)'}`);
  console.log(`   敌场 ${d.foeBoard || '(空)'}`);
}
