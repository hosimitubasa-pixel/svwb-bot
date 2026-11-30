// 验证 `applyActionLocally` 会不会污染传入的父 state。
//
// 为什么必须单独测这件事：turn-ends.js 为了算「解场最少要多少费」（资源账本剪枝）
// 会把同一节点的所有动作**先全部 apply 一遍收集子局面**，再逐个递归。如果 apply
// 会就地改写父 state，那么第二个及以后的子局面就是在前一个动作的残局上算出来的，
// 整个搜索的语义就废了。之前已经实测过「跨决策点」的污染（靠入口 snapshot 兜住），
// 这里专门验「同一父节点内连续 apply」这一档。
//
// 判据：
//   ref[i] = 在父 state 的**独立深拷**上 apply 第 i 个动作
//   got[i] = 在**同一个**父 state 上连续 apply 第 0..i 个动作
//   要求 ref[i] === got[i] 全部成立，且父 state 自身 hash 前后不变。
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { hashState, snapshotState, assessThreat } from '../../src/decide/turn-ends.js';

const argv = process.argv.slice(2);
const num = (k, d) => (argv.includes(k) ? Number(argv[argv.indexOf(k) + 1]) : d);
const GAMES = num('--games', 3);
const PER_GAME = num('--samples', 3);
const MIN_TURN = num('--min-turn', 3);
const MAX_ACTS = num('--max-acts', 14);

const ruleset = await loadRuleset();
const cards = loadCards();
rememberEffects(cards);
const deckLib = loadDecks();
const deck = deckLib.decks[63];

const endTurnName = (() => {
  for (const [k, v] of Object.entries(ruleset.raw?.actionTypes ?? {})) {
    if (!k.startsWith('_') && v?.alwaysLegal) return k;
  }
  return 'END_TURN';
})();

const baseDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: endTurnName };
};

const byClass = new Map();
for (const d of deckLib.decks) if (!byClass.has(d.class)) byClass.set(d.class, d);
const foePool = [...byClass.values()];

let checked = 0;
let diverged = 0;
let parentChanged = 0;
const bad = [];

for (let gi = 0; gi < GAMES; gi += 1) {
  const seed = (20260301 * 1000 + gi * 7919) >>> 0;
  const me = gi % 2 === 0 ? 'first' : 'second';
  const foe = foePool[gi % foePool.length];
  const ad = createMockAdapter({
    ruleset, cards, decks: [deck, foe], seed, mySeat: me, maxTurns: 40, opponentDecider: baseDecider,
  });
  let guard = 0;
  let taken = 0;
  while (!ad.isOver() && guard < 400 && taken < PER_GAME) {
    guard += 1;
    const st = await ad.readState();
    const acts = enumerateActions(st, ruleset);
    if (!acts.length) break;
    const real = acts.filter((a) => a?.type !== endTurnName).slice(0, MAX_ACTS);
    const t = assessThreat(st);
    if ((Number(st?.turn) || 0) >= MIN_TURN && real.length >= 2) {
      taken += 1;
      const rootHash = hashState(st);
      // 参照：每个动作各用一份独立深拷
      const ref = real.map((a) => {
        try {
          return hashState(applyActionLocally(snapshotState(st), a, ruleset));
        } catch {
          return 'ERR';
        }
      });
      // 待测：只拷一次，之后在同一个对象上连续 apply
      const shared = snapshotState(st);
      const got = real.map((a) => {
        try {
          return hashState(applyActionLocally(shared, a, ruleset));
        } catch {
          return 'ERR';
        }
      });
      const afterHash = hashState(shared);
      if (afterHash !== rootHash) parentChanged += 1;
      for (let i = 0; i < ref.length; i += 1) {
        checked += 1;
        if (ref[i] !== got[i]) {
          diverged += 1;
          if (bad.length < 6) {
            bad.push({
              turn: Number(st?.turn) || 0,
              idx: i,
              act: real[i]?.type,
              card: real[i]?.cardId ?? '',
              threat: `${t.threatAtk}/${t.myHp}`,
            });
          }
        }
      }
      // 让对局继续（用 heuristic 决策走一步，避免只测同一点）
      const step = baseDecider(st, ruleset);
      await ad.doAction(step);
      continue;
    }
    const step = baseDecider(st, ruleset);
    await ad.doAction(step);
  }

  process.stdout.write(`  game ${gi + 1}/${GAMES}  累计 ${checked} 个子局面\n`);
}

process.stdout.write(`\n=== applyActionLocally 污染检查 ===\n`);
process.stdout.write(`  子局面总数 ${checked}\n`);
process.stdout.write(`  与独立深拷不一致 ${diverged}${diverged === 0 ? '  ✅ 无污染' : '  ❌ 有污染'}\n`);
process.stdout.write(`  父 state 自身被改写 ${parentChanged} 次\n`);
for (const b of bad) {
  process.stdout.write(`    t${b.turn} #${b.idx} ${b.act} ${b.card} 威胁${b.threat}\n`);
}
