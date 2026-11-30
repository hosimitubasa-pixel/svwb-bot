// 【诊断】为什么场上有『神域的物证』且有余费时，A4 不启动它？
//
// 背景：按回合统计，t15 平均场格 4.67/5，其中护符 3.83 —— 拆开是
//   在场证物 1.83 + 非证物护符 2.00（正好是「这套卡组的护符最多 2 格」）。
// 也就是说满场不是「护符太多」，而是**该消掉的证物没消**。
// 证物启动 = 1 费换「抽 1 张 + 腾 1 格」，双收益；而满场回合平均还余 2.88 PP。
//
// 本探针要回答：决策层是「没看到这个候选」还是「看到了但打分不高」。
// 复刻 bench 的 r12mix1（steps 12 + Φ 权重 + Φ@λ=1·V 叶值），逐决策点记账。
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : dflt;
};

const RULESET = await loadRuleset();
const lib = await loadCards();
rememberEffects(lib);
const deckLib = loadDecks();
const deck = deckLib.decks[63];

const GAMES = Number(arg('--games', 8)) || 8;
const SEEDS = String(arg('--seeds', '20260101,20260102,20260103,20260104')).split(',').map((s) => s.trim());

// ---- 复刻 A4 r12mix1 的 opts ----
const W = resolvePhi(deck);
const KEY_CARDS = resolvePhiKeyCards(deck);
const LEAF = { weights: W, keywords: KEYWORD_VALUE };
const A4_OPTS = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: 12,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KEY_CARDS }, null);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, LEAF) + 1 * v;
  },
};
const OPP_OPTS = { keywords: KEYWORD_VALUE };
const oppDecider = (st) => {
  const { actions, scores } = scoreCandidates(st, RULESET, 'heuristic', OPP_OPTS);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

// ---- 证据护符识别：投影里 cardId 未必在，故 name / tribe 兜底 ----
const EVIDENCE_ID = '90001210';
const isEvidenceObj = (u) => {
  if (!u) return false;
  if (String(u.cardId ?? '') === EVIDENCE_ID) return true;
  if (String(u.name ?? '').includes('物证')) return true;
  return Array.isArray(u.tribe) && u.tribe.includes('证据');
};
const evidenceCount = (st) => (st?.me?.amulets ?? []).filter(isEvidenceObj).length;
const isEvAct = (a, st) => {
  if (String(a?.type ?? '') !== 'ACTIVATE') return false;
  if (String(a?.cardId ?? '') === EVIDENCE_ID) return true;
  return isEvidenceObj((st?.me?.amulets ?? [])[a?.amuletIndex]);
};
const labelOf = (a) => {
  if (!a) return '?';
  if (a.type === 'PLAY_CARD') return `PLAY:${a.cardId ?? a.handIndex}`;
  if (a.type === 'ACTIVATE') return `ACT:${a.cardId ?? a.amuletIndex}`;
  if (a.type === 'ATTACK') return `ATK:${a.targetKind === 'LEADER' ? '脸' : '随从'}`;
  return a.type;
};

const S = {
  points: 0,        // 「场上有证物 且 余费≥1」的决策点
  noCand: 0,        // 其中枚举里根本没有 ACTIVATE(证物) 候选
  pickEv: 0,        // 选中了证物启动
  missTypes: new Map(),
  dSum: 0, dN: 0,   // 证物启动分 − 最高分（miss 时）
  ppSum: 0,         // miss 时的余费合计
  byTurn: new Map(),
  evAtPick: 0,
};

function tally(st) {
  const ev = evidenceCount(st);
  const pp = Number(st?.me?.resource ?? 0) || 0;
  if (ev <= 0 || pp < 1) return null;
  const { actions, scores } = scoreCandidatesRollout(st, RULESET, A4_OPTS);
  if (!actions?.length) return null;
  const best = argmaxIndex(scores);
  const evIdx = actions.findIndex((a) => isEvAct(a, st));
  const turn = Number(st?.turn ?? 0) || 0;
  const bucket = turn <= 7 ? 't1-7' : turn <= 11 ? 't8-11' : 't12+';
  const b = S.byTurn.get(bucket) ?? { n: 0, pick: 0, miss: 0 };
  S.points += 1;
  S.evAtPick += ev;
  b.n += 1;
  if (evIdx < 0) { S.noCand += 1; S.byTurn.set(bucket, b); return actions[best]; }
  if (evIdx === best) {
    S.pickEv += 1;
    b.pick += 1;
    S.byTurn.set(bucket, b);
    return actions[best];
  }
  b.miss += 1;
  S.byTurn.set(bucket, b);
  const key = labelOf(actions[best]);
  S.missTypes.set(key, (S.missTypes.get(key) ?? 0) + 1);
  S.dSum += Number(scores[evIdx]) - Number(scores[best]);
  S.dN += 1;
  S.ppSum += pp;
  return actions[best];
}

const pct = (a, b) => (b > 0 ? `${((a / b) * 100).toFixed(1)}%` : '-');

console.log(`探针：A4(r12mix1) 决策点上的「证据护符启动」取舍 —— ${GAMES} 局 × ${SEEDS.length} seed`);

for (const seed of SEEDS) {
  for (let gi = 0; gi < GAMES; gi += 1) {
    const ad = createMockAdapter({
      ruleset: RULESET,
      cards: lib,
      decks: [deck, deck],
      seed: (((Number(seed) >>> 0) * 7919) + gi * 104729 + 13) >>> 0,
      gameId: `evc-${seed}-${gi}`,
      maxTurns: 40,
      opponentDecider: oppDecider,
    });
    let guard = 0;
    while (!ad.isOver() && guard < 400) {
      guard += 1;
      const st = await ad.readState();
      if (!st || st.activePlayer !== 'me') break;
      const acts = tally(st);
      if (!acts) {
        const { actions, scores } = scoreCandidatesRollout(st, RULESET, A4_OPTS);
        const r = await ad.doAction(actions?.[argmaxIndex(scores)] ?? { type: 'END_TURN' });
        if (!r?.ok) break;
        continue;
      }
      const r = await ad.doAction(acts);
      if (!r?.ok) break;
    }
    S.games += 1;
  }
  console.log(`  seed ${seed} 完成（累计 ${S.games} 局）`);
}

console.log('\n=== 「场上≥1 张证物 且 余费≥1」的决策点 ===');
console.log(`  决策点总数              ${S.points}`);
console.log(`  其中平均在场证物        ${(S.evAtPick / Math.max(1, S.points)).toFixed(2)} 张`);
console.log(`  枚举里没有 ACT(证物)    ${S.noCand}  (${pct(S.noCand, S.points)})`);
console.log(`  选中了证物启动          ${S.pickEv}  (${pct(S.pickEv, S.points)})`);
console.log(`  有候选但没选            ${S.dN}  (${pct(S.dN, S.points)})`);

if (S.dN > 0) {
  console.log(`\n  没选时证物启动落后最高分：平均 ${(S.dSum / S.dN).toFixed(2)} 分`);
  console.log(`  没选时平均余费 ${(S.ppSum / S.dN).toFixed(2)} PP`);
  console.log('\n  没选时「最高分动作」是什么：');
  for (const [k, c] of [...S.missTypes.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`    ${String(c).padStart(4)}  ${pct(c, S.dN).padStart(6)}  ${k}`);
  }
}

console.log('\n  按回合段：');
for (const k of ['t1-7', 't8-11', 't12+']) {
  const b = S.byTurn.get(k);
  if (!b) continue;
  console.log(`    ${k.padEnd(6)} 点 ${String(b.n).padStart(4)}   选中 ${pct(b.pick, b.n).padStart(6)}   没选 ${pct(b.miss, b.n).padStart(6)}`);
}
