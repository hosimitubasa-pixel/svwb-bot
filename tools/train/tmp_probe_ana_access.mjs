// 探针 ④：安娜提玛「拿不到纹章」的成因拆解。
//
// 用户口径：「5、6T 摸到安娜提玛并进化。摸到没进化、没摸到，各占多少。」
//
// 三分类（每局只归一类）：
//   A 摸到并进化（拿到纹章）—— 再按首次进化回合切 T<=4 / T5 / T6 / T>=7
//   B 摸到但没进化       —— 再拆成因：
//         b1 从没等到「PP 够打出」或「场上有未进化安娜且 EP 可用」的时机
//         b2 时机出现过，但本回合的进化配额被别的随从用掉了（被别人抢）
//         b3 时机出现过、配额也空着，引擎选择收手
//   C 一手都没摸到
//
//   node tools/train/tmp_probe_ana_access.mjs --deck 130 --opp-deck 11 --games 100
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
const OPP = Number(arg('opp-deck', 11));
const GAMES = Number(arg('games', 100));
const BASE = Number(arg('seed', 20260301));
const MAXT = Number(arg('max-turns', 40));
const PHI_PATH = String(arg('phi-model', 'data/phi-learned-d11-blend-pw.json')).trim();
const MAXSHOW = Number(arg('max-show', 8)) || 8;

const ANA = 10714110;
const ANA_EMB = 10714110;

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_MODEL = PHI_PATH ? loadPhiModel(PHI_PATH) : null;

const NAMEOF = new Map();
for (const c of cards.cards) {
  NAMEOF.set(Number(c.cardId ?? c.id), {
    name: c.nameChs || c.name || String(c.cardId),
    cost: Number(c.cost ?? 99),
    atk: Number(c.attack ?? c.atk ?? 0),
    hp: Number(c.life ?? c.hp ?? 0),
  });
}
const infoOf = (c) => NAMEOF.get(Number(c?.cardId ?? c?.id)) ?? { name: `#${c?.cardId ?? c?.id}`, cost: 99, atk: 0, hp: 0 };
const cardStr = (c) => {
  const i = infoOf(c);
  const cost = Number(c?.cost ?? i.cost);
  return `${i.name}(${cost}费 ${i.atk}/${i.hp}${c?.evolved ? ' 已进化' : ''})`;
};
const boardStr = (side) => {
  const b = Array.isArray(side?.board) ? side.board : [];
  return b.length ? b.map((u) => cardStr(u)).join('  ') : '（空）';
};
const handStr = (side) => {
  const h = Array.isArray(side?.hand) ? side.hand : [];
  return h.length ? h.map((c) => cardStr(c)).join('  ') : '（空）';
};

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
  anathemaPlayAnaBias: 25,
  anathemaEvoMissingBias: 25,
  anathemaFuelBias: 40,
  anathemaFuelNoEmb: 1,
  anathemaDearPlayBias: 60,
};
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const isEnd = (a) => a?.type === 'END_TURN' || a?.type === 'PASS' || a?.type === 'WAIT';
const embZone = (st) => {
  const z = Array.isArray(st?.me?.emblems) ? st.me.emblems
    : (Array.isArray(st?.me?.emblemZone) ? st.me.emblemZone : []);
  return z.filter((e) => e && typeof e === 'object');
};
const embOf = (st, id) => embZone(st).find((e) => Number(e.grantCardId ?? e.cardId) === id) ?? null;
const ppOf = (st) => Number(st?.me?.resource ?? 0) || 0;
const epOf = (st) => Number(st?.me?.epRemaining ?? 0) || 0;
const turnOf = (st) => Number(st?.turn) || 0;
const anaInHandIdx = (st) => (Array.isArray(st.me.hand) ? st.me.hand : []).findIndex((c) => Number(c?.cardId ?? c?.id) === ANA);
const anaOnBoardIdx = (st) => (Array.isArray(st.me.board) ? st.me.board : []).findIndex((u) => Number(u?.cardId ?? u?.id) === ANA && !u.evolved);

const games = [];
const idleSamples = [];
const stealSamples = [];
const otherSamples = [];

