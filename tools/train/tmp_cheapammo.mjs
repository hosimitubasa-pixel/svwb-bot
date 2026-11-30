// 审计：手里那些「被 combo 减费变便宜」的牌，到底出了多少张。
//
// 背景（用户 2026-11-26）：
//   ① 「前面的回合，有没有连击够了，还继续出 1 费，0 费的弹药。」
//   ② 「a7 让你修过连击牌序，回退了吗」
//
// `tmp_comboover.mjs` 只统计「0/1 费**卡面**牌」，回答是 0 次。但它漏了一条通道：
// **手牌被动减费**（`effects.handActive`，`src/adapter/mock-game.js` L1602-1657）。
// deck 142 里唯一一条 combo 驱动的减费是：
//
//   10913310 绯岸橙醉（4 费法术，破坏 1 随从 + 抽 1）
//     handActive.onTurnEnd.gate = {src:'counter', key:'combo', min:3}
//     handActive.onTurnEnd.cost = {delta:-1}        ← 卡面没写「回合结束前」⇒ 永久，可累积
//
// 即：**每个 combo>=3 的回合末，手上这张牌自己 -1 费，减到多少都不回头。**
// 这才是「连击够了 → 后面出便宜牌」的真实通道，而 `tmp_comboover` 的 `threshold`
// 口径把它算成「门槛牌」（它的 gate 也是 min:3），却没算成「被减费后变廉价」的牌。
//
// 本工具统计（每步决策前扫手牌投影，`cost < 卡表基准 cost` 即为已减费）：
//   · 被减费牌的种类 / 当前费 / 累计省下的费
//   · 它们被打出时的实际费用（这才是「廉价弹药」的正确口径）
//   · 单独跟 10913310 的费用轨迹
//
// 用法：
//   node tools/train/tmp_cheapammo.mjs --deck 142 --opp-deck 39 --games 4 \
//     --seeds 20260201,20260202 --node-cap 20000 --arms a4,a7 [--verbose 2]
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { buildDeployOpts, pickDeployAction, loadDeployModel } from '../../src/decide/deploy.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { enumerateActions } from '../../src/core/legality.js';
import { makeTeLeaf, makeTeOpts } from './te-defaults.mjs';

const arg = (name, dflt) => {
  const key = String(name).startsWith('--') ? String(name) : `--${name}`;
  const i = process.argv.indexOf(key);
  return i >= 0 ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('--deck', 142));
const OPP = Number(arg('--opp-deck', 39));
const GAMES = Number(arg('--games', 4));
const MAXT = Number(arg('--max-turns', 40));
const NODE_CAP = Number(arg('--node-cap', 20000));
const VERBOSE = Number(arg('--verbose', 1)) || 0;
const ARMS = String(arg('--arms', 'a7')).split(',').map((s) => s.trim()).filter(Boolean);
const SEEDS = String(arg('--seeds', '20260201,20260202'))
  .split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];

const CARD = new Map();
for (const c of cards.cards ?? []) CARD.set(String(c.id ?? c.cardId), c);
const nm = (id) => CARD.get(String(id))?.name ?? `#${id}`;
const baseCost = (id) => Number(CARD.get(String(id))?.cost) || 0;

const model = (() => {
  try {
    return loadDeployModel(MAIN).model;
  } catch {
    return null;
  }
})();
const opts = buildDeployOpts(deck, model);
const oppOpts = { weights: resolvePhi(oppDeck), phi: resolvePhi(oppDeck) };
const te = makeTeLeaf(opts.valueFn, {});
const a7Opts = makeTeOpts(te.valueFn, { nodeCap: NODE_CAP, drawCap: 2, oppBoardAtkPenalty: 0 });

const oppDecide = (st) => {
  const acts = Array.isArray(st?.myActions) ? st.myActions : [];
  if (acts.length === 0) return { type: 'END_TURN' };
  return pickDeployAction(st, ruleset, oppOpts) ?? acts[acts.length - 1];
};

const newAgg = () => ({
  turnsAll: 0,
  discOps: 0,            // 出现过「手上有已减费牌」的决策点
  discKinds: new Map(),  // 被减费牌种类 → 见过的次数（按决策点去重后仍会重复计，只看量级）
  discSavedSum: 0,       // 累计省下的费（每决策点每张牌累加）
  discPlayed: 0,         // 「已被减费」的牌被打出的次数
  discPlayedCost: new Map(), // 打出时的实际费用分布
  discPlayedAfterThresh: 0,  // 其中打出时本回合 combo 已 >= 3
  orangeSeenCost: new Map(), // 10913310 在手牌里出现过的费用分布
  plays: 0,
});

let ARM_OUT = [];

