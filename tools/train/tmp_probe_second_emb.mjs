// 探针 ③：安娜提玛纹章的「第二条命」。
//
// 用户口径：「第一个安娜提玛纹章消失后可以找机会再进化一次，安娜本身也可以当解场。」
//
// 规则侧已确认可再获得：
//   · data/emblems.json 里该纹章是【吟唱_3】+ stacking:"ignore" ⇒ 只能有 1 层，
//     但【吟唱】每回合末减 1，3 个我方回合末后**消失**；消失后再进化另一张安娜提玛
//     可以重新拿到一枚满吟唱的纹章（不叠加 ≠ 不能重获）。
//   · deck 130 里安娜提玛 `count: 3`，raw chance 充足。
//   · ruleset.evolution：epStart=2、perTurn=1；第一枚纹章吃掉 1 点 EP，还剩 1 点。
//   · rollout.js L909 的门控是 `anaEmb.count === 0` ⇒ 纹章消失后「打安娜 +25 /
//     进化安娜 +25」**本来就会重新生效**。所以机制不缺，缺的是机会频率。
//
// 本探针只做观测，不改引擎：
//   1. 每局纹章获得次数分布（0 次 / 1 次 / 2 次）
//   2. 第一枚纹章消失后的每个我方决策点：安娜提玛「来源」是否可用
//      （手牌可打出 / 场上未进化且有 EP 配额）
//   3. 有来源时引擎是否真的去拿 —— 抓不住就把候选分打出来
//
//   node tools/train/tmp_probe_second_emb.mjs --deck 130 --opp-deck 11 --games 60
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
const GAMES = Number(arg('games', 60));
const BASE = Number(arg('seed', 20260201));
const MAXT = Number(arg('max-turns', 40));
const PHI_PATH = String(arg('phi-model', 'data/phi-learned-d11-blend-pw.json')).trim();
const MAXSHOW = Number(arg('max-show', 10)) || 10;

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

// 现役 best 的 actionTuning（与 deck 134 / deck 130 部署的一致）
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
const embList = (st) => embZone(st).map((e) => {
  const gid = Number(e.grantCardId ?? e.cardId);
  return `${(NAMEOF.get(gid)?.name) ?? `#${gid}`}[吟唱${e.countdown ?? '?'}]`;
});
const boardStr = (side) => {
  const b = Array.isArray(side?.board) ? side.board : [];
  return b.length ? b.map((u) => cardStr(u)).join('  ') : '（空）';
};
const handStr = (side) => {
  const h = Array.isArray(side?.hand) ? side.hand : [];
  return h.length ? h.map((c) => cardStr(c)).join('  ') : '（空）';
};
const ppOf = (st) => Number(st?.me?.resource ?? 0) || 0;
const comboOf = (st) => Number(st?.me?.counters?.combo ?? 0) || 0;
const hpOf = (s) => Number(s?.health ?? s?.hp ?? 0) || 0;
const epOf = (st) => Number(st?.me?.epRemaining ?? 0) || 0;

// ── 统计容器 ────────────────────────────────────────────────────────────
const perGame = [];        // 每局：{ embGains, firstGoneTurn, secondGot }
const chances = [];        // 纹章消失后「有来源」的决策点
const noSource = { n: 0 }; // 纹章消失后「无来源」的决策点
let totalGames = 0;
const results = { me: 0, opponent: 0, draw: 0, unfinished: 0 };