for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919 + OPP * 104729) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
    deckMode: 'vsPool', opponentDecider: heurDecide,
  });
  await env.observe();
  let result = 'unfinished';

  let drawn = false;
  let drawTurn = -1;
  let played = false;
  let playTurn = -1;
  let evolved = false;
  let evoTurn = -1;
  let embSeen = false;
  // 机会计数：安娜在手且 PP 够 / 场上未进化安娜且配额+EP 可用
  let opp = 0;
  let oppSteal = 0;
  let oppIdle = 0;
  let oppOther = 0;
  let lastOpp = null;

  for (let steps = 0; steps < 6000; steps += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;
    const emb = embOf(st, ANA_EMB);
    if (emb && !embSeen) { embSeen = true; evolved = true; evoTurn = turnOf(st); }
    const myTurn = st.activePlayer === 'me';

    if (myTurn) {
      const hi = anaInHandIdx(st);
      if (hi >= 0 && !drawn) { drawn = true; drawTurn = turnOf(st); }

      const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
      const chosenIdx = argmaxIndex(scores);
      const picked = actions[chosenIdx];

      const cost = hi >= 0 ? Number(st.me.hand[hi]?.cost ?? 4) : 99;
      const canPlay = hi >= 0 && ppOf(st) >= cost;
      const bi = anaOnBoardIdx(st);
      const canEvo = bi >= 0 && epOf(st) > 0 && !st.me.evolvedThisTurn && turnOf(st) >= 5;

      if (canPlay || canEvo) {
        opp += 1;
        const pickedPlay = picked?.type === 'PLAY_CARD' && Number(picked.handIndex) === hi && hi >= 0;
        // 【关键】超进化安娜同样触发【进化时】⇒ 同样能拿到纹章（ruleset.superEvolve.
        // alsoTriggersEvolveAbility = true），所以 normal 与 super 都算「抓到了」。
        const pickedEvoAna = picked?.type === 'EVOLVE'
          && Number(picked.attackerIndex ?? picked.index ?? -9) === bi && bi >= 0;
        const pickedEvoOther = picked?.type === 'EVOLVE' && !pickedEvoAna;
        const pickedEnd = isEnd(picked);

        if (pickedPlay) { played = true; if (playTurn < 0) playTurn = turnOf(st); }
        if (pickedEvoAna) { evolved = true; if (evoTurn < 0) evoTurn = turnOf(st); }

        const snap = {
          g, seed, turn: turnOf(st), pp: ppOf(st), ep: epOf(st),
          canPlay, canEvo, evoUsed: Boolean(st.me.evolvedThisTurn),
          hand: handStr(st.me), myBoard: boardStr(st.me), oppBoard: boardStr(st.opponent),
          picked: `${picked?.type ?? '?'}${picked?.mode ? ` ${picked.mode}` : ''}`,
        };
        // 只统计「还没拿到纹章」时的机会，否则 A 类局也会污染成因分布。
        if (!embSeen) {
          if (pickedEvoOther) { oppSteal += 1; lastOpp = snap; if (stealSamples.length < 200) stealSamples.push(snap); }
          else if (pickedEnd) { oppIdle += 1; lastOpp = snap; if (idleSamples.length < 200) idleSamples.push(snap); }
          else if (!pickedPlay && !pickedEvoAna) { oppOther += 1; lastOpp = snap; if (otherSamples.length < 200) otherSamples.push(snap); }
          // b5 类：把安娜打上场了。也要留快照，否则事后无法判断当时 EP 是否还有。
          else if (pickedPlay) { lastOpp = snap; }
        }
      }

      const res = await env.step([chosenIdx]);
      await env.observe();
      if (res.termReason?.[0] != null) { result = res.termReason[0]; break; }
    } else {
      const stepIdx = acts.findIndex(isEnd) >= 0 ? acts.findIndex(isEnd) : 0;
      const res = await env.step([stepIdx]);
      await env.observe();
      if (res.termReason?.[0] != null) { result = res.termReason[0]; break; }
    }
  }

  games.push({
    g, seed, result, drawn, drawTurn, played, playTurn, evolved, evoTurn, opp, oppSteal, oppIdle, oppOther, lastOpp,
  });
}

const L = (s) => console.log(s);
const n = games.length;
const cnt = (f) => games.filter(f).length;
const P = (a) => `${a} (${(a / n * 100).toFixed(1)}%)`;

const gotEmb = games.filter((x) => x.evolved);
const drawnNot = games.filter((x) => x.drawn && !x.evolved);
const neverDrawn = games.filter((x) => !x.drawn);

const byTurn = new Map();
for (const x of gotEmb) byTurn.set(x.evoTurn, (byTurn.get(x.evoTurn) ?? 0) + 1);

