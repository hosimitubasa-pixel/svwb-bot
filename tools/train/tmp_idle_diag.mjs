// 「为什么不出牌分更高」逐维拆解器。
//
// 复现一局输局，停在指定回合，把每个候选的**叶子**（rollout 12 步后的终局面）
// 拆成三层看：
//   1. 原始 state 摘要（血量/场面/手牌/资源/增幅计数）
//   2. Φ 32 维的逐维值，以及与 END_TURN 叶子的逐维差
//   3. V = Σ a_i·φ_i + c 的逐维贡献，以及与 END_TURN 的贡献差
// 差最大的维度就是「让收手占便宜」的那个属性。
//
// 用法：node tools/train/tmp_idle_diag.mjs --seed 20315534 --steps 2,3,4
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { applyActionLocally } from '../../src/core/legality.js';
import { rolloutTo } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { effectsOf } from '../../src/core/effects.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { phiVector, PHI_VECTOR_NAMES, PHI_VECTOR_DIM } from '../../src/decide/phi-vector.js';
import { loadPhiModel, learnedPhiValue, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 63));
const OPP = Number(arg('opp-deck', 0));
const BASE = Number(arg('seed', 20315534));
const STEPS = String(arg('steps', '2,3,4')).split(',').map((x) => Number(x.trim()));
const MAXT = Number(arg('max-turns', 40));
const LAM = Number(arg('mix-lambda', 1));
const BWV = arg('boost-weight', undefined);

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W0 = resolvePhi(deck);
const W = BWV === undefined ? W0 : { ...W0, boostWeight: Number(BWV) };
const KC = resolvePhiKeyCards(deck);
const model = loadPhiModel();

const opts = { keywords: KEYWORD_VALUE, weights: W, steps: 12 };

const nm = (x) => {
  if (!x) return '?';
  const t = x.type ?? '?';
  if (t === 'END_TURN') return 'END_TURN';
  const who = x.name ? `(${x.name})` : (x.cardId != null ? `:${x.cardId}` : '');
  const tgt = x.targetUid != null ? `->u${x.targetUid}` : '';
  return `${t}${who}${tgt}`;
};
const unitStr = (u) => `${u.name ?? u.cardId}(${u.atk ?? u.attack ?? '?'}/${u.hp ?? u.health ?? '?'})`;
const boardStr = (b) => (Array.isArray(b) && b.length ? b.map(unitStr).join(' ') : '-');
const stStr = (s) => `我 HP${s.me.health} PP${s.me.resource ?? '?'}/${s.me.maxResource} 手${s.me.handCount}`
  + ` 土${s.me.earthRiteFired ?? 0} 场[${boardStr(s.me.board)}]`
  + ` | 敌 HP${s.opponent.health} 手${s.opponent.handCount} 场[${boardStr(s.opponent.board)}]`;

// 叶子拆解：Φ 向量 + V 逐维贡献 + positionValue 总分
function dissect(leaf) {
  const phi = phiVector(leaf, { weights: W, keyCards: KC });
  const vRaw = learnedPhiValue(leaf, { weights: W, keyCards: KC }, model);
  const terminal = Math.abs(vRaw) >= PHI_LEARNED_TERMINAL;
  const contrib = new Float64Array(PHI_VECTOR_DIM);
  if (!terminal) for (let i = 0; i < PHI_VECTOR_DIM; i += 1) contrib[i] = model.a[i] * phi[i];
  const pos = positionValue(leaf, { weights: W, keywords: KEYWORD_VALUE });
  return { phi, contrib, pos, vRaw, terminal };
}

const env = new VectorEnv({
  ruleset,
  cards,
  deckPool: [deck, oppDeck],
  cardIdx,
  numEnvs: 1,
  seed: BASE,
  maxTurns: MAXT,
  deckMode: 'vsPool',
});
await env.observe();

