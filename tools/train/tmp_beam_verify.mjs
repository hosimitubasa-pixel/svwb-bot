// 【Request-D】回合内束搜索（scoreCandidatesBeam）—— 机制验证。
//
// 被测对象是 A6（solveTurn 穷举）的替代形态：对每个首步候选维护 width 条前缀，
// 每层按叶值剪枝，叶值与 A4（scoreCandidatesRollout）同源
// （ensembleValue − opponentSwing·threatWeight）。A6 的病灶在 logs/tmp_d_diag.json：
// 38% 决策点超预算回退、能解开的平均只到深度 2，叶值短视 ⇒ 打不过 A4。
//
// 本探针只验**结构性事实**，不验胜率（胜率归 bench）：
//   A  深度 1 ⇒ 分数 ≡ 单步叶值，且与 A4(steps:0) 逐候选一致（同口径的最低要求）
//   B  宽度单调：width 越大每个候选的分数不减（top-w 剪枝的包含关系决定的硬性质）
//   C  深度单调：depth 越大只可能更高（记录的是 max，不是终值）
//   D  「先铺土之印 → 再打土之秘术」：A4(steps:0) 看不见的组合，束搜索能看见
//   E  束搜索不改候选顺序（下标可与 enumerateActions 直对）
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidatesRollout, scoreCandidatesBeam, BEAM_STATS } from '../../src/decide/rollout.js';
import { TUNED_VALUE } from '../../src/decide/heuristic.js';

const RULESET = await loadRuleset();
const lib = await loadCards();
rememberEffects(lib);
const decks = loadDecks();

const SNACK = '10732310'; // 暴食的零嘴 2费 mode0 = 土之印+4（无门槛）
const SWORD = '10031110'; // 闪光魔法剑士 3费 mode1 = 土之秘术_1（有门槛）
const NORMAN = '10234120'; // 精金炼金术师·诺曼 6费，三模式全 gated

const W = { ...TUNED_VALUE, sigilWeight: 1.5, boostWeight: 0, evolveBias: 6, wastePenalty: 40 };
// 病灶放大器：土印单步不计价，「铺土」这一步在 Φ 上彻底隐形
const W_NO_SIGIL = { ...W, sigilWeight: 0 };

