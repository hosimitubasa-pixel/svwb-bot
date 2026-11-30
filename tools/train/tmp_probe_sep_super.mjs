// 探针：把「没有鹿王纹章时超进化鹿王」这个决策的实际对局 log 打出来。
//
// 背景：`anathemaDearSuperEvoBias` 三种门控实测全负
//   · 无条件          15/50  ⇒ −1.44 / −2.74pp
//   · 单门（无鹿王纹章）50/90 ⇒ −8.40 / −9.32pp
//   · 双门（安娜纹章已在 且 无鹿王纹章）50/120 ⇒ −2.72pp，t=−6.35，p<0.0001，2↑/26↓/4平
// 而且双门 50 与 120 **逐位相同** ⇒ 生效窗口极少，每一处翻转都直接输一局。
//
// 本探针复现双门配置，把那些「真的超进化了鹿王、当时没有鹿王纹章、最后输了」的局
// 连同手牌与双方面板完整打出来，用于人工核对这少数几个决策点错在哪。
//
//   node tools/train/tmp_probe_sep_super.mjs --games 120 --dear-super-evo 50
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
const OPP = Number(arg('opp-deck', 130));
const GAMES = Number(arg('games', 120));
const BASE = Number(arg('seed', 20260201));
const MAXT = Number(arg('max-turns', 40));
const PHI_PATH = String(arg('phi-model', 'data/phi-learned-d11-blend-pw.json')).trim();
const PLAY_ANA = Number(arg('play-ana', 25)) || 0;
const EVO_MISS = Number(arg('evo-missing', 25)) || 0;
const FUEL = Number(arg('fuel', 40)) || 0;
const FUEL_NO_EMB = Number(arg('fuel-no-emb', 1)) === 1 ? 1 : 0;
const DEAR_PLAY = Number(arg('dear-play', 60)) || 0;
const DEAR_SEP = Number(arg('dear-super-evo', 50)) || 0;
const DEAR_SEP_NO_EMB = Number(arg('dear-super-evo-no-emb', 1)) === 1 ? 1 : 0;
const GATE_STATS = [];

const ANA = 10714110;
const DEAR = 10714120;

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
const nameOf = (c) => infoOf(c).name;
const cardStr = (c) => {
  const i = infoOf(c);
  const kw = [c?.keywords?.storm ? '疾驰' : '', c?.keywords?.ward ? '守护' : '', c?.keywords?.rush ? '突进' : ''].filter(Boolean).join('/');
  return `${i.name}(${i.cost}费 ${i.atk}/${i.hp}${kw ? ` ${kw}` : ''})`;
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
  anathemaPlayAnaBias: PLAY_ANA,
  anathemaEvoMissingBias: EVO_MISS,
  anathemaFuelBias: FUEL,
  anathemaFuelCards: { 10514120: 2, 10714120: 2, 10503210: 2, 10913310: 1, 10911110: 1 },
  anathemaFuelNoEmb: FUEL_NO_EMB,
  anathemaDearPlayBias: DEAR_PLAY,
  anathemaDearSuperEvoBias: DEAR_SEP,
  anathemaDearSuperEvoNoEmb: DEAR_SEP_NO_EMB,
  anathemaDearSuperEvoNeed: Number(arg('dear-super-evo-need', 0)) || 0,
  onDearSepGate: (d) => { GATE_STATS.push(d); },
};
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const isEnd = (a) => a?.type === 'END_TURN' || a?.type === 'PASS' || a?.type === 'WAIT';

const embHas = (st, id) => {
  const zone = Array.isArray(st?.me?.emblems) ? st.me.emblems
    : (Array.isArray(st?.me?.emblemZone) ? st.me.emblemZone : []);
  return zone.some((e) => e && Number(e.grantCardId ?? e.cardId) === id);
};
const embList = (st) => {
  const zone = Array.isArray(st?.me?.emblems) ? st.me.emblems
    : (Array.isArray(st?.me?.emblemZone) ? st.me.emblemZone : []);
  return zone
    .filter((e) => e && typeof e === 'object')
    .map((e) => {
      const gid = Number(e.grantCardId ?? e.cardId);
      const nm = NAMEOF.get(gid)?.name ?? `#${gid}`;
      return `${nm}[吟唱${e.countdown ?? '?'}]`;
    });
};
const boardStr = (side) => {
  const b = Array.isArray(side?.board) ? side.board : [];
  if (!b.length) return '（空）';
  return b.map((u) => cardStr(u)).join('  ');
};
const handStr = (side) => {
  const h = Array.isArray(side?.hand) ? side.hand : [];
  if (!h.length) return '（空）';
  return h.map((c) => cardStr(c)).join('  ');
};

