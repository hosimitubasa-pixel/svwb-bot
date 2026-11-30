// 【A6 诊断】solveTurn 为什么实际只走 2 层？
//
// 现象（logs/tmp_d_diag.json）：未超预算的决策点平均 nodes 64、depth 2.1。
// 两个竞争假设：
//   H1 预算太小 —— 800 节点不够展开 3 层
//   H2 幸存者偏差 —— 树大的局面全在 800 节点撑爆并 abort，剩下的样本本身树小
// 本探针把「剩余 PP / 手牌数 / 首步分支数 / 每节点分支数」拆开测量，
// 并做 nodeCap 扫描（800 → 3200 → 12800 → 51200）看 depth 到底被谁卡住。
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { solveTurn } from '../../src/decide/deepsearch.js';
import { TUNED_VALUE } from '../../src/decide/heuristic.js';

const RULESET = await loadRuleset();
const lib = await loadCards();
rememberEffects(lib);
const decks = loadDecks();

// deck 63 的 Φ 权重（与 phiLearnedValue 的 Φ 部分一致，V 项此处不接）
const W = { ...TUNED_VALUE, sigilWeight: 1.5, boostWeight: 0, evolveBias: 6, wastePenalty: 40 };

// 一条典型中期手牌：1/2/3/4 费各一张 + 1 张 8 费终端
const HAND = ['10031310', '10732310', '10732110', '11032110', '11034120'];

const mk = async (pp, hand) => {
  const ad = createMockAdapter({
    ruleset: RULESET, cards: lib, decks: [decks.decks[63], decks.decks[0]], seed: 'dp', gameId: 'dp',
  });
  ad.clearHand('me');
  ad.clearHand('opponent');
  ad.clearBoard('me');
  ad.clearBoard('opponent');
  ad.setResourceTo('me', pp);
  for (const id of hand) ad.putInHand('me', id);
  // 我方 2 个可攻击随从，对手 1 个随从 ⇒ 攻击分支也存在
  ad.putUnit('me', '10731120');
  ad.putUnit('me', '10732110');
  ad.putUnit('opponent', '10731120');
  return ad;
};

/** 每层平均分支：沿最左侧路径逐层展开，统计 enumerateActions 的非 END_TURN 数。 */
const branchProfile = (st, depth) => {
  const out = [];
  let cur = st;
  for (let d = 0; d < depth; d += 1) {
    const acts = enumerateActions(cur, RULESET).filter((a) => a?.type !== 'END_TURN');
    out.push(acts.length);
    if (acts.length === 0) break;
    cur = applyActionLocally(cur, acts[0], RULESET);
  }
  return out;
};

console.log('剩余PP  手牌  首步分支  每层分支(最左路径)          solveTurn(nodes/depth/aborted)   ms');
for (const pp of [0, 2, 4, 6, 8, 10]) {
  const ad = await mk(pp, HAND);
  const st = await ad.readState();
  const first = enumerateActions(st, RULESET).filter((a) => a?.type !== 'END_TURN').length;
  const prof = branchProfile(st, 5);
  const t0 = Date.now();
  const r = solveTurn(st, RULESET, { nodeCap: 800, valueFn: (s) => 0 });
  const ms = Date.now() - t0;
  console.log(
    `${String(pp).padStart(6)}  ${HAND.length}     ${String(first).padStart(4)}     ` +
    `${prof.join(' × ').padEnd(24)}  ${String(r.nodes).padStart(5)}/${String(r.depth).padStart(2)}/${String(r.aborted).padEnd(5)}  ${ms}`,
  );
}

// ── nodeCap 扫描：depth 到底被预算还是被局面卡住 ──────────────
console.log('\nPP=6 时提高预算：');
const ad6 = await mk(6, HAND);
const st6 = await ad6.readState();
for (const cap of [800, 3200, 12800, 51200, 204800]) {
  const t0 = Date.now();
  const r = solveTurn(st6, RULESET, { nodeCap: cap, valueFn: (s) => 0 });
  const ms = Date.now() - t0;
  console.log(`  nodeCap ${String(cap).padStart(7)} ⇒ nodes ${String(r.nodes).padStart(7)}  depth ${String(r.depth).padStart(2)}  aborted ${String(r.aborted).padEnd(5)}  ${String(ms).padStart(5)} ms`);
}

// ── 「满手满场」：真实对局里 abort 的那一档 ───────────────────
// 回合前段 = 手牌最多 + 我方随从最多（每个随从 × 每个目标 = 攻击分支），
// 这才是 nodeCap 800 真正撑不住的局面。
console.log('\n满手(6张) + 满场(4随从) + PP=10：');
const FULL_HAND = ['10031310', '10732310', '10732110', '11032110', '11034110', '11034120'];
const adFull = createMockAdapter({
  ruleset: RULESET, cards: lib, decks: [decks.decks[63], decks.decks[0]], seed: 'df', gameId: 'df',
});
adFull.clearHand('me');
adFull.clearHand('opponent');
adFull.clearBoard('me');
adFull.clearBoard('opponent');
adFull.setResourceTo('me', 10);
for (const id of FULL_HAND) adFull.putInHand('me', id);
for (let i = 0; i < 4; i += 1) adFull.putUnit('me', '10731120');
for (let i = 0; i < 2; i += 1) adFull.putUnit('opponent', '10731120');
const stFull = await adFull.readState();
console.log(`  首步分支 ${enumerateActions(stFull, RULESET).filter((a) => a?.type !== 'END_TURN').length}`);
for (const cap of [800, 3200, 12800, 51200]) {
  const t0 = Date.now();
  const r = solveTurn(stFull, RULESET, { nodeCap: cap, valueFn: (s) => 0 });
  const ms = Date.now() - t0;
  console.log(`  nodeCap ${String(cap).padStart(7)} ⇒ nodes ${String(r.nodes).padStart(7)}  depth ${String(r.depth).padStart(2)}  aborted ${String(r.aborted).padEnd(5)}  ${String(ms).padStart(5)} ms`);
}

// ── 全手牌可支付（10 PP、5 张牌）的最坏情况 ─────────────────
console.log('\nPP=10 时提高预算：');
const ad10 = await mk(10, HAND);
const st10 = await ad10.readState();
for (const cap of [800, 3200, 12800, 51200, 204800]) {
  const t0 = Date.now();
  const r = solveTurn(st10, RULESET, { nodeCap: cap, valueFn: (s) => 0 });
  const ms = Date.now() - t0;
  console.log(`  nodeCap ${String(cap).padStart(7)} ⇒ nodes ${String(r.nodes).padStart(7)}  depth ${String(r.depth).padStart(2)}  aborted ${String(r.aborted).padEnd(5)}  ${String(ms).padStart(5)} ms`);
}