let pass = 0;
let fail = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass += 1; else fail += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
};
const checkTrue = (label, ok, note = '') => {
  if (ok) pass += 1; else fail += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${note ? `  (${note})` : ''}`);
};

const mk = async () => {
  const ad = createMockAdapter({
    ruleset: RULESET, cards: lib, decks: [decks.decks[63], decks.decks[0]], seed: 'bm', gameId: 'bm',
  });
  ad.clearHand('me');
  ad.clearHand('opponent');
  ad.clearBoard('me');
  ad.clearBoard('opponent');
  ad.setResourceTo('me', 10);
  ad.putInHand('me', SNACK);
  ad.putInHand('me', SWORD);
  ad.putInHand('me', NORMAN);
  ad.putUnit('opponent', '10731120');
  return ad;
};

const ad = await mk();
const st = await ad.readState();
const base = { weights: W, endTurnNoApply: true };
const label = (a) => (a?.type === 'PLAY_CARD' ? `PLAY ${a.cardId} m${a.modeIndex ?? '-'}` : String(a?.type));
const argmaxOf = (r) => r.actions[r.scores.reduce((b, v, i, arr) => (v > arr[b] ? i : b), 0)];
const idxOfSnack0 = (r) => r.actions.findIndex((a) => a?.type === 'PLAY_CARD' && String(a.cardId) === SNACK && a.modeIndex === 0);

// ── A 深度 1 必须退化成单步叶值 ─────────────────────────────
const a4s0 = scoreCandidatesRollout(st, RULESET, { ...base, steps: 0 });
const b1d1 = scoreCandidatesBeam(st, RULESET, { ...base, beamWidth: 4, beamDepth: 1 });
check('A1 候选数与 A4 一致', b1d1.actions.length, a4s0.actions.length);
let maxDiff = 0;
for (let i = 0; i < b1d1.actions.length; i += 1) {
  const x = b1d1.scores[i];
  const y = a4s0.scores[i];
  if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
  maxDiff = Math.max(maxDiff, Math.abs(x - y));
}
checkTrue('A2 深度1 分数 ≡ A4(steps:0) 逐候选一致', maxDiff < 1e-9, `maxDiff=${maxDiff}`);

// ── B 宽度单调（top-w 剪枝的硬性质）─────────────────────────
const widths = [1, 2, 4, 8];
const byWidth = widths.map((w) => scoreCandidatesBeam(st, RULESET, { ...base, beamWidth: w, beamDepth: 4 }));
let mono = true;
let worst = 0;
for (let k = 1; k < widths.length; k += 1) {
  const prev = byWidth[k - 1].scores;
  const cur = byWidth[k].scores;
  for (let i = 0; i < cur.length; i += 1) {
    if (Number.isFinite(prev[i]) && Number.isFinite(cur[i])) {
      const d = prev[i] - cur[i];
      if (d > 1e-9) {
        mono = false;
        worst = Math.max(worst, d);
      }
    }
  }
}
checkTrue('B1 宽度 1→2→4→8 分数逐候选不减', mono, `最大违规 ${worst.toFixed(6)}`);
console.log(`      零嘴 mode0 分数按宽度：${widths.map((w, k) => `${w}:${byWidth[k].scores[idxOfSnack0(byWidth[k])]?.toFixed(2) ?? 'n/a'}`).join('  ')}`);

// ── C 深度单调（记录 max，不是终值）─────────────────────────
const depths = [1, 2, 3, 4];
const byDepth = depths.map((d) => scoreCandidatesBeam(st, RULESET, { ...base, beamWidth: 8, beamDepth: d }));
let monoD = true;
let worstD = 0;
for (let k = 1; k < depths.length; k += 1) {
  const prev = byDepth[k - 1].scores;
  const cur = byDepth[k].scores;
  for (let i = 0; i < cur.length; i += 1) {
    if (Number.isFinite(prev[i]) && Number.isFinite(cur[i])) {
      const d = prev[i] - cur[i];
      if (d > 1e-9) {
        monoD = false;
        worstD = Math.max(worstD, d);
      }
    }
  }
}
checkTrue('C1 深度 1→2→3→4 分数逐候选不减', monoD, `最大违规 ${worstD.toFixed(6)}`);
const si = idxOfSnack0(byDepth[byDepth.length - 1]);
console.log(`      零嘴 mode0 分数按深度：${depths.map((d, k) => `${d}:${byDepth[k].scores[si]?.toFixed(2) ?? 'n/a'}`).join('  ')}`);

// ── D 两步组合：A4(steps:0) 看不见，束搜索能看见 ────────────
// 土印不计价 ⇒ 单步叶值上「铺土」几乎不涨分，只有把「铺完土之后诺曼的可选分支」
// 展开进来才可能抬高分数。这正是 C/A6 要解决的结构缺陷。
const ns = { ...W_NO_SIGIL };
const a4n = scoreCandidatesRollout(st, RULESET, { weights: ns, endTurnNoApply: true, steps: 0 });
const bn = scoreCandidatesBeam(st, RULESET, { weights: ns, endTurnNoApply: true, beamWidth: 8, beamDepth: 4 });
const iA = idxOfSnack0(a4n);
const iB = idxOfSnack0(bn);
check('D1 两种方式候选顺序一致（下标可比）', iA === iB && iA >= 0, true);
const sA = a4n.scores[iA];
const sB = bn.scores[iB];
checkTrue('D2 束搜索把「铺土→秘术」组合抬到单步之上', sB > sA + 1e-9, `A4(steps:0)=${sA.toFixed(2)} beam=${sB.toFixed(2)}`);
const endI = bn.actions.findIndex((x) => x?.type !== 'PLAY_CARD');
checkTrue(
  'D3 土印不计价时束搜索仍选「打牌」而不是「收手」',
  label(argmaxOf(bn)).startsWith('PLAY'),
  `END=${endI >= 0 ? bn.scores[endI].toFixed(2) : 'n/a'} argmax=${label(argmaxOf(bn))}`,
);

// ── E 顺序不变 ─────────────────────────────────────────────
const enumActs = enumerateActions(st, RULESET);
check('E1 束搜索的 actions 就是 enumerateActions 原序', bn.actions.map(label), enumActs.map(label));

console.log(`\n【D】统计：调用 ${BEAM_STATS.calls} 次，展开 ${BEAM_STATS.nodes} 节点`);
console.log(`${pass}/${pass + fail} PASS`);
process.exit(fail === 0 ? 0 : 1);
