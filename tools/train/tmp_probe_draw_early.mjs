// 探针 ⑤：前 4T 没有安娜提玛时，引擎是否主动过牌。
//
// 用户口径：「前 4t 如果没有安娜，是否积极过牌。」
//
// deck 130 的过牌源（已核对卡库 effects）：
//   10503210 大遊戯世界   1费 护符  【吟唱5】谢幕曲抽2（打同原始费用的牌可减倒计） ×3
//   10811130 グルーミーガール・モエル 1费 1/1 守护 入场曲抽1（卡面还要洗回1张手牌，
//                                   但引擎**没实现** toDeck ⇒ 本引擎里是净赚一张，比真卡强） ×3
//   10513310 優雅なる虫風花 3费 法术 抽X（X=当前连击） ×1
//   10913310 緋岸橙酔      4费 法术 破坏1随从+抽1（手里每回合末 combo>=3 减1费） ×1
//
// 分三类（每局只归一类，判定窗口固定为「我方 T1..T4」）：
//   E1 前4T 无安娜，且前4T 打出过至少 1 张过牌源
//   E2 前4T 无安娜，前4T 没打出过牌源，但手里握过（握着不用）
//   E3 前4T 无安娜，前4T 手里根本没出现过过牌源（无牌可过）
//
//   node tools/train/tmp_probe_draw_early.mjs --deck 130 --opp-deck 11 --games 100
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
const MAXSHOW = Number(arg('max-show', 6)) || 6;
const EARLY = 4;

// 开局换牌（透传给 VectorEnv → 引擎 mock-game）。不传 = 不换牌，与历史读数一致。
const MULLIGAN_IDS = (() => {
  const raw = String(arg('mulligan-ids', '')).trim();
  return raw ? new Set(raw.split(',').map((s) => Number(s.trim())).filter(Number.isFinite)) : null;
})();
const MULLIGAN_MAX_COST_RAW = Number(arg('mulligan-max-cost', NaN));
const MULLIGAN_MAX_COST = Number.isFinite(MULLIGAN_MAX_COST_RAW) ? MULLIGAN_MAX_COST_RAW : null;
const MULLIGAN_KEEP = !MULLIGAN_IDS && MULLIGAN_MAX_COST === null
  ? null
  : (hc) => (MULLIGAN_IDS ? MULLIGAN_IDS.has(Number(hc?.cardId)) : false)
    || (MULLIGAN_MAX_COST !== null && Number(hc?.cost ?? 99) <= MULLIGAN_MAX_COST);

const ANA = 10714110;
const DRAW_IDS = new Map([
  [10503210, '大游戏世界'],
  [10811130, '莫埃尔'],
  [10513310, '优雅虫风花'],
  [10913310, '绯岸橙醉'],
]);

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
const turnOf = (st) => Number(st?.turn) || 0;
const handOf = (st) => (Array.isArray(st?.me?.hand) ? st.me.hand : []);
const anaInHand = (st) => handOf(st).some((c) => Number(c?.cardId ?? c?.id) === ANA);
const drawInHand = (st) => handOf(st).filter((c) => DRAW_IDS.has(Number(c?.cardId ?? c?.id)));

const games = [];
const holdSamples = [];

