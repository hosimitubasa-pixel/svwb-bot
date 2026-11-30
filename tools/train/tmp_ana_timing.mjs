// 链路时序诊断：deck11 的安娜提玛链到底卡在哪一环。
//
// 前面的探针已经证明「填充弹留不住」不是瓶颈（32 局仅 3 个触发点），真正的读数变成
// **纹章在世只有 0.84 个我方回合/局**（吟唱 3 的上限）。这个脚本把整条链拆成四段时间轴，
// 定位是哪一段把它压扁了：
//   ① 首张安娜提玛打出的回合
//   ② 首次进化（纹章到手）的回合
//   ③ 纹章在世的我方回合数（-1 一次/回合末，理论上限 3）
//   ④ 纹章在世且 combo>=3 的回合数（= 真正能兑现 buff 的回合）
// 另外记录每局结束原因与「手里握着安娜提玛但没打出去」的决策点数，区分「没抽到」与「抽到了没打」。
//
//   node tools/train/tmp_ana_timing.mjs --decks 0,2,11,62 --games 8 --play-ana 25 --evo-missing 25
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

const MAIN = Number(arg('deck', 11));
const OPPS = String(arg('decks', '11')).split(',').map((s) => Number(s.trim())).filter(Number.isFinite);
const GAMES = Number(arg('games', 8));
const BASE = Number(arg('seed', 20260201));
const MAXT = Number(arg('max-turns', 40));
const PHI_PATH = String(arg('phi-model', 'data/phi-learned-d11-blend-pw.json')).trim();
const PLAY_ANA = Number(arg('play-ana', 25)) || 0;
const EVO_MISS = Number(arg('evo-missing', 25)) || 0;
const EVO_GUARD = Number(arg('evo-guard', 0)) || 0;
const FUEL = Number(arg('fuel', 0)) || 0;
const PROBE = Number(arg('probe', 0)) || 0;
let probeN = 0;
const ANA = 10714110;
// 开局换牌（引擎侧 mock-game 的 mulligan 钩子，只作用于我方）。历史全部读数的前提是
// **不换牌** —— bench/VectorEnv 过去根本没有透传这个口子，所以「换牌找安娜提玛」这件事
// 一次都没被测过。策略：
//   1 = 只留安娜提玛（最激进，找关键牌）
//   2 = 留安娜提玛 + 所有 <=2 费（24/40 张，前期不卡手）
//   3 = 留安娜提玛 + 所有 <=3 费（含虫風花/煙管，靠它们拿妖精 token 当连击填充）
//   4 = 留安娜提玛 + <=2 费 + 虫風花・ミロク（10514120，3 费 token 源）
//   5 = 留安娜提玛 + <=2 费 + 氷界の鹿王（10714120，0 费法术源）
const MULL = String(arg('mulligan', '') || '').trim();
const TOKEN_SRC = new Set([10514120, 10714120]);
const MULLIGAN_KEEP = !MULL || MULL === '0'
  ? null
  : (() => {
    switch (MULL) {
      case '1': return (c) => Number(c?.cardId) === ANA;
      case '2': return (c) => Number(c?.cardId) === ANA || Number(c?.cost ?? 99) <= 2;
      case '3': return (c) => Number(c?.cardId) === ANA || Number(c?.cost ?? 99) <= 3;
      case '4': return (c) => Number(c?.cardId) === ANA || Number(c?.cost ?? 99) <= 2
        || Number(c?.cardId) === 10514120;
      case '5': return (c) => Number(c?.cardId) === ANA || Number(c?.cost ?? 99) <= 2
        || Number(c?.cardId) === 10714120;
      default: return null;
    }
  })();
void TOKEN_SRC;

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_MODEL = PHI_PATH ? loadPhiModel(PHI_PATH) : null;

