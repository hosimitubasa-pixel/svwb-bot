// 验证「【进化时】重放入场曲的【模式】」是否真的可选、可结算。
//
// 背景：卡库 10514120（虫风花·魅禄）的 effects 是
//   onPlay: { modes: [加2妖精, 回复2pp, 全场分配3伤] }
//   onEvolve: { replayOnPlay: true }
// 卡面写「【进化时】发动与【入场曲】相同的能力。」所以进化这一下要能**选模式**。
// 修复前 legality 的 EVOLVE 候选不带 modeIndex，expandEffects 恒取第 0 支
// ⇒ 玩家永远只能「加 2 张妖精」，选不到「回复自己 2 点能量点」。
//
// 本脚本做两件事：
//   [A] 浅模拟层：enumerateActions 里该随从的 EVOLVE 候选应出现多个 modeIndex，
//       且 applyActionLocally 后各自效果不同（尤其 modeIndex 1 应让 PP +2）。
//   [B] 真引擎层：把带 modeIndex 的 EVOLVE 动作喂给 VectorEnv.step，
//       看真实结算后的 PP / 手牌 / 对手血量。
//
// 用法：node tools/train/tmp_evomode.mjs [--seed 20260202] [--deck 142] [--opp-deck 39]
//         [--episodes 12] [--max-turns 40]
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { loadDeployModel, buildDeployOpts, pickDeployAction } from '../../src/decide/deploy.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] != null ? argv[i + 1] : d;
};

const SEED = Number(arg('seed', 20260202));
const MAIN = Number(arg('deck', 142));
const OPP = Number(arg('opp-deck', 39));
const EPS = Number(arg('episodes', 12));
const MAXT = Number(arg('max-turns', 40));
const MAX_STEPS = Number(arg('max-steps', 4000));
const TARGET = String(arg('card', '10514120'));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];

const PHI = loadDeployModel(MAIN).model;
const a4Opts = buildDeployOpts(deck, PHI);
const pickA4 = (st) => pickDeployAction(st, ruleset, a4Opts)?.action ?? { type: 'END_TURN' };
const oppPick = (st) => {
  const w = resolvePhi(oppDeck);
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { weights: w, phi: w });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const boardStr = (b) => (Array.isArray(b) && b.length
  ? b.map((u) => `${u.name} ${u.attack}/${u.health}`).join(' + ')
  : '（空）');

const mkEnv = (seed) => new VectorEnv({
  ruleset, cards, deckPool: [deck, oppDeck], cardIdx,
  numEnvs: 1, seed, maxTurns: MAXT,
  deckMode: 'vsPool', seatMode: 'alternate',
  opponentDecider: oppPick,
});

let found = 0;
for (let k = 0; k < EPS; k += 1) {
  const env = mkEnv(SEED);
  await env.observe();
  // 跑到第 k 局
  let ep = 0;
  while (ep < k) {
    for (let n = 0; n < MAX_STEPS; n += 1) {
      const acts = env.actions[0];
      if (!Array.isArray(acts) || acts.length === 0) { await env.observe(); continue; }
      const st = env.stateAt[0];
      const picked = st?.activePlayer === 'me' ? pickA4(st) : oppPick(st);
      let ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
      if (ai < 0) ai = acts.findIndex((x) => x?.type === 'END_TURN');
      if (ai < 0) ai = acts.length - 1;
      const r = await env.step([ai]);
      const done = (r?.termReason?.[0] ?? r?.termInfo?.[0]?.reason ?? null) != null
        || (r?.rewards?.[0] ?? 0) !== 0;
      await env.observe();
      if (done) { ep += 1; break; }
    }
  }
  // 在本局内推进，寻找「我方回合 + 场上该随从未进化 + EP 有余额」
  for (let n = 0; n < MAX_STEPS; n += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) { await env.observe(); continue; }
    if (st.activePlayer === 'me') {
      const i = (st.me.board ?? []).findIndex((u) => String(u.cardId) === TARGET && !u.evolved);
      if (i >= 0) {
        const evos = acts
          .map((a, idx) => ({ a, idx }))
          .filter(({ a }) => a.type === 'EVOLVE' && Number(a.attackerIndex) === i);
        if (evos.length) {
          found += 1;
          console.log(`\n=== seed ${SEED} g${k} 回合 ${st.turn} | PP ${st.me.resource} | EP ${st.me.epRemaining} ===`);
          console.log(`我方场面: ${boardStr(st.me.board)}`);
          console.log(`对手场面: ${boardStr(st.opponent.board)}  对手主战者 ${st.opponent.health}`);
          console.log(`手牌: ${(st.me.hand ?? []).map((c) => `${c.name}(${c.cost})`).join(' ')}`);
          console.log(`该随从的 EVOLVE 候选 ${evos.length} 个:`);
          const modeSeen = new Set();
          for (const { a, idx } of evos) {
            const after = applyActionLocally(st, a, ruleset);
            modeSeen.add(`${a.mode}/${a.modeIndex ?? '-'}`);
            console.log(
              `  [${idx}] ${a.mode} modeIndex=${a.modeIndex ?? '-'}`
              + ` ⇒ PP ${st.me.resource}→${after.me.resource}`
              + ` EP ${st.me.epRemaining}→${after.me.epRemaining}`
              + ` 手牌 ${(st.me.hand ?? []).length}→${(after.me.hand ?? []).length}`
              + ` 敌场 ${boardStr(st.opponent.board)} → ${boardStr(after.opponent.board)}`,
            );
          }
          // [B] 真引擎：优先给 modeIndex=1（回 2pp）那个候选，看真实结算
          const pick = evos.find(({ a }) => a.mode === 'normal' && Number(a.modeIndex) === 1)
            ?? evos.find(({ a }) => a.modeIndex !== undefined);
          if (pick) {
            const ppBefore = st.me.resource;
            const handBefore = (st.me.hand ?? []).length;
            const before = await env.step([pick.idx]);
            await env.observe();
            const st2 = env.stateAt[0];
            const evs = (before?.events?.[0] ?? []).filter((e) => String(e.kind).includes('EVOLVE'));
            console.log(`  真引擎 step: modeIndex=${pick.a.modeIndex} PP ${ppBefore}→${st2?.me?.resource}`
              + ` 手牌 ${handBefore}→${(st2?.me?.hand ?? []).length}`
              + ` 事件 ${evs.map((e) => e.kind).join(',') || '（无）'}`);
          }
          break;
        }
      }
    }
    const picked = st.activePlayer === 'me' ? pickA4(st) : oppPick(st);
    let ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (ai < 0) ai = acts.findIndex((x) => x?.type === 'END_TURN');
    if (ai < 0) ai = acts.length - 1;
    const r = await env.step([ai]);
    const done = (r?.termReason?.[0] ?? r?.termInfo?.[0]?.reason ?? null) != null
      || (r?.rewards?.[0] ?? 0) !== 0;
    await env.observe();
    if (done) break;
  }
  if (found > 0) break;
}

if (found === 0) {
  console.log(`未在 ${EPS} 局内找到「场上该随从未进化 + 有 EVOLVE 候选」的时点。`);
  console.log('可以先跑 tools/train/tmp_t5_probe.mjs 找一个确实打出该卡的 seed。');
}
