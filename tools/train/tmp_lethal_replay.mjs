// 回放一条漏杀样本，看 heuristic 在「已经能斩」的回合里到底选了什么。
// 用法：node tmp_lethal_replay.mjs --deck 52 --gi 45 --turn 10
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { enumerateActions } from '../../src/core/legality.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}

const IDX = Number(arg('--deck', 52));
const GI = Number(arg('--gi', 45));
const TURNT = Number(arg('--turn', 10));

const ruleset = await loadRuleset();
const cards = loadCards();
const deck = loadDecks().decks[IDX];

const decider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

// 与探针完全一致的种子与坐席推导
const seed = (20260101 * 1000003 + IDX * 7919 + GI * 104729) >>> 0;
const mySeat = GI % 2 === 0 ? 'first' : 'second';

const ad = createMockAdapter({
  ruleset, cards, decks: [deck, deck], seed, mySeat, maxTurns: 40, opponentDecider: decider,
});

const describe = (a, st) => {
  if (a.type === 'ATTACK') {
    const u = st.me.board?.[a.attackerIndex];
    const tgt =
      a.targetKind === 'LEADER'
        ? '敌方主战者'
        : `${st.opponent.board?.[a.targetIndex]?.name ?? '?'}(${st.opponent.board?.[a.targetIndex]?.attack}/${
            st.opponent.board?.[a.targetIndex]?.health
          })`;
    return `ATTACK ${u?.name ?? '#' + a.attackerIndex}(${u?.attack}/${u?.health}) -> ${tgt}`;
  }
  if (a.type === 'PLAY_CARD') {
    const c = st.me.hand?.[a.handIndex ?? a.index];
    return `PLAY_CARD ${c?.name ?? JSON.stringify(a)}`;
  }
  if (a.type === 'EVOLVE') {
    const u = st.me.board?.[a.attackerIndex];
    return `EVOLVE ${u?.name ?? '#' + a.attackerIndex} (${a.mode})`;
  }
  return JSON.stringify(a);
};

let guard = 0;
let printed = false;
while (!ad.isOver() && guard < 500) {
  guard += 1;
  const st = await ad.readState();
  const acts = enumerateActions(st, ruleset);
  if (acts.length === 0) break;
  const inTurn = st.turn === TURNT;
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic');
  const pick = argmaxIndex(scores);
  const act = actions[pick] ?? acts.find((x) => x.type === 'END_TURN') ?? acts[0];

  if (inTurn) {
    printed = true;
    const leader = acts.filter((a) => a.type === 'ATTACK' && a.targetKind === 'LEADER');
    const lb = leader.reduce((s, a) => s + (Number(st.me.board?.[a.attackerIndex]?.attack) || 0), 0);
    console.log(`\n--- turn ${st.turn} · 我方 HP ${st.me.health} · 敌方 HP ${st.opponent.health} · lb=${lb} ---`);
    console.log(`我方场面: ${(st.me.board ?? []).map((u) => `${u.name}(${u.attack}/${u.health}${u.canAttack === false ? ',不可攻' : ''})`).join(' | ') || '空'}`);
    console.log(`敌方场面: ${(st.opponent.board ?? []).map((u) => `${u.name}(${u.attack}/${u.health})`).join(' | ') || '空'}`);
    console.log(`可打脸 ${leader.length} 个：${leader.map((a) => `${st.me.board?.[a.attackerIndex]?.name}=${st.me.board?.[a.attackerIndex]?.attack}`).join(', ') || '无'}`);
    const top = actions.map((a, i) => ({ a, s: scores[i] })).sort((x, y) => y.s - x.s).slice(0, 5);
    console.log('前 5 候选：');
    for (const t of top) console.log(`   ${t.s.toFixed(2).padStart(8)}  ${describe(t.a, st)}`);
    console.log(`>> 选择: ${describe(act, st)}  (score ${scores[pick]?.toFixed(2)})`);
  }
  await ad.doAction(act);
}
if (!printed) console.log(`没走到 turn ${TURNT}`);
console.log(`\n结局: 我方 ${(await ad.readState()).me.health} / 敌方 ${(await ad.readState()).opponent.health}`);