const heurOpts = { keywords: KEYWORD_VALUE };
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
  anathemaEvoGuardBias: EVO_GUARD,
  anathemaFuelBias: FUEL,
};
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', heurOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const myDecide = (st) => {
  const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const anaEmblem = (p) => (p?.emblems ?? []).find((e) => e && e.grantCardId === ANA) ?? null;
const hasAnaCard = (c) => Number(c?.cardId ?? c?.id) === ANA;

const rows = [];
for (const OPP of OPPS) {
  const oppDeck = lib.decks[OPP];
  for (let g = 0; g < GAMES; g += 1) {
    const seed = (BASE + g * 7919 + OPP * 104729) >>> 0;
    const env = new VectorEnv({
      ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
      deckMode: 'vsPool', opponentDecider: heurDecide,
      mulligan: MULLIGAN_KEEP ? { keep: MULLIGAN_KEEP } : null,
    });
    await env.observe();
    const r = {
      opp: OPP, drawTurn: null, playTurn: null, evoTurn: null,
      emblemTurns: 0, emblemCombo3Turns: 0, trigEst: 0,
      heldNotPlayed: 0, myTurns: 0, endReason: 'max', lastTurn: 0,
      turnLog: [],
      // 进化点（EP）相关：链断裂最可能的位置是「EP 被别的随从花掉，安娜提玛落地时已无 EP」
      epAtPlay: null, firstOtherEvoTurn: null, evoN: 0, evoOther: 0,
      epZeroTurns: 0,      // EP 全空且纹章仍未得的收手回合数（= 锁死）
      // 第二环漏损（打出→进化）归因：安娜提玛在场却未进化的回合里，到底是「被解掉」还是「选了别人」
      anaBoardTurns: 0,    // 安娜提玛未进化地留在场上的我方收手回合数
      anaEvolvableTurns: 0,// 同上且当时还能进化（EP>0 且未进化过）
      anaOnBoardUnEvoAtEnd: false, // 对局结束时安娜提玛仍在场上未进化
      anaDiedUnEvolved: false,     // 曾经上场、从未进化、结束时已不在场上（= 被解）
    };
    for (let steps = 0; steps < 5000; steps += 1) {
      const st = env.stateAt[0];
      const acts = env.actions[0];
      if (!st || !Array.isArray(acts) || acts.length === 0) break;
      const picked = myDecide(st);
      let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
      const endIdx = acts.findIndex((x) => x?.type === 'END_TURN');
      if (a < 0) a = endIdx >= 0 ? endIdx : acts.length - 1;
      const act = acts[a];
      const turn = Number(st.turn) || 0;
      r.lastTurn = Math.max(r.lastTurn, turn);

      if (st.activePlayer === 'me') {
        const hand = Array.isArray(st.me.hand) ? st.me.hand : [];
        const combo = Number(st.me.counters?.combo ?? 0) || 0;
        const em = !!anaEmblem(st.me);
        const epLeft = (Number(st.me.epRemaining ?? 0) || 0) + (Number(st.me.sepRemaining ?? 0) || 0);
        if (r.drawTurn === null && hand.some(hasAnaCard)) r.drawTurn = turn;
        if (PROBE && hand.some(hasAnaCard) && probeN < 60) {
          probeN += 1;
          const anaH = hand.filter(hasAnaCard);
          const evoActs = acts.filter((x) => x?.type === 'EVOLVE');
          console.log(`[probe] opp=${OPP} g=${g} turn=${turn} pp=${st.me.resource} ep=${st.me.epRemaining} evolvedThisTurn=${st.me.evolvedThisTurn} anaCost=[${anaH.map((c) => c.cost)}] evoActs=${evoActs.length} picked=${act?.type} emb=${anaEmblem(st.me) ? 'Y' : 'N'}`);
        }
        if (r.playTurn === null && act?.type === 'PLAY_CARD' && Number(act.cardId) === ANA) {
          r.playTurn = turn;
          r.epAtPlay = epLeft;
        }
        if (act?.type === 'EVOLVE') {
          const bi = Number(act.attackerIndex ?? act.index ?? 0) || 0;
          const unit = Array.isArray(st.me.board) ? st.me.board[bi] : null;
          const isAna = Number(unit?.cardId ?? unit?.id) === ANA;
          r.evoN += 1;
          if (isAna) {
            if (r.evoTurn === null) r.evoTurn = turn;
          } else {
            r.evoOther += 1;
            if (r.firstOtherEvoTurn === null) r.firstOtherEvoTurn = turn;
          }
        }
        // 「手里握着安娜提玛，但这一步没打它」—— 区分「没抽到」与「抽到了不打」
        if (act?.type !== 'PLAY_CARD' && hand.some(hasAnaCard) && !em) r.heldNotPlayed += 1;
        if (act?.type === 'END_TURN') {
          r.myTurns += 1;
          if (epLeft === 0 && !em && hand.some(hasAnaCard)) r.epZeroTurns += 1;
          // 安娜提玛在场未进化：分「还能进化」与「EP 已空」两种
          const onBoard = (Array.isArray(st.me.board) ? st.me.board : []).some((u) => Number(u?.cardId ?? u?.id) === ANA);
          if (onBoard) {
            r.anaBoardTurns += 1;
            if (epLeft > 0) r.anaEvolvableTurns += 1;
          }
          if (em) {
            r.emblemTurns += 1;
            if (combo >= 3) r.emblemCombo3Turns += 1;
          }
          // 按回合记账：用户质疑「5 回合之后凑 3 连击应该不难」，所以要能按回合桶
          // 分开看 combo 的达成率，而不是只看整局聚合的 55%。
          // 同时记「收手时还剩几点 PP」与「手里还有几张 <=1 费的牌」：
          //   PP 有剩 + 牌也有 ⇒ 是评分/carry 的问题
          //   PP 有剩 + 没牌了 ⇒ 弹药枯竭（抽牌/生成 token 的问题）
          //   PP=0            ⇒ 费用被安娜提玛吃掉（结构性）
          const cheapN = (Array.isArray(st.me.hand) ? st.me.hand : [])
            .filter((h) => Number(h?.cost ?? 99) <= 1).length;
          r.turnLog.push({
            turn,
            combo,
            emb: em ? 1 : 0,
            pp: Number(st.me.resource ?? 0) || 0,
            handN: (Array.isArray(st.me.hand) ? st.me.hand : []).length,
            cheapN,
          });
        }
      }
      if (st.activePlayer === 'me') {
        r.lastBoardHasAna = (Array.isArray(st.me.board) ? st.me.board : []).some((u) => Number(u?.cardId ?? u?.id) === ANA);
      }
      const res = await env.step([a]);
      await env.observe();
      if (res.termReason?.[0] != null) {
        r.endReason = String(res.termReason[0]);
        break;
      }
    }
    // 第二环归因：打出过但从未进化
    r.anaOnBoardUnEvoAtEnd = !!r.lastBoardHasAna && r.evoTurn == null;
    r.anaDiedUnEvolved = r.playTurn != null && r.evoTurn == null && !r.lastBoardHasAna;
    r.trigEst = r.emblemCombo3Turns;
    rows.push(r);
  }
}