for (const arm of ARMS) {
  const agg = newAgg();
  for (const SEED of SEEDS) {
    const env = new VectorEnv({
      ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed: SEED,
      maxTurns: MAXT, deckMode: 'vsPool', seatMode: 'alternate', opponentDecider: oppDecide,
    });
    await env.observe();
    let out = 0;
    let g = 0;
    let guard = 0;

    while (g < GAMES && guard < 20000) {
      guard += 1;
      const st = env.stateAt[0];
      const acts = env.actions[0];
      if (!st || !Array.isArray(acts) || acts.length === 0) {
        await env.observe();
        continue;
      }

      // ---- 决策前扫手牌投影 ----
      const hand = Array.isArray(st?.me?.hand) ? st.me.hand : [];
      const comboNow = Number(st?.me?.counters?.combo) || 0;
      let discHere = 0;
      for (const h of hand) {
        const id = String(h?.cardId ?? '');
        if (!id) continue;
        const bc = baseCost(id);
        const now = Number(h?.cost);
        if (!Number.isFinite(now)) continue;
        if (now < bc) {
          discHere += 1;
          agg.discSavedSum += bc - now;
          agg.discKinds.set(id, (agg.discKinds.get(id) ?? 0) + 1);
        }
        if (id === '10913310') {
          agg.orangeSeenCost.set(now, (agg.orangeSeenCost.get(now) ?? 0) + 1);
        }
      }
      if (discHere > 0) agg.discOps += 1;

      // ---- 选动作 ----
      let picked = null;
      if (arm === 'a7') {
        te.refresh(st);
        const r = enumerateTurnEnds(st, ruleset, a7Opts);
        if (r.exact && r.index != null) {
          const all = enumerateActions(st, ruleset);
          if (all[r.index]) picked = all[r.index];
        }
        if (!picked) {
          const raw = pickDeployAction(st, ruleset, opts);
          picked = raw?.action ?? raw;
        }
      } else {
        const raw = pickDeployAction(st, ruleset, opts);
        picked = raw?.action ?? raw;
      }
      picked = picked ?? { type: 'END_TURN' };
      let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
      if (a < 0) {
        const e = acts.findIndex((x) => x?.type === 'END_TURN');
        a = e >= 0 ? e : acts.length - 1;
      }
      const act = acts[a];

      // ---- 打出的牌是不是「已被减费」的 ----
      if (act?.type === 'PLAY_CARD') {
        const h = hand[act.handIndex];
        const id = String(h?.cardId ?? '');
        agg.plays += 1;
        if (id) {
          const bc = baseCost(id);
          const now = Number(h?.cost);
          if (Number.isFinite(now) && now < bc) {
            agg.discPlayed += 1;
            agg.discPlayedCost.set(now, (agg.discPlayedCost.get(now) ?? 0) + 1);
            if (comboNow >= 3) agg.discPlayedAfterThresh += 1;
            if (VERBOSE >= 2) {
              console.log(`  [减费牌打出] seed ${SEED} T${st?.me?.turn ?? '?'} ${nm(id)} `
                + `${bc}->${now} 费｜决策时 combo=${comboNow}`);
            }
          }
        }
      }

      const res = await env.step([a]);
      if (res?.termReason?.[0] !== null && res?.termReason?.[0] !== undefined) {
        out += 1;
        g += 1;
        await env.observe();
        continue;
      }
      await env.observe();
    }
  }
  ARM_OUT.push({ arm, agg });
}

console.log(`deck ${MAIN} vs ${OPP}｜${SEEDS.length} seed × ${GAMES} 局｜nodeCap ${NODE_CAP}`);
for (const { arm, agg } of ARM_OUT) {
  const kd = [...agg.discKinds.entries()].sort((x, y) => y[1] - x[1]);
  const pc = [...agg.discPlayedCost.entries()].sort((x, y) => x[0] - y[0]);
  console.log(`\n-- 臂 ${arm}`);
  console.log(`  出牌 ${agg.plays} 次｜有「已减费牌在手」的决策点 ${agg.discOps} 个`);
  console.log('  被减费牌：' + (kd.length ? kd.map(([id, n]) => `${nm(id)}(${baseCost(id)}费)×${n}`).join('｜') : '（无）'));
  console.log(`  累计省下 ${agg.discSavedSum} 费（按决策点累加，含重复观察）`);
  console.log(`  **已减费的牌被打出 ${agg.discPlayed} 次**｜其中决策时 combo>=3 ${agg.discPlayedAfterThresh} 次`);
  console.log('  打出时实际费用分布：' + (pc.length ? pc.map(([k, v]) => `${k}费:${v}`).join(' ') : '（无）'));
  const oc = [...agg.orangeSeenCost.entries()].sort((x, y) => x[0] - y[0]);
  console.log('  10913310 绯岸橙醉 在手牌中的费用分布：'
    + (oc.length ? oc.map(([k, v]) => `${k}费:${v}`).join(' ') : '（从未上手）'));
}