for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919 + OPP * 104729) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
    deckMode: 'vsPool', opponentDecider: heurDecide,
    mulligan: MULLIGAN_KEEP ? { keep: MULLIGAN_KEEP } : null,
  });
  await env.observe();
  let result = 'unfinished';

  let anaDrawTurn = -1;
  let anaPlayTurn = -1;
  let evoTurn = -1;
  let embSeen = false;
  // 「前 4T 无安娜」的窗口：T<=4 且安娜不在手、也还没拿到纹章
  const noAnaTurns = new Set();
  let earlyDrawPlayed = 0;            // T<=4 打出的过牌源张数
  let earlyDrawFirstTurn = -1;
  let earlyHoldPts = 0;               // T<=4：手里有过牌源却没打出（决策点数）
  let earlyHadAny = false;            // T<=4：手里出现过过牌源
  let earlyHandSum = 0;               // T<=4 我方回合手牌数之和（看手牌有没有变多）
  let earlyTurnCnt = 0;
  let earlyDrawNotPlayedNames = [];

  for (let steps = 0; steps < 6000; steps += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;
    const emb = embOf(st, ANA);
    if (emb && !embSeen) { embSeen = true; evoTurn = turnOf(st); }
    const myTurn = st.activePlayer === 'me';

    if (myTurn) {
      const t = turnOf(st);
      const hi = handOf(st).findIndex((c) => Number(c?.cardId ?? c?.id) === ANA);
      if (hi >= 0 && anaDrawTurn < 0) anaDrawTurn = t;

      const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
      const chosenIdx = argmaxIndex(scores);
      const picked = actions[chosenIdx];

      // 过牌源跟踪（只看前 EARLY 回合）
      const dh = drawInHand(st);
      if (t <= EARLY) {
        if (dh.length) earlyHadAny = true;
        earlyHandSum += handOf(st).length;
        earlyTurnCnt += 1;
        if (!noAnaTurns.has(t) && hi < 0 && !embSeen) noAnaTurns.add(t);
      }
      if (picked?.type === 'PLAY_CARD' && Number(picked.handIndex) >= 0) {
        const playedCard = handOf(st)[Number(picked.handIndex)];
        const pid = Number(playedCard?.cardId ?? playedCard?.id);
        if (pid === ANA && anaPlayTurn < 0) anaPlayTurn = t;
        if (DRAW_IDS.has(pid)) {
          if (t <= EARLY) {
            earlyDrawPlayed += 1;
            if (earlyDrawFirstTurn < 0) earlyDrawFirstTurn = t;
          }
        } else if (t <= EARLY && dh.length) {
          earlyHoldPts += 1;
          const nm = DRAW_IDS.get(Number(dh[0]?.cardId ?? dh[0]?.id));
          if (nm && !earlyDrawNotPlayedNames.includes(nm)) earlyDrawNotPlayedNames.push(nm);
          if (holdSamples.length < 300) {
            holdSamples.push({
              g, seed, turn: t, pp: ppOf(st), dhLen: dh.length,
              hand: handStr(st.me), myBoard: boardStr(st.me), oppBoard: boardStr(st.opponent),
              picked: `${picked?.type ?? '?'}${picked?.mode ? ` ${picked.mode}` : ''}`,
              anaInHand: hi >= 0,
            });
          }
        }
      } else if (t <= EARLY && dh.length) {
        earlyHoldPts += 1;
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
    g, seed, result,
    anaDrawTurn, anaPlayTurn, evoTurn, embSeen,
    // 正确口径：「前 4T 没有安娜」= 首次进手回合 > 4（或整局没进手）。
    // （旧的 noAnaTurns.size>0 判的是「前4T有过任何一回合无安娜」，几乎恒真，已弃用。）
    noAnaEarly: anaDrawTurn < 0 || anaDrawTurn > EARLY,
    earlyDrawPlayed, earlyDrawFirstTurn, earlyHoldPts, earlyHadAny,
    earlyHandAvg: earlyTurnCnt ? earlyHandSum / earlyTurnCnt : 0,
    earlyDrawNotPlayedNames,
  });
}

const L = (s = '') => process.stdout.write(`${s}\n`);
const pct = (n, d) => (d ? `${((n / d) * 100).toFixed(1)}%` : '-');
const winSumm = (arr) => {
  const w = arr.filter((x) => x.result === 'me').length;
  const l = arr.filter((x) => x.result === 'opponent').length;
  const d = arr.filter((x) => x.result === 'draw').length;
  return { w, l, d, n: arr.length, wr: arr.length ? (w / arr.length) * 100 : 0 };
};

L('');
L('══════════════════════════════════════════════════════════════════════');
L(`探针 ⑤：前 4T 无安娜提玛时是否积极过牌 · deck ${MAIN} vs deck ${OPP}（heur，交叉口径）`);
const all = winSumm(games);
L(`样本：${games.length} 局 · 赢 ${all.w} / 输 ${all.l} / 平 ${all.d}`);
L(`胜率：${all.wr.toFixed(1)}%`);
L('══════════════════════════════════════════════════════════════════════');
L('');

const noAna = games.filter((x) => x.noAnaEarly);
const anaHist = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((t) => `T${t}:${games.filter((x) => x.anaDrawTurn === t).length}`).join('  ');
const never = games.filter((x) => x.anaDrawTurn < 0).length;
L(`【安娜首次进手回合分布】${anaHist}  整局没进手:${never}`);
L(`【前 4T 没有安娜（首次进手 > T4 或整局没进手）】${noAna.length}/${games.length} = ${pct(noAna.length, games.length)}`);
L(`【前 4T 已经摸到安娜】${games.length - noAna.length} 局`);
L('');