let step = 0;
let over = null;
for (; step < 5000; step += 1) {
  const st = env.stateAt[0];
  const acts = env.actions[0];
  if (!st || !Array.isArray(acts) || acts.length === 0) break;
  const stN = step;

  if (STEPS.includes(stN)) {
    console.log(`\n${'='.repeat(78)}`);
    console.log(`【决策点 #${stN}】${stStr(st)}  候选${acts.length}`);
    console.log('='.repeat(78));
    if (Array.isArray(st.me.hand)) {
      const dump = st.me.hand.map((c) => {
        const n = Number(c?.counters?.spellboost ?? c?.counters?.['魔力增幅'] ?? 0) || 0;
        const kw = JSON.stringify(effectsOf(c) ?? {});
        const hasSb = /spellboost/.test(kw);
        return `${c?.name ?? c?.cardId}:${n}${hasSb ? '*' : ''}`;
      });
      console.log(`   手牌增幅明细(*=卡面有魔力增幅收益)：${dump.join('  ')}`);
      console.log(`   [原型] ${JSON.stringify(st.me.hand.find((c) => /spellboost/.test(JSON.stringify(effectsOf(c) ?? {}))) ?? null)}`);
    }

    const rows = [];
    for (let i = 0; i < acts.length; i += 1) {
      let next;
      try { next = applyActionLocally(st, acts[i], ruleset); } catch { next = st; }
      const rolled = rolloutTo(next, ruleset, opts);
      const leaf = rolled.state;
      const d = dissect(leaf);
      const sc = d.terminal ? d.vRaw : d.pos + LAM * d.vRaw;
      rows.push({ i, name: nm(acts[i]), leaf, d, sc, rolledSteps: rolled.steps });
    }
    rows.sort((x, y) => y.sc - x.sc);

    console.log('\n-- 叶子概览（按最终分排序）--');
    for (const r of rows) {
      console.log(`  ${r.name.padEnd(28)} 分=${r.sc.toFixed(1).padStart(8)}`
        + `  Φ=${r.d.pos.toFixed(1).padStart(8)}  V=${r.d.vRaw.toFixed(1).padStart(8)}`
        + `  步数=${r.rolledSteps}  ${stStr(r.leaf)}`);
    }

    const base = rows[0];
    const endRow = rows.find((r) => r.name === 'END_TURN') ?? base;
    if (endRow !== base) {
      console.log(`\n-- 与 END_TURN 叶子的逐维差（TOP 8，正=该项更偏向 ${base.name}）--`);
      console.log(`   ${base.name}: 分=${base.sc.toFixed(1)}  Φ=${base.d.pos.toFixed(1)}  V=${base.d.vRaw.toFixed(1)}`);
      console.log(`   END_TURN : 分=${endRow.sc.toFixed(1)}  Φ=${endRow.d.pos.toFixed(1)}  V=${endRow.d.vRaw.toFixed(1)}`);
      console.log(`   差值：分差=${(base.sc - endRow.sc).toFixed(1)}   Φ差=${(base.d.pos - endRow.d.pos).toFixed(1)}`
        + `   V差=${(base.d.vRaw - endRow.d.vRaw).toFixed(1)}`);
      const dd = [];
      for (let i = 0; i < PHI_VECTOR_DIM; i += 1) {
        dd.push({ i, n: PHI_VECTOR_NAMES[i], v: base.d.phi[i] - endRow.d.phi[i], c: base.d.contrib[i] - endRow.d.contrib[i] });
      }
      const byPhi = [...dd].sort((a, b) => Math.abs(b.v) - Math.abs(a.v)).slice(0, 8);
      console.log('   Φ 维度差：');
      for (const x of byPhi) {
        console.log(`     ${String(x.i).padStart(2)} ${x.n.padEnd(22)} ΔΦ=${x.v.toFixed(3).padStart(9)}`
          + `   ΔV贡献=${x.c.toFixed(2).padStart(8)}  (a=${model.a[x.i].toFixed(4)})`);
      }
      const byV = [...dd].sort((a, b) => Math.abs(b.c) - Math.abs(a.c)).slice(0, 8);
      console.log('   V 贡献差：');
      for (const x of byV) {
        console.log(`     ${String(x.i).padStart(2)} ${x.n.padEnd(22)} ΔV贡献=${x.c.toFixed(2).padStart(8)}`
          + `   ΔΦ=${x.v.toFixed(3).padStart(9)}  (a=${model.a[x.i].toFixed(4)})`);
      }
    }

    if (base.name === 'END_TURN') {
      console.log(`\n-- 收手胜出：逐维拆解 END_TURN 叶子 vs 次优 ${rows[1]?.name ?? '-'} --`);
      const sec = rows[1];
      if (sec) {
        const dd = [];
        for (let i = 0; i < PHI_VECTOR_DIM; i += 1) {
          dd.push({ i, n: PHI_VECTOR_NAMES[i], v: endRow.d.phi[i] - sec.d.phi[i], c: endRow.d.contrib[i] - sec.d.contrib[i] });
        }
        console.log(`   END_TURN 叶子 ${stStr(endRow.leaf)}`);
        console.log(`   ${sec.name} 叶子 ${stStr(sec.leaf)}`);
        const hd = (h) => (Array.isArray(h) ? h.map((c) => {
          const n = Number(c?.counters?.spellboost ?? c?.counters?.['魔力增幅'] ?? 0) || 0;
          return `${(c?.name ?? c?.cardId)}:${n}`;
        }).join(' ') : '-');
        console.log(`   收手侧手牌(${endRow.leaf.me.hand?.length ?? 0})：${hd(endRow.leaf.me.hand)}`);
        console.log(`   出牌侧手牌(${sec.leaf.me.hand?.length ?? 0})：${hd(sec.leaf.me.hand)}`);
        console.log(`   收手侧 counters 全量：${JSON.stringify(endRow.leaf.me.hand?.map((c) => c?.counters) ?? null)}`);
        console.log(`   出牌侧 counters 全量：${JSON.stringify(sec.leaf.me.hand?.map((c) => c?.counters) ?? null)}`);
        const byV = [...dd].sort((a, b) => Math.abs(b.c) - Math.abs(a.c)).slice(0, 10);
        for (const x of byV) {
          console.log(`     ${String(x.i).padStart(2)} ${x.n.padEnd(22)} ΔΦ(收手-出牌)=${x.v.toFixed(3).padStart(9)}`
            + `   ΔV贡献=${x.c.toFixed(2).padStart(8)}  (a=${model.a[x.i].toFixed(4)})`);
        }
      }
    }
  }

  // 推进：用「收手不够就照日志里的选择」不现实，这里直接按 END_TURN 优先的固定策略推进
  // 也行不通——必须复现原轨迹才停在同一局面。所以简单起见：按 mix 策略推进
  // （与 tmp_loss_log 的 r12mix1 完全同口径），才能落在同一组决策点上。
  const { scoreCandidatesRollout } = await import('../../src/decide/rollout.js');
  const mixOpts = {
    ...opts,
    valueFn: (s) => {
      const v = learnedPhiValue(s, { weights: W, keyCards: KC }, model);
      if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
      return positionValue(s, { weights: W, keywords: KEYWORD_VALUE }) + LAM * v;
    },
  };
  const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
  let best = 0;
  for (let i = 1; i < scores.length; i += 1) if (scores[i] > scores[best]) best = i;
  let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(actions[best]));
  if (a < 0) a = acts.findIndex((x) => x?.type === 'END_TURN');
  if (a < 0) a = acts.length - 1;
  const res = await env.step([a]);
  over = res.termReason[0];
  await env.observe();
  if (over !== null) { console.log(`\n[对局结束] step=${step} winner=${over}`); break; }
}
