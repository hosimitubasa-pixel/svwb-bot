// 只读探针：deck 63 面对快攻（deck 0）时，防守牌到底出不出。
//
// 背景：sv-cards.json 里补了三张卡的缺失 effects（无聊顾问启动回血 / 迷歌侦探启动扫 3 伤 /
// 钢铁的小憩 X≥5 回 2 血 2PP），但 deck 63 vs deck 0 的胜率仍是 0.63%，说明
// 「回血多」没兑现。本探针量化三件事：
//   1. 防守牌在手、费用够（能打）的决策点有多少；
//   2. 其中真的打出的比例、以及「能打却选 END_TURN」的比例；
//   3. 场上有没有可点的【启动】，点了没有。
//
//   node tools/train/tmp_defense_probe.mjs --opp-deck 0 --games 6 --seed 20260101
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
import { effectiveCost } from '../../src/core/dynamic.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 63));
const OPP = Number(arg('opp-deck', 0));
const GAMES = Number(arg('games', 6));
const BASE = Number(arg('seed', 20260101));
const MAXT = Number(arg('max-turns', 40));
const STEPS = Number(arg('steps', 12));
const MIX_LAMBDA = Number(arg('mix-lambda', 1));

// 防守包 + 唯一已知生效的回血牌
const DEF = new Map([
  ['11032110', '无聊顾问(启动+1HP)'],
  ['11034110', '迷歌侦探(启动扫3)'],
  ['10833310', '钢铁的小憩(回2HP+2PP)'],
  ['10832310', '其乐融融的团聚(回2HP)'],
  ['10732310', '暴食的零嘴(2伤AOE)'],
  ['10731120', '???10731120'],
  ['10732110', '???10732110'],
  ['10833110', '???10833110'],
]);

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_MODEL = loadPhiModel(String(arg('phi-model', '')).trim() || undefined);

const mixOpts = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: STEPS,
  keyCards: KC,
  ...(deck?.phiEndTurnNoApply === true ? { endTurnNoApply: true } : {}),
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + MIX_LAMBDA * v;
  },
};
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const stat = () => ({ inHand: 0, playable: 0, played: 0, idlePlayable: 0 });
const T = {
  games: 0, wins: 0, decisions: 0,
  per: new Map([...DEF].map(([id]) => [id, stat()])),
  actAvail: 0, actPicked: 0, actIdle: 0,
  hpCurve: [], // 每局记录 [t, hp]
  idleEx: [], actEx: [],
};
const ppOf = (st) => Number(st.me?.resource ?? 0) || 0;
const hpOf = (st) => Number(st.me?.health ?? 0) || 0;
const amuletsOf = (st) => (Array.isArray(st.me?.amulets) ? st.me.amulets : []);
const actCardId = (st, a) => {
  const am = amuletsOf(st);
  const u = am[a.amuletIndex] ?? (st.me?.board ?? [])[a.attackerIndex];
  return String(u?.cardId ?? u?.id ?? '');
};