L('');
L('══════════════════════════════════════════════════════════════════════');
L(`探针 ④：安娜提玛拿不到纹章的成因 · deck ${MAIN} vs deck ${OPP}（heur，交叉口径）`);
L(`样本：${n} 局 · 赢 ${cnt((x) => x.result === 'me')} / 输 ${cnt((x) => x.result === 'opponent')} / 平 ${cnt((x) => x.result === 'draw')} / 未终局 ${cnt((x) => x.result === 'unfinished')}`);
L(`胜率：${(cnt((x) => x.result === 'me') / n * 100).toFixed(1)}%`);
L('══════════════════════════════════════════════════════════════════════');
L('');
L('【总分类】');
L(`  A 摸到并进化（拿到纹章）：${P(gotEmb.length)}`);
L(`  B 摸到但没进化          ：${P(drawnNot.length)}`);
L(`  C 一手都没摸到          ：${P(neverDrawn.length)}`);
L(`  （合计 ${gotEmb.length + drawnNot.length + neverDrawn.length} / ${n}）`);
L('');
L('【A 的进化回合分布】');
if (gotEmb.length) {
  const rows = [...byTurn.entries()].sort((a, b) => a[0] - b[0]);
  L(`  ${rows.map(([t, c]) => `T${t}:${c}`).join('  ')}`);
  L(`  T<=4：${gotEmb.filter((x) => x.evoTurn <= 4).length}  T5：${gotEmb.filter((x) => x.evoTurn === 5).length}  T6：${gotEmb.filter((x) => x.evoTurn === 6).length}  T>=7：${gotEmb.filter((x) => x.evoTurn >= 7).length}`);
}
L('');
L('【B 摸到却没进化 —— 成因拆解】');
const b1 = drawnNot.filter((x) => x.opp === 0).length;
const b5 = drawnNot.filter((x) => x.opp > 0 && x.oppSteal === 0 && x.oppIdle === 0 && x.oppOther === 0).length;
const b4 = drawnNot.filter((x) => x.oppOther > 0 && x.oppSteal === 0 && x.oppIdle === 0).length;
const b3 = drawnNot.filter((x) => x.oppIdle > 0).length;
const b2 = drawnNot.filter((x) => x.oppIdle === 0 && x.oppOther === 0 && x.oppSteal > 0).length;
L(`  B 总数 ${drawnNot.length}`);
L(`    b1 从没等到时机（PP/EP/回合数不够）          ：${b1}`);
L(`    b2 时机出现过，本回合配额被别的随从进化用掉  ：${b2}`);
L(`    b3 时机出现过、配额空着，引擎直接收手        ：${b3}  ← 真失误候选`);
L(`    b4 时机出现过，引擎先去铺/攻击，回合末没进化 ：${b4}  ← 真失误候选`);
L(`    b5 打出了安娜，但整局没把它进化            ：${b5}  ← 真失误候选`);
L(`    （校验 ${b1}+${b2}+${b3}+${b4}+${b5} = ${b1 + b2 + b3 + b4 + b5} / ${drawnNot.length}）`);
if (drawnNot.length) {
  const dt = new Map();
  for (const x of drawnNot) dt.set(x.drawTurn, (dt.get(x.drawTurn) ?? 0) + 1);
  L(`  摸到回合分布：${[...dt.entries()].sort((a, b) => a[0] - b[0]).map(([t, c]) => `T${t}:${c}`).join('  ')}`);
  const ao = drawnNot.map((x) => x.opp);
  L(`  这些局里「时机」出现的次数：合计 ${ao.reduce((a, b) => a + b, 0)}，0 次的 ${ao.filter((v) => v === 0).length} 局`);
{
  // b4/b5 里混着「想进化但 EP 已经用完」的局 —— 那是资源不足，不是决策失误。
  // 按「最后一次时机出现时的 EP」切开，才能得到真正的失误规模。
  const withSnap = drawnNot.filter((x) => x.lastOpp);
  const ep0 = withSnap.filter((x) => Number(x.lastOpp.ep) === 0).length;
  const epPos = withSnap.filter((x) => Number(x.lastOpp.ep) > 0).length;
  L(`  最后一次时机出现时 EP=0（点已耗尽，非失误）：${ep0}`);
  L(`  最后一次时机出现时 EP>0（真能进化却没进化）  ：${epPos}`);
  const quotaUsed = withSnap.filter((x) => x.lastOpp.evoUsed).length;
  L(`  最后一次时机出现时本回合配额已被用掉        ：${quotaUsed}`);
}
}
L('');
L(`【C 没摸到】${neverDrawn.length} 局，其中胜 ${neverDrawn.filter((x) => x.result === 'me').length}`);
L(`【A 拿到纹章】${gotEmb.length} 局，其中胜 ${gotEmb.filter((x) => x.result === 'me').length} (${gotEmb.length ? (gotEmb.filter((x) => x.result === 'me').length / gotEmb.length * 100).toFixed(1) : 'n/a'}%)`);
L(`【B 摸到没进化】${drawnNot.length} 局，其中胜 ${drawnNot.filter((x) => x.result === 'me').length} (${drawnNot.length ? (drawnNot.filter((x) => x.result === 'me').length / drawnNot.length * 100).toFixed(1) : 'n/a'}%)`);
L('');

