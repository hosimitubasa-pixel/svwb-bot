// 弹药探针：deck130 的「连击兑现」到底缺不缺子弹。
//
// 背景（用户口径）：安娜提玛纹章每回合末在 combo>=3 时给整副牌 +1/+1，但纹章在世
// 只有 1.21 个我方回合/局，且其中仅 0.54 个回合真的达成过 combo>=3（55% 空转）。
// 用户提出的机制是：**其它连击收益牌要获得收益，也需要手里留妖精或者奥秘**。
// 也就是说 combo 不是白来的，它需要一个「弹药」池：0/1 费可打的 token 与低费牌。
//
// 这个脚本量四件事：
//   ① 弹药池存量：每个我方决策点手牌里 妖精(90011110)/森林的奥秘(90011310)/<=1 费牌 的张数
//   ② ミロク(10514120) 的模式选择分布 —— 模式 0 给 2 张妖精、模式 1 回 2PP、模式 2 分配 3 伤
//      （onEvolve replayOnPlay，进化会再选一次，所以它是弹药主库）
//   ③ **收手时还有可打的 0/1 费弹药、但 combo<3** 的次数 —— 这是「有牌不打」的直接证据，
//      也是「缺一个惩罚项」应该作用的位置
//   ④ 纹章在场且 combo<3 的收手回合里，弹药存量 vs 可打子弹数
//
//   node tools/train/tmp_probe_ammo.mjs --deck 130 --decks 130 --games 12
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL, loadPhiModel } from '../../src/decide/phi-learned.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};

const MAIN = Number(arg('deck', 130));
const OPPS = String(arg('decks', '130')).split(',').map((s) => Number(s.trim())).filter(Number.isFinite);
const GAMES = Number(arg('games', 12));
const BASE = Number(arg('seed', 20260201));
const MAXT = Number(arg('max-turns', 40));
const PHI_PATH = String(arg('phi-model', 'data/phi-learned-d11-blend-pw.json')).trim();
const PLAY_ANA = Number(arg('play-ana', 25)) || 0;
const EVO_MISS = Number(arg('evo-missing', 25)) || 0;
const FUEL = Number(arg('fuel', 15)) || 0;
const AMMO_GATE = Number(process.env.AMMO_GATE || 0) === 1 ? 1 : 0;
const AMMO_MAXCOST = Number(process.env.AMMO_MAXCOST || 1);
const FUEL_STRICT = Number(arg('fuel-mode-strict', 0)) === 1 ? 1 : 0;

const ANA = 10714110;
const MIKURO = 10514120;
const FAIRY = 90011110;
const SECRET = 90011310;

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_MODEL = PHI_PATH ? loadPhiModel(PHI_PATH) : null;