const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
const some = (arr) => arr.filter((v) => v != null);
const fmt = (v) => (Number.isFinite(v) ? v.toFixed(2) : 'n/a');
const games = rows.length;
const won = rows.filter((r) => /win|WIN/.test(r.endReason)).length;

console.log(`deck11 安娜提玛链时序：对手 ${OPPS.join(',')} × ${GAMES} 局 = ${games} 局，seed ${BASE}`);
console.log(`口径：ent=${PLAY_ANA}/${EVO_MISS}（打出/进化缺失剂量），guard=${EVO_GUARD}，mulligan=${MULL || 'off'}，V 表 ${PHI_PATH}`);
console.log('');
console.log(`安娜提玛进手局数        ${some(rows.map((r) => r.drawTurn)).length}/${games}，平均第 ${fmt(avg(some(rows.map((r) => r.drawTurn))))} 回合`);
console.log(`  其中起手即握（第1回合）  ${rows.filter((r) => r.drawTurn === 1).length}/${games}  ← 换牌生效的直接证据`);
console.log(`实际打出局数            ${some(rows.map((r) => r.playTurn)).length}/${games}，平均第 ${fmt(avg(some(rows.map((r) => r.playTurn))))} 回合`);
console.log(`首次进化(得纹章)局数     ${some(rows.map((r) => r.evoTurn)).length}/${games}，平均第 ${fmt(avg(some(rows.map((r) => r.evoTurn))))} 回合`);
console.log('');
console.log(`纹章在世我方回合   总计 ${rows.reduce((a, r) => a + r.emblemTurns, 0)}（均 ${fmt(avg(rows.map((r) => r.emblemTurns)))} 回合/局，上限 3）`);
console.log(`在世且 combo>=3   总计 ${rows.reduce((a, r) => a + r.emblemCombo3Turns, 0)}（均 ${fmt(avg(rows.map((r) => r.emblemCombo3Turns)))} 兑现/局）`);
console.log(`我方收手总次数     ${rows.reduce((a, r) => a + r.myTurns, 0)}，平均对局长度 ${fmt(avg(rows.map((r) => r.lastTurn)))} 回合`);
console.log(`握着安娜提玛却不打的决策点  平均 ${fmt(avg(rows.map((r) => r.heldNotPlayed)))} 次/局`);
console.log('');
// ==== 按回合桶：用户质疑「5t 之后凑 3 连击应该不难」，聚合 55% 掩盖了回合维度 ====
const BUCKETS = [
  { label: 'T1-2', lo: 1, hi: 2 },
  { label: 'T3-4', lo: 3, hi: 4 },
  { label: 'T5', lo: 5, hi: 5 },
  { label: 'T6', lo: 6, hi: 6 },
  { label: 'T7', lo: 7, hi: 7 },
  { label: 'T8+', lo: 8, hi: 999 },
];
const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '   -');
const allLog = rows.flatMap((r) => r.turnLog);
console.log('按回合的连击达成率（我方每个收手回合；「纹章内」= 该回合纹章在世）：');
console.log('回合桶  收手回合  combo>=3  达成率   纹章内  纹章内>=3  纹章内达成率  combo均值  剩PP  <=1费牌');
for (const b of BUCKETS) {
  const s = allLog.filter((x) => x.turn >= b.lo && x.turn <= b.hi);
  if (!s.length) continue;
  const ok = s.filter((x) => x.combo >= 3).length;
  const se = s.filter((x) => x.emb === 1);
  const sok = se.filter((x) => x.combo >= 3).length;
  console.log(
    `${b.label.padEnd(7)} ${String(s.length).padStart(8)} ${String(ok).padStart(9)} ${pct(ok, s.length).padStart(8)} `
    + `${String(se.length).padStart(8)} ${String(sok).padStart(10)} ${pct(sok, se.length).padStart(13)} ${fmt(avg(s.map((x) => x.combo))).padStart(9)} `
    + `${fmt(avg(s.map((x) => x.pp))).padStart(5)} ${fmt(avg(s.map((x) => x.cheapN))).padStart(7)}`,
  );
}
// 未达成时到底是「没费」还是「没牌」：按 剩PP 分档看达成率
console.log('');
console.log('未达成归因（收手时剩 PP × 手里 <=1 费张数 ⇒ combo>=3 达成率）：');
const CELLS = [
  { label: 'PP=0', f: (x) => x.pp === 0 },
  { label: 'PP=1-2', f: (x) => x.pp >= 1 && x.pp <= 2 },
  { label: 'PP>=3', f: (x) => x.pp >= 3 },
];
for (const c of CELLS) {
  const s = allLog.filter((x) => c.f(x));
  if (!s.length) continue;
  const ok = s.filter((x) => x.combo >= 3).length;
  console.log(`  ${c.label.padEnd(7)} 样本 ${String(s.length).padStart(4)}  达成率 ${pct(ok, s.length).padStart(7)}  平均剩牌 ${fmt(avg(s.map((x) => x.handN)))}  平均combo ${fmt(avg(s.map((x) => x.combo)))}`);
}
console.log('');
// EP 段：链断裂最可能的位置。安娜提玛打出时若 EP 已空，则纹章永远拿不到。
const played = rows.filter((r) => r.epAtPlay != null);
const zeroEpPlay = played.filter((r) => r.epAtPlay === 0).length;
console.log(`安娜提玛打出时 EP 余额  均 ${fmt(avg(played.map((r) => r.epAtPlay)))}，其中 EP=0 的局 ${zeroEpPlay}/${played.length}`);
console.log(`我方进化总次数          均 ${fmt(avg(rows.map((r) => r.evoN)))}（其中非安娜提玛 ${fmt(avg(rows.map((r) => r.evoOther)))}）/局`);
console.log(`首次对「别的随从」进化   平均第 ${fmt(avg(some(rows.map((r) => r.firstOtherEvoTurn))))} 回合（${some(rows.map((r) => r.firstOtherEvoTurn)).length}/${games} 局发生）`);
console.log(`EP 全空+无纹章+仍握安娜提玛的收手回合  均 ${fmt(avg(rows.map((r) => r.epZeroTurns)))} 次/局 ← 锁死信号`);
console.log('');
// 第二环归因（打出 → 进化）：15 局打出只有 ~10 局进化，差在哪？
const noEvo = rows.filter((r) => r.playTurn != null && r.evoTurn == null);
console.log(`打出但未进化的局数        ${noEvo.length}/${played.length}`);
console.log(`  · 其中「结束时仍在场上未进化」  ${noEvo.filter((r) => r.anaOnBoardUnEvoAtEnd).length}  ← 想进化但没进化（bias/排序问题）`);
console.log(`  · 其中「上场后被解掉」        ${noEvo.filter((r) => r.anaDiedUnEvolved).length}  ← 随从被解（评分救不了）`);
console.log(`安娜提玛未进化留在场上的收手回合  均 ${fmt(avg(rows.map((r) => r.anaBoardTurns)))}，其中当时还能进化 ${fmt(avg(rows.map((r) => r.anaEvolvableTurns)))}`);
console.log(`按 termReason 归类：${JSON.stringify(rows.reduce((m, r) => { m[r.endReason] = (m[r.endReason] ?? 0) + 1; return m; }, {}))}`);
console.log('');
console.log('逐对手：');
const byOpp = new Map();
for (const r of rows) {
  const cur = byOpp.get(r.opp) ?? { n: 0, draw: 0, play: 0, evo: 0, emb: 0, c3: 0, len: 0, hold: 0 };
  cur.n += 1;
  if (r.drawTurn != null) cur.draw += 1;
  if (r.playTurn != null) cur.play += 1;
  if (r.evoTurn != null) cur.evo += 1;
  cur.emb += r.emblemTurns;
  cur.c3 += r.emblemCombo3Turns;
  cur.len += r.lastTurn;
  cur.hold += r.heldNotPlayed;
  byOpp.set(r.opp, cur);
}
console.log('对手  局数  进手  打出  得纹章  在世回合/局  兑现/局  对局长度  握不打/局');
for (const [opp, c] of [...byOpp.entries()].sort((a, b) => a[0] - b[0])) {
  console.log(
    String(opp).padEnd(5),
    String(c.n).padStart(4),
    String(c.draw).padStart(5),
    String(c.play).padStart(5),
    String(c.evo).padStart(7),
    fmt(c.emb / c.n).padStart(11),
    fmt(c.c3 / c.n).padStart(8),
    fmt(c.len / c.n).padStart(9),
    fmt(c.hold / c.n).padStart(10),
  );
}
void won;