for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919 + OPP * 104729) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
    deckMode: 'vsPool', opponentDecider: heurDecide,
  });
  await env.observe();
  let result = 'unfinished';

  // 每局追踪：纹章是否出现过 / 出现次数 / 第一次消失的回合
  let embGains = 0;
  let embWasUp = false;
  let firstGoneTurn = 0;
  let secondGot = false;
  let firstSeenTurn = 0;

  for (let steps = 0; steps < 6000; steps += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;
    const myTurn = st.activePlayer === 'me';

    // 纹章状态迁移（每个决策点都看一次，包括对手回合）
    const emb = embOf(st, ANA_EMB);
    const embUp = Boolean(emb);
    if (embUp && !embWasUp) {
      embGains += 1;
      if (embGains === 1) firstSeenTurn = Number(st.turn) || 0;
      if (embGains === 2) secondGot = true;
    }
    if (embWasUp && !embUp && firstGoneTurn === 0) firstGoneTurn = Number(st.turn) || 0;
    embWasUp = embUp;

    if (myTurn) {
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
      const chosenIdx = argmaxIndex(scores);
      const picked = actions[chosenIdx];

      // 观测点：纹章曾经出现过、此刻不在场（＝第一枚已到期或尚未重获）
      if (embGains >= 1 && !embUp) {
        const hand = Array.isArray(st.me.hand) ? st.me.hand : [];
        const anaHandIdx = hand.findIndex((c) => Number(c?.cardId ?? c?.id) === ANA);
        const board = Array.isArray(st.me.board) ? st.me.board : [];
        const anaBoardIdx = board.findIndex((u) => Number(u?.cardId ?? u?.id) === ANA && !u.evolved);
        const pp = ppOf(st);
        const handPlayable = anaHandIdx >= 0 && pp >= Number(hand[anaHandIdx]?.cost ?? 4);
        const boardEvolvable = anaBoardIdx >= 0 && epOf(st) > 0 && !st.me.evolvedThisTurn;

        if (!handPlayable && !boardEvolvable) {
          noSource.n += 1;
        } else {
          const gotPlay = picked?.type === 'PLAY_CARD' && Number(picked.handIndex) === anaHandIdx && anaHandIdx >= 0;
          const gotEvo = picked?.type === 'EVOLVE' && String(picked.mode ?? 'normal') === 'normal'
            && Number(picked.attackerIndex ?? picked.index ?? -9) === anaBoardIdx && anaBoardIdx >= 0;
          const top = [];
          for (let i = 0; i < actions.length; i += 1) {
            const a = actions[i];
            const cid = Number(a?.cardId ?? a?.card?.cardId ?? 0) || 0;
            const nm = cid ? (NAMEOF.get(cid)?.name ?? `#${cid}`) : '';
            top.push({ s: Number(scores[i] ?? NaN), txt: `${a?.type}${nm ? ` ${nm}` : ''}${a?.mode ? ` ${a.mode}` : ''}` });
          }
          top.sort((x, y) => y.s - x.s);
          chances.push({
            got: gotPlay || gotEvo, why: gotPlay ? '打上场' : (gotEvo ? '进化' : '收手'),
            g, seed, turn: Number(st.turn) || 0, pp,
            embGains, firstGoneTurn, firstSeenTurn,
            handPlayable, boardEvolvable, ep: epOf(st), evoUsed: Boolean(st.me.evolvedThisTurn),
            combo: comboOf(st), myHp: hpOf(st.me), oppHp: hpOf(st.opponent),
            hand: handStr(st.me), myBoard: boardStr(st.me), oppBoard: boardStr(st.opponent),
            top: top.slice(0, 6),
          });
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
  totalGames += 1;
  results[result] = (results[result] ?? 0) + 1;
  perGame.push({ embGains, firstSeenTurn, firstGoneTurn, secondGot });
}

const L = (s) => console.log(s);
const pct = (a, b) => (b > 0 ? `${(a / b * 100).toFixed(1)}%` : 'n/a');

const g0 = perGame.filter((p) => p.embGains === 0).length;
const g1 = perGame.filter((p) => p.embGains === 1).length;
const g2 = perGame.filter((p) => p.embGains >= 2).length;
const got = chances.filter((c) => c.got).length;

L('');
L('══════════════════════════════════════════════════════════════════════');
L(`探针 ③：安娜提玛纹章的第二条命 · deck ${MAIN} vs deck ${OPP}（heur，交叉口径）`);
L(`样本：${totalGames} 局 · 赢 ${results.me} / 输 ${results.opponent} / 平 ${results.draw} / 未终局 ${results.unfinished}`);
L(`胜率：${pct(results.me, totalGames)}`);
L('══════════════════════════════════════════════════════════════════════');
L('');
L('【1】每局拿到几枚纹章');
L(`  0 枚：${g0} 局 (${pct(g0, totalGames)})`);
L(`  1 枚：${g1} 局 (${pct(g1, totalGames)})`);
L(`  2 枚及以上：${g2} 局 (${pct(g2, totalGames)})  ← 用户要的第二枚纹章`);
L('');
L('【2】第一枚纹章到期后的决策点');
L(`  有机会（安娜在手且 PP 够，或场上有未进化安娜且 EP/配额可用）：${chances.length}`);
L(`  无来源（安娜既不在手也不在场，或资源不允许）          ：${noSource.n}`);
L(`  其中有来源时真的去拿                                  ：${got}  (${pct(got, chances.length)})`);
L('');
if (chances.length) {
  const byWhy = new Map();
  for (const c of chances) byWhy.set(c.why, (byWhy.get(c.why) ?? 0) + 1);
  L(`  引擎选择的分布：${[...byWhy.entries()].map(([k, n]) => `${k}:${n}`).join('  ')}`);
  const missTurn = new Map();
  for (const c of chances) if (!c.got) missTurn.set(c.turn, (missTurn.get(c.turn) ?? 0) + 1);
  if (missTurn.size) L(`  错过回合分布：${[...missTurn.entries()].sort((a, b) => a[0] - b[0]).map(([t, n]) => `T${t}:${n}`).join('  ')}`);
  L(`  其中有来源却错过：${chances.length - got}`);
}

const missList = chances.filter((c) => !c.got);
if (missList.length) {
  L('');
  L('══════════════════════════════════════════════════════════════════════');
  L(`■ 有来源却没收下第二枚纹章（前 ${Math.min(MAXSHOW, missList.length)} 例 / 共 ${missList.length} 例）`);
  L('══════════════════════════════════════════════════════════════════════');
  for (let i = 0; i < Math.min(MAXSHOW, missList.length); i += 1) {
    const r = missList[i];
    L('');
    L(`┌─ [${i + 1}] seed=${r.seed}（第 ${r.g + 1} 局） T${r.turn}  我 ${r.myHp} 血 / 对手 ${r.oppHp} 血`);
    L(`│  纹章：第一枚 T${r.firstSeenTurn} 出现、T${r.firstGoneTurn} 消失；累计获得 ${r.embGains} 枚`);
    L(`│  来源：手牌可打出=${r.handPlayable ? '是' : '否'}  场上未进化可进化=${r.boardEvolvable ? '是' : '否'}`);
    L(`│  资源：PP=${r.pp}  EP=${r.ep}  本回合已用配额=${r.evoUsed ? '是' : '否'}  combo=${r.combo}`);
    L(`│  分最高的 6 个候选：${r.top.map((t) => `${t.txt}=${Number.isFinite(t.s) ? t.s.toFixed(1) : 'NaN'}`).join('  |  ')}`);
    L(`│  手牌：${r.hand}`);
    L(`│  我场：${r.myBoard}`);
    L(`│  对场：${r.oppBoard}`);
    L('└────────────────────────────────────────────────────────────────────');
  }
}
L('');