for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
    deckMode: 'vsPool', opponentDecider: heurDecide,
  });
  await env.observe();
  T.games += 1;
  let over = null;
  const curve = [];
  for (let steps = 0; steps < 5000; steps += 1) {
    const st = env.stateAt[0];
    const envActs = env.actions[0];
    if (!st || !Array.isArray(envActs) || envActs.length === 0) break;
    let picked = null;
    if (st.activePlayer === 'me') {
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
      const best = argmaxIndex(scores);
      const bestAct = actions[best];
      picked = bestAct;
      T.decisions += 1;
      const pp = ppOf(st);
      const turn = Number(st.turn ?? 0) || 0;
      if (!curve.some((c) => c[0] === turn)) curve.push([turn, hpOf(st)]);

      // —— 防守牌：在手 / 能打 / 打了 ——
      const hand = st.me?.hand ?? [];
      for (const [id, s] of T.per) {
        const hi = hand.findIndex((c) => String(c?.cardId ?? c?.id ?? '') === id);
        if (hi < 0) continue;
        s.inHand += 1;
        const ec = effectiveCost(hand[hi], st.me, ruleset);
        if (ec <= pp) {
          s.playable += 1;
          const pickedIt = bestAct?.type === 'PLAY_CARD' && bestAct.handIndex === hi;
          if (pickedIt) s.played += 1;
          else if (bestAct?.type === 'END_TURN') {
            s.idlePlayable += 1;
            if (T.idleEx.length < 8) {
              T.idleEx.push(`  seed${seed} t${turn} HP${hpOf(st)} PP${pp}/${st.me?.maxResource} `
                + `${DEF.get(id)} 费${ec} | END_TURN ${scores[best].toFixed(1)} | 敌场 `
                + (st.opponent?.board ?? []).filter((u) => u?.health > 0).map((u) => `${u.name}(${u.attack}/${u.health})`).join(' ') || '-');
            }
          }
        }
      }

      // —— 启动 ——
      const actIdx = [];
      for (let i = 0; i < actions.length; i += 1) if (actions[i]?.type === 'ACTIVATE') actIdx.push(i);
      if (actIdx.length > 0) {
        T.actAvail += 1;
        if (bestAct?.type === 'ACTIVATE') T.actPicked += 1;
        if (bestAct?.type === 'END_TURN') {
          T.actIdle += 1;
          if (T.actEx.length < 6) {
            T.actEx.push(`  seed${seed} t${turn} HP${hpOf(st)} PP${pp}/${st.me?.maxResource} `
              + `护符[${amuletsOf(st).map((u) => u?.name ?? u?.cardId).join(' ')}] 启动候选 `
              + actIdx.map((i) => `${actCardId(st, actions[i])}=${scores[i].toFixed(1)}`).join(' ')
              + ` | END_TURN ${scores[best].toFixed(1)}`);
          }
        }
      }
    }
    if (!picked) {
      const r = scoreCandidatesRollout(st, ruleset, mixOpts);
      picked = r.actions[argmaxIndex(r.scores)] ?? { type: 'END_TURN' };
    }
    let a = envActs.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (a < 0) a = envActs.findIndex((x) => x?.type === 'END_TURN');
    if (a < 0) a = envActs.length - 1;
    const res = await env.step([a]);
    over = res.termReason[0];
    await env.observe();
    if (over !== null) break;
  }
  if (over === 'me') T.wins += 1;
  T.hpCurve.push(curve);
  process.stderr.write(`  局 ${g + 1}: ${String(over)} HP曲线 ${curve.map((c) => `${c[0]}:${c[1]}`).join(' ')}\n`);
}

const pct = (a, b) => (b > 0 ? `${((a / b) * 100).toFixed(1)}%` : '-');
const out = [];
out.push(`=== 防守牌探针：deck ${MAIN} ${deck.name ?? ''} vs deck ${OPP} ${oppDeck.name ?? ''} ===`);
out.push(`局数 ${GAMES}  胜 ${T.wins}  我方决策点 ${T.decisions}  steps ${STEPS}`);
out.push('');
out.push('--- 防守牌：在手 / 费用够 / 打了 / 能打却 END_TURN ---');
for (const [id, name] of DEF) {
  const s = T.per.get(id);
  if (s.inHand === 0) { out.push(`  ${name}：整批一次都没上手`); continue; }
  out.push(`  ${name}：在手 ${s.inHand}，够费 ${s.playable}，打了 ${s.played}（${pct(s.played, s.playable)} of 够费），能打却空过 ${s.idlePlayable}（${pct(s.idlePlayable, s.playable)}）`);
}
out.push('');
out.push(`--- 【启动】可点的决策点 ${T.actAvail}：点了 ${T.actPicked}（${pct(T.actPicked, T.actAvail)}），空过 ${T.actIdle}（${pct(T.actIdle, T.actAvail)}）`);
out.push(T.actEx.length ? T.actEx.join('\n') : '  （无空过样例）');
out.push('');
out.push('--- 能打却空过 样例 ---');
out.push(T.idleEx.length ? T.idleEx.join('\n') : '  （无）');
console.log(out.join('\n'));