const cases = [];
let sepCount = 0;
let sepWin = 0;
let sepLose = 0;

for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919 + OPP * 104729) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
    deckMode: 'vsPool', opponentDecider: heurDecide,
  });
  await env.observe();
  const frames = [];
  let result = 'unfinished';
  let endTurn = 0;
  for (let steps = 0; steps < 6000; steps += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;
    const myTurn = st.activePlayer === 'me';
    let chosenIdx = -1;
    if (myTurn) {
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
      chosenIdx = argmaxIndex(scores);
      const picked = actions[chosenIdx];
      if (picked?.type === 'EVOLVE' && String(picked.mode ?? '') === 'super') {
        const aidx = Number(picked.attackerIndex ?? picked.index ?? 0) || 0;
        const unit = Array.isArray(st.me.board) ? st.me.board[aidx] : null;
        if (Number(unit?.cardId ?? unit?.id) === DEAR && !embHas(st, DEAR)) {
          const hand = Array.isArray(st.me.hand) ? st.me.hand : [];
          const dearInHand = hand.find((c) => Number(c?.cardId ?? c?.id) === DEAR);
          const altSep = [];
          for (let i = 0; i < actions.length; i += 1) {
            const a = actions[i];
            if (a?.type !== 'EVOLVE' || String(a.mode ?? '') !== 'super') continue;
            if (i === chosenIdx) continue;
            const ai = Number(a.attackerIndex ?? a.index ?? 0) || 0;
            const u2 = Array.isArray(st.me.board) ? st.me.board[ai] : null;
            altSep.push(`${cardStr(u2)}(分 ${scores[i].toFixed(1)})`);
          }
          frames.push({
            turn: Number(st.turn) || 0,
            pp: Number(st.me.resource ?? 0) || 0,
            combo: Number(st.me.counters?.combo ?? 0) || 0,
            myHp: Number(st.me.health ?? st.me.hp ?? 0) || 0,
            oppHp: Number(st.opponent?.health ?? st.opponent?.hp ?? 0) || 0,
            emblems: embList(st),
            anaEmb: embHas(st, ANA),
            hand: handStr(st.me),
            dearInHand: dearInHand ? cardStr(dearInHand) : '（不在手）',
            myBoard: boardStr(st.me),
            oppBoard: boardStr(st.opponent),
            chosenScore: Number(scores[chosenIdx] ?? NaN),
            altSep,
            candCount: actions.length,
          });
        }
      }
    }
    const stepIdx = myTurn && chosenIdx >= 0 ? chosenIdx
      : (myTurn ? (acts.findIndex(isEnd) >= 0 ? acts.findIndex(isEnd) : 0) : 0);
    if (stepIdx >= 0 && acts[stepIdx]?.type === 'END_TURN') endTurn += 1;
    const res = await env.step([stepIdx]);
    await env.observe();
    if (res.termReason?.[0] != null) {
      result = res.termReason[0];
      break;
    }
  }
  if (frames.length) {
    sepCount += frames.length;
    if (result === 'me') sepWin += 1;
    else if (result === 'opponent') sepLose += 1;
    cases.push({ g, seed, result, frames, endTurn });
  }
}

