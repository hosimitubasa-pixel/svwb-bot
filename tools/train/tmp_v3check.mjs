// Φ v3 自检（三项）：
//   1. 维度/索引是否正确（34 维，terminal 仍在 31）
//   2. 旧 32 维表经「前缀 + 补零」升级后，分数与加权只有前 32 维时**逐位相同**
//      —— 新维塞任意极端输入都不该改变打分，这是 128/129/11 三张表不用重训的全部依据
//   3. E 段两维在真实对局里是否**非稀疏**（v3=37 的教训：0.7% 非零的维线性模型学不会）
import { PHI_VECTOR_NAMES, PHI_VECTOR_DIM, PHI_VECTOR_VERSION, PHI_VECTOR_IDX, phiVector } from '../../src/decide/phi-vector.js';
import { loadPhiModel, phiLearnedScore } from '../../src/decide/phi-learned.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates } from '../../src/decide/search.js';

const I_COMBO = PHI_VECTOR_IDX['x.combo'];
const I_BODY = PHI_VECTOR_IDX['x.myDeckFollowerBody'];
const I_TERM = PHI_VECTOR_IDX['x.terminal'];
console.log(`[1] VERSION=${PHI_VECTOR_VERSION} DIM=${PHI_VECTOR_DIM} 末三维=${PHI_VECTOR_NAMES.slice(-3).join('|')}`);
console.log(`    combo=${I_COMBO} body=${I_BODY} terminal=${I_TERM}`);
if (PHI_VECTOR_DIM !== 34 || I_TERM !== 31 || I_COMBO !== 32 || I_BODY !== 33) throw new Error('维度/索引不合预期');

// ---- 2. 旧表兼容 ----
const url = new URL('../../data/phi-learned-d11-blend-pw.json', import.meta.url);
const model = loadPhiModel(url);
const meta = model.meta;
console.log(`[2] 旧表 grownFrom=${meta.grownFrom} a.length=${model.a.length} c=${model.c}`);
if (model.a.length !== PHI_VECTOR_DIM) throw new Error('a 长度未补齐');
// 手算：只用前 32 维的 v2 公式
let manual = meta.b;
for (let i = 0; i < meta.grownFrom; i += 1) {
  const sd = Math.abs(meta.sd[i]) < 1e-6 ? 1e-6 : meta.sd[i];
  manual += (meta.w[i] / sd) * (0 - meta.mu[i]); // x_i 全 0
}
// 全零输入 + 新维极端值
const probe = new Float32Array(PHI_VECTOR_DIM);
probe[I_COMBO] = 123;
probe[I_BODY] = -4567;
const got = phiLearnedScore(probe, model);
console.log(`    手算(v2 口径, 全零输入)=${manual.toFixed(10)}  打分(新维塞极端值)=${got.toFixed(10)}  diff=${Math.abs(manual - got).toExponential(2)}`);
if (Math.abs(manual - got) > 1e-9) throw new Error('旧表升级后分数漂移');

// ---- 3. 真打几局，量 E 段 ----
const { decks } = await loadDecks();
const cardsDb = await loadCards();
const ruleset = await loadRuleset();
const deck = decks[11];
const stat = { games: 0, steps: 0, comboNonZero: 0, comboMax: 0, bodyMin: Infinity, bodyMax: 0, bodyNonZero: 0, bodyGrow: 0 };
for (let gid = 0; gid < 3; gid += 1) {
  const ad = createMockAdapter({
    ruleset,
    cards: cardsDb,
    decks: [deck, deck],
    seed: 77001 + gid * 6151,
    gameId: `v3chk-${gid}`,
    maxTurns: 40,
    mySeat: gid % 2 === 0 ? 'first' : 'second',
    opponentDecider: (st, rs) => {
      const { actions, scores } = scoreCandidates(st, rs, 'heuristic');
      if (!actions?.length) return { type: 'END_TURN' };
      let bi = 0;
      for (let i = 1; i < scores.length; i += 1) if (scores[i] > scores[bi]) bi = i;
      return actions[bi];
    },
  });
  let firstBody = null;
  for (let step = 0; step < 900; step += 1) {
    if (ad.isOver()) break;
    const st = await ad.readState();
    if (st?.activePlayer === 'me') {
      const v = phiVector(st, {});
      const c = v[I_COMBO];
      const b = v[I_BODY];
      stat.steps += 1;
      if (c > 0) stat.comboNonZero += 1;
      if (c > stat.comboMax) stat.comboMax = c;
      if (b > 0) stat.bodyNonZero += 1;
      if (firstBody == null && b > 0) firstBody = b;
      if (b > 0) { stat.bodyMin = Math.min(stat.bodyMin, b); stat.bodyMax = Math.max(stat.bodyMax, b); }
    }
    const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic');
    if (!actions?.length) break;
    let bi = 0;
    for (let i = 1; i < scores.length; i += 1) if (scores[i] > scores[bi]) bi = i;
    const r = await ad.doAction(actions[bi]);
    if (!r?.ok) break;
  }
  stat.games += 1;
}
const pct = (a, b) => (b ? ((100 * a) / b).toFixed(1) : '0.0');
console.log(`[3] 我方步数=${stat.steps}  games=${stat.games}`);
console.log(`    x.combo     非零 ${pct(stat.comboNonZero, stat.steps)}%  max=${stat.comboMax}`);
console.log(`    x.deckBody  均非零 ${pct(stat.bodyNonZero, stat.steps)}%  区间 [${stat.bodyMin}, ${stat.bodyMax}]`);