// 明细只保留「最终仍没进化」的 B 类局；A 类局在拿到纹章之前的决策点也会被采样，
// 不过滤会把已成功的局误报成失误。
const bG = new Set(drawnNot.map((x) => x.g));
const idleB = idleSamples.filter((s) => bG.has(s.g));
const otherB = otherSamples.filter((s) => bG.has(s.g));
const stealB = stealSamples.filter((s) => bG.has(s.g));

if (idleB.length) {
  L('══════════════════════════════════════════════════════════════════════');
  L(`■ b3「有配额却收手」明细（前 ${Math.min(MAXSHOW, idleB.length)} 例 / 共 ${idleB.length} 例）`);
  L('══════════════════════════════════════════════════════════════════════');
  for (let i = 0; i < Math.min(MAXSHOW, idleB.length); i += 1) {
    const r = idleB[i];
    L('');
    L(`┌─ [${i + 1}] seed=${r.seed}（第 ${r.g + 1} 局） T${r.turn}  PP=${r.pp} EP=${r.ep} 配额已用=${r.evoUsed ? '是' : '否'}`);
    L(`│  可打出=${r.canPlay ? '是' : '否'}  场上未进化可进化=${r.canEvo ? '是' : '否'}  引擎选了 ${r.picked}`);
    L(`│  手牌：${r.hand}`);
    L(`│  我场：${r.myBoard}`);
    L(`│  对场：${r.oppBoard}`);
    L('└────────────────────────────────────────────────────────────────────');
  }
}
if (otherB.length) {
  L('');
  L('══════════════════════════════════════════════════════════════════════');
  L(`■ b4「时机出现却先做别的、回合末没进化」明细（前 ${Math.min(MAXSHOW, otherB.length)} 例 / 共 ${otherB.length} 例）`);
  L('══════════════════════════════════════════════════════════════════════');
  for (let i = 0; i < Math.min(MAXSHOW, otherB.length); i += 1) {
    const r = otherB[i];
    L('');
    L(`┌─ [${i + 1}] seed=${r.seed}（第 ${r.g + 1} 局） T${r.turn}  PP=${r.pp} EP=${r.ep} 配额已用=${r.evoUsed ? '是' : '否'}`);
    L(`│  可打出=${r.canPlay ? '是' : '否'}  场上未进化可进化=${r.canEvo ? '是' : '否'}  引擎选了 ${r.picked}`);
    L(`│  手牌：${r.hand}`);
    L(`│  我场：${r.myBoard}`);
    L(`│  对场：${r.oppBoard}`);
    L('└────────────────────────────────────────────────────────────────────');
  }
}
if (stealB.length) {
  L('');
  L('══════════════════════════════════════════════════════════════════════');
  L(`■ b2「配额被别家抢走」明细（前 ${Math.min(MAXSHOW, stealB.length)} 例 / 共 ${stealB.length} 例）`);
  L('══════════════════════════════════════════════════════════════════════');
  for (let i = 0; i < Math.min(MAXSHOW, stealB.length); i += 1) {
    const r = stealB[i];
    L('');
    L(`┌─ [${i + 1}] seed=${r.seed}（第 ${r.g + 1} 局） T${r.turn}  PP=${r.pp} EP=${r.ep}`);
    L(`│  可打出=${r.canPlay ? '是' : '否'}  场上未进化可进化=${r.canEvo ? '是' : '否'}  引擎选了 ${r.picked}`);
    L(`│  我场：${r.myBoard}`);
    L('└────────────────────────────────────────────────────────────────────');
  }
}
L('');