const e1 = noAna.filter((x) => x.earlyDrawPlayed > 0);
const e2 = noAna.filter((x) => x.earlyDrawPlayed === 0 && x.earlyHoldPts > 0);
const e3 = noAna.filter((x) => x.earlyDrawPlayed === 0 && x.earlyHoldPts === 0);
const s1 = winSumm(e1); const s2 = winSumm(e2); const s3 = winSumm(e3);
L('【前 4T 无安娜的局 · 过牌行为分类】');
L(`  E1 打出过至少 1 张过牌源          ：${s1.n} (${pct(s1.n, noAna.length)})  胜率 ${s1.wr.toFixed(1)}%`);
L(`  E2 没打出、但手里握过（握着不用） ：${s2.n} (${pct(s2.n, noAna.length)})  胜率 ${s2.wr.toFixed(1)}%`);
L(`  E3 手里根本没出现过过牌源        ：${s3.n} (${pct(s3.n, noAna.length)})  胜率 ${s3.wr.toFixed(1)}%`);
L(`  （校验 ${s1.n}+${s2.n}+${s3.n} = ${s1.n + s2.n + s3.n} / ${noAna.length}）`);
L('');

const playedTurns = noAna.filter((x) => x.earlyDrawFirstTurn > 0).map((x) => x.earlyDrawFirstTurn);
const hist = [1, 2, 3, 4].map((t) => `${t}T:${playedTurns.filter((v) => v === t).length}`).join('  ');
L(`【首次打出过牌源的回合】（仅前 4T 无安娜的局）`);
L(`  ${hist || '（无）'}`);
L('');

const holdCnt = noAna.map((x) => Number(x.earlyHoldPts) || 0).sort((a, b) => a - b);
const holdAvg = holdCnt.length ? holdCnt.reduce((a, b) => a + b, 0) / holdCnt.length : 0;
L('【握过但没打出的决策点数】（前 4T 无安娜的局，越大说明越消极）');
L(`  均值 ${holdAvg.toFixed(1)}  中位 ${holdCnt.length ? holdCnt[Math.floor(holdCnt.length / 2)] : 0}  最大 ${holdCnt.length ? holdCnt[holdCnt.length - 1] : 0}`);
L('');

const handAvg = noAna.length ? noAna.reduce((a, b) => a + b.earlyHandAvg, 0) / noAna.length : 0;
const handAvgAll = games.length ? games.reduce((a, b) => a + b.earlyHandAvg, 0) / games.length : 0;
L('【前 4T 我方回合平均手牌数】（手牌数不涨 ⇒ 过牌没发生）');
L(`  前4T无安娜的局：${handAvg.toFixed(2)}    全部局：${handAvgAll.toFixed(2)}`);
L('');

// 前 4T 无安娜 vs 有安娜 的最终结局
const withAna = games.filter((x) => !x.noAnaEarly);
const sw = winSumm(withAna);
L('【对照：前 4T 有无安娜 的最终胜率】');
L(`  前4T 已摸到安娜：${sw.n} 局，胜率 ${sw.wr.toFixed(1)}%`);
L(`  前4T 没有安娜  ：${s1.n + s2.n + s3.n} 局，胜率 ${(((s1.w * 1) + s2.w + s3.w) / Math.max(1, s1.n + s2.n + s3.n) * 100).toFixed(1)}%`);
const lateEmb = games.filter((x) => x.noAnaEarly && x.embSeen).length;
L(`  前4T 无安娜但最终拿到纹章：${lateEmb}/${noAna.length} = ${pct(lateEmb, noAna.length)}`);
L('');

const nameCnt = new Map();
for (const x of noAna) for (const n of x.earlyDrawNotPlayedNames) nameCnt.set(n, (nameCnt.get(n) ?? 0) + 1);
if (nameCnt.size) {
  L('【握着却没打出的过牌源】（前 4T 无安娜的局，按出现局数）');
  for (const [n, c] of [...nameCnt.entries()].sort((a, b) => b[1] - a[1])) L(`  ${n}: ${c} 局`);
  L('');
}

// 明细只取「前 4T 无安娜」的局
const noAnaG = new Set(noAna.map((x) => x.g));
const holdB = holdSamples.filter((s) => noAnaG.has(s.g));
if (holdB.length) {
  L('══════════════════════════════════════════════════════════════════════');
  L(`■ 「手里有过牌源却没打出」明细（前 ${Math.min(MAXSHOW, holdB.length)} 例 / 共 ${holdB.length} 例）`);
  L('══════════════════════════════════════════════════════════════════════');
  for (let i = 0; i < Math.min(MAXSHOW, holdB.length); i += 1) {
    const r = holdB[i];
    L('');
    L(`┌─ [${i + 1}] seed=${r.seed}（第 ${r.g + 1} 局） T${r.turn}  PP=${r.pp}  手里过牌源 ${r.dhLen} 张  安娜在手=${r.anaInHand ? '是' : '否'}`);
    L(`│  引擎选了 ${r.picked}`);
    L(`│  手牌：${r.hand}`);
    L(`│  我场：${r.myBoard}`);
    L(`│  对场：${r.oppBoard}`);
    L('└────────────────────────────────────────────────────────────────────');
  }
}
L('');