const line = (s) => console.log(s);
line('');
line('══════════════════════════════════════════════════════════════════════');
line(`「无鹿王纹章时超进化鹿王」决策点统计（deck ${MAIN} vs deck ${OPP} 镜像，heur 对手）`);
line(`配置：fuel=${FUEL} fuelNoEmb=${FUEL_NO_EMB} dearPlay=${DEAR_PLAY} dearSep=${DEAR_SEP} dearSepNoEmb=${DEAR_SEP_NO_EMB}`);
line(`样本：${GAMES} 局（seed 基准 ${BASE}）`);
line('──────────────────────────────────────────────────────────────────────');
line(`含该决策点的局：${cases.length} 局`);
line(`  其中赢：${sepWin} 局    输：${sepLose} 局    未终局：${cases.length - sepWin - sepLose} 局`);
line(`决策点总数：${sepCount} 个`);
line('══════════════════════════════════════════════════════════════════════');

const losers = cases.filter((c) => c.result === 'opponent');
line('');
line(`■ 输了且发生过「无纹章超进化鹿王」的局：${losers.length} 局`);
line('');
for (const c of losers) {
  line('┌────────────────────────────────────────────────────────────────────');
  line(`│ 局 seed=${c.seed}（第 ${c.g} 局）  结果：输  终局回合 T${c.frames[c.frames.length - 1].turn}  本局 END_TURN 次数=${c.endTurn}`);
  line(`│ 本局该决策点 ${c.frames.length} 个`);
  for (let i = 0; i < c.frames.length; i += 1) {
    const f = c.frames[i];
    line('│');
    line(`│ [点 ${i + 1}] T${f.turn}  PP=${f.pp}  combo=${f.combo}  我 ${f.myHp} 血 / 对手 ${f.oppHp} 血`);
    line(`│   纹章区：${f.emblems.length ? f.emblems.join('  ') : '（无）'}   安娜提玛纹章=${f.anaEmb ? '有' : '无'}   鹿王纹章=无`);
    line(`│   手牌：${f.hand}`);
    line(`│   我场：${f.myBoard}`);
    line(`│   对场：${f.oppBoard}`);
    line(`│   选中动作：超进化 冰界鹿王（分 ${f.chosenScore.toFixed(1)}）`);
    line(`│   其余超进化候选：${f.altSep.length ? f.altSep.join('  ') : '（无）'}`);
    line(`│   候选总数：${f.candCount}`);
  }
  line('└────────────────────────────────────────────────────────────────────');
  line('');
}

const winners = cases.filter((c) => c.result === 'me');
if (winners.length) {
  line(`（对照）赢了且发生过该决策点的局：${winners.length} 局`);
  for (const c of winners) {
    for (const f of c.frames) {
      line(`  T${f.turn} PP=${f.pp} combo=${f.combo} 安娜纹章=${f.anaEmb ? '有' : '无'} 手牌：${f.hand}`);
    }
  }
  line('');
}

// 3d 门控的真实判定分布（每个「超进化鹿王」决策点一次）。
if (GATE_STATS.length) {
  const n = GATE_STATS.length;
  const cnt = (f) => GATE_STATS.filter(f).length;
  line('=== 3d 门控判定分布 ===');
  line(`判定次数=${n}`);
  line(`  ammoEnough=true : ${cnt((d) => d.ammoEnough)} (${(cnt((d) => d.ammoEnough) / n * 100).toFixed(1)}%)`);
  line(`  needClear=true  : ${cnt((d) => d.needClear)} (${(cnt((d) => d.needClear) / n * 100).toFixed(1)}%)`);
  line(`  取消加价(gate=false): ${cnt((d) => !d.gate)} (${(cnt((d) => !d.gate) / n * 100).toFixed(1)}%)`);
  line(`  加价保留(gate=true) : ${cnt((d) => d.gate)} (${(cnt((d) => d.gate) / n * 100).toFixed(1)}%)`);
  const gaps = GATE_STATS.map((d) => d.gap);
  const plays = GATE_STATS.map((d) => d.playable);
  line(`  gap      均值=${(gaps.reduce((a, b) => a + b, 0) / n).toFixed(2)}  分布=${JSON.stringify([0, 1, 2, 3].map((g) => `${g}:${gaps.filter((x) => x === g).length}`))}`);
  line(`  playable 均值=${(plays.reduce((a, b) => a + b, 0) / n).toFixed(2)}  分布=${JSON.stringify([0, 1, 2, 3, 4].map((p) => `${p}:${plays.filter((x) => x === p).length}`))}`);
  line('');
}