const mixOpts = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: 12,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + 1 * v;
  },
  anathemaCards: [ANA],
  anathemaMaxTrig: 3,
  anathemaPlayAnaBias: PLAY_ANA,
  anathemaEvoMissingBias: EVO_MISS,
  anathemaFuelBias: FUEL,
  anathemaFuelCards: '10514120:2,10714120:2,10503210:2,10913310:1,10911110:1,10511310:2,10513310:1',
  anathemaFuelModeStrict: FUEL_STRICT,
  anathemaAmmoGate: AMMO_GATE,
  anathemaAmmoMaxCost: AMMO_MAXCOST,
};
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const myDecide = (st) => {
  const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const costOf = (c) => { const v = Number(c?.cost ?? 99); return Number.isFinite(v) ? v : 99; };
const idOf = (c) => Number(c?.cardId ?? c?.id ?? -1);
const isEnd = (a) => a?.type === 'END_TURN';
const playableCheap = (acts, st) => {
  // 本回合还能打出的 0/1 费 PLAY_CARD 候选数。
  // 注意：动作对象里**没有** cost/payCost 字段（见 legality.js 的 base 构造），
  // 费用只能靠 handIndex 回查手牌槽位；同一张牌的不同 modeIndex 算独立候选，
  // 因为它们确实是互斥的不同子弹。
  const pp = Number(st?.me?.resource ?? 0) || 0;
  const hand = Array.isArray(st?.me?.hand) ? st.me.hand : [];
  let n = 0;
  for (const a of acts) {
    if (a?.type !== 'PLAY_CARD') continue;
    const slot = Number(a.handIndex ?? -1);
    const c = slot >= 0 ? costOf(hand[slot]) : 99;
    if (c <= 1 && c <= pp) n += 1;
  }
  return n;
};

const agg = {
  decisions: 0,
  handFairy: 0, handSecret: 0, handCheap: 0,
  endTurns: 0,
  endCheapAmmoComboLt3: 0,   // ③ 收手时手里有 0/1 费弹药但 combo<3
  endPlayableComboLt3: 0,    // ③b 收手时本回合还有可打的 <=1 费候选但 combo<3
  endEmblemComboLt3: 0,      // ④ 纹章在场且 combo<3 的收手
  endEmblemComboLt3Cheap: 0, // ④b 其中手里有 0/1 费弹药
  endEmblemComboLt3Playable: 0,
  emblemTicks: 0, emblemHit: 0,
  mikuroPlays: 0, mikuroModes: [0, 0, 0, 0], mikuroEndComboSum: 0,
  emblemEndComboSum: 0,
  cheapSum: 0,
};

for (const OPP of OPPS) {
  const oppDeck = lib.decks[OPP];
  for (let g = 0; g < GAMES; g += 1) {
    const seed = (BASE + g * 7919 + OPP * 104729) >>> 0;
    const env = new VectorEnv({
      ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
      deckMode: 'vsPool', opponentDecider: heurDecide,
    });
    await env.observe();
    const turnEndCombo = new Map();
    const turnHadEmblem = new Map();
    const turnMikuro = new Map();
    for (let steps = 0; steps < 5000; steps += 1) {
      const st = env.stateAt[0];
      const acts = env.actions[0];
      if (!st || !Array.isArray(acts) || acts.length === 0) break;
      const picked = myDecide(st);
      let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
      const endIdx = acts.findIndex(isEnd);
      if (a < 0) a = endIdx >= 0 ? endIdx : acts.length - 1;
      const act = acts[a];
      if (st.activePlayer !== 'me') {
        const res0 = await env.step([a]);
        await env.observe();
        if (res0.termReason?.[0] != null) break;
        continue;
      }

      const turn = Number(st.turn) || 0;
      const hand = Array.isArray(st.me.hand) ? st.me.hand : [];
      const combo = Number(st.me.counters?.combo ?? 0) || 0;
      const emblem = (st.me.emblems ?? []).some((e) => e && Number(e.grantCardId) === ANA);
      const nFairy = hand.filter((c) => idOf(c) === FAIRY).length;
      const nSecret = hand.filter((c) => idOf(c) === SECRET).length;
      const nCheap = hand.filter((c) => costOf(c) <= 1).length;

      agg.decisions += 1;
      agg.handFairy += nFairy;
      agg.handSecret += nSecret;
      agg.handCheap += nCheap;
      agg.cheapSum += nCheap;
      if (emblem) turnHadEmblem.set(turn, true);
      turnEndCombo.set(turn, combo);

      if (act?.type === 'PLAY_CARD' && idOf(act) === MIKURO) {
        const mi = Number(act.modeIndex ?? -1);
        agg.mikuroPlays += 1;
        agg.mikuroModes[mi >= 0 && mi <= 3 ? mi : 3] += 1;
        turnMikuro.set(turn, (turnMikuro.get(turn) ?? 0) + 1);
      }

      if (isEnd(act)) {
        const canPlay = playableCheap(acts, st);
        agg.endTurns += 1;
        if (combo < 3 && nFairy + nSecret > 0) agg.endCheapAmmoComboLt3 += 1;
        if (combo < 3 && canPlay > 0) agg.endPlayableComboLt3 += 1;
        if (emblem) {
          agg.emblemTicks += 1;
          agg.emblemEndComboSum += combo;
          if (combo >= 3) agg.emblemHit += 1;
          else {
            agg.endEmblemComboLt3 += 1;
            if (nFairy + nSecret > 0) agg.endEmblemComboLt3Cheap += 1;
            if (canPlay > 0) agg.endEmblemComboLt3Playable += 1;
          }
        }
      }
      const res = await env.step([a]);
      await env.observe();
      if (res.termReason?.[0] != null) break;
    }
  }
}

const pct = (n, d) => (d > 0 ? `${((100 * n) / d).toFixed(1)}%` : '-');
const avg = (n, d) => (d > 0 ? (n / d).toFixed(2) : '-');
console.log('=============== 弹药探针 deck=' + MAIN + ' opp=' + OPPS.join(',') + ' games=' + GAMES + '/each ===============');
console.log(`我方决策点 ${agg.decisions}   我方收手 ${agg.endTurns}`);
console.log(`弹药存量（每个决策点均值）：妖精 ${avg(agg.handFairy, agg.decisions)}  奥秘 ${avg(agg.handSecret, agg.decisions)}  <=1费牌 ${avg(agg.handCheap, agg.decisions)}`);
console.log('');
console.log('--- ③ 收手时「有牌不打」直接证据 ---');
console.log(`收手且 combo<3 且手里有妖精/奥秘：${agg.endCheapAmmoComboLt3} / ${agg.endTurns} = ${pct(agg.endCheapAmmoComboLt3, agg.endTurns)}`);
console.log(`收手且 combo<3 且本回合还有可打的<=1费候选：${agg.endPlayableComboLt3} / ${agg.endTurns} = ${pct(agg.endPlayableComboLt3, agg.endTurns)}`);
console.log('');
console.log('--- ④ 纹章兑现 ---');
console.log(`纹章在世收手回合 ${agg.emblemTicks}（${avg(agg.emblemTicks, GAMES * OPPS.length)} 回合/局），combo>=3 ${agg.emblemHit} = ${pct(agg.emblemHit, agg.emblemTicks)}`);
console.log(`纹章在世收手 combo 均值 ${avg(agg.emblemEndComboSum, agg.emblemTicks)}`);
console.log(`纹章在世且 combo<3 的收手 ${agg.endEmblemComboLt3}：其中手里有妖精/奥秘 ${agg.endEmblemComboLt3Cheap} (${pct(agg.endEmblemComboLt3Cheap, agg.endEmblemComboLt3)})，本回合还有可打<=1费候选 ${agg.endEmblemComboLt3Playable} (${pct(agg.endEmblemComboLt3Playable, agg.endEmblemComboLt3)})`);
console.log('');
console.log('--- ② ミロク 模式选择 ---');
console.log(`打出 ${agg.mikuroPlays} 次 = ${avg(agg.mikuroPlays, GAMES * OPPS.length)} 次/局`);
console.log(`  mode0 妖精x2 ${agg.mikuroModes[0]} (${pct(agg.mikuroModes[0], agg.mikuroPlays)})`);
console.log(`  mode1 PP+2   ${agg.mikuroModes[1]} (${pct(agg.mikuroModes[1], agg.mikuroPlays)})`);
console.log(`  mode2 3伤分配 ${agg.mikuroModes[2]} (${pct(agg.mikuroModes[2], agg.mikuroPlays)})`);
console.log(`  其他/多选   ${agg.mikuroModes[3]} (${pct(agg.mikuroModes[3], agg.mikuroPlays)})`);
