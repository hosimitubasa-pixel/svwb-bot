// 只读诊断：连击妖（deck11）**核心链实际执行度**。
//
// 用户的质疑是「这套卡组没有特化不合理，运行逻辑不一样」。要判断这句话的后果，
// 首先得知道这条链在对局里到底跑没跑起来：
//   1. 安娜提玛（`10714110`）第几回合落地 —— 它是纹章的唯一来源；
//   2. 纹章（`操量的安纳提玛·达斯特迪兹`，吟唱 3）在场几个我方回合；
//   3. 回合末真的满足 `combo >= 3` 的次数（= 牌库被 +1/+1 的次数，上限 3）；
//   4. 收头时场上「能打脸」的随从数量与总攻 —— 这是 buff 兑现成伤害的唯一出口。
//
// 口径与 `bench.mjs` 的 `r12mix1` 完全一致：`positionValue + 1·Φ(s')`，12 步 rollout。
//
//   node tools/train/tmp_d11_chain.mjs --deck 11 --decks 0,2,11,62 --games 6 \
//        --phi-model data/phi-learned-d11-blend-pw.json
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
const OPPS = String(arg('decks', '11')).split(',').map((s) => s.trim())
  .filter((s) => s !== '').map(Number).filter((n) => Number.isFinite(n));
const GAMES = Number(arg('games', 6));
const BASE = Number(arg('seed', 20260201));
const MAXT = Number(arg('max-turns', 40));
const PHI_PATH = String(arg('phi-model', '')).trim();
const DETAIL = Number(arg('detail', 0)) === 1;
// 安娜提玛本体。纹章实例上的 `grantCardId` 也是它（见 src/core/emblem.js L41）。
const ANA = 10714110;
// 纹章吟唱 3 ⇒ 一局最多兑现 3 次。
const TRIG_CAP = 3;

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
};
// 「纹章不在场时把安娜提玛打上场 / 进化它」两个入口旋钮（默认 0 = 与基线口径一致）。
const PLAY_ANA = Number(arg('play-ana', 0)) || 0;
const EVO_MISSING = Number(arg('evo-missing', 0)) || 0;
// 回合末兑现加价（纹章在场且 combo 达标时抬价收手）。纹章罕在时它没触发机会，
// 入口旋钮打开后这一项才第一次有实战意义。
const TURN_END_TRIG = Number(arg('turn-end-trig', 0)) || 0;
// （2d）达标之后把「连击填充弹」（0/1 费牌）留住。负值 = 压价。
// `keep-fill` 是同一件事的行为侧观测口径：每次我方收手时手里还剩几张 0/1 费牌。
const FILL_HOLD = Number(arg('fill-hold', 0)) || 0;
const FILL_MAX_COST = Number(arg('fill-max-cost', 1));
const FILL_COST = Number.isFinite(FILL_MAX_COST) ? FILL_MAX_COST : 1;
if (PLAY_ANA !== 0 || EVO_MISSING !== 0 || TURN_END_TRIG !== 0 || FILL_HOLD !== 0) {
  mixOpts.anathemaCards = [ANA];
  mixOpts.anathemaMaxTrig = TRIG_CAP;
  if (PLAY_ANA !== 0) mixOpts.anathemaPlayAnaBias = PLAY_ANA;
  if (EVO_MISSING !== 0) mixOpts.anathemaEvoMissingBias = EVO_MISSING;
  if (TURN_END_TRIG !== 0) mixOpts.anathemaTurnEndTrigBias = TURN_END_TRIG;
  if (FILL_HOLD !== 0) {
    mixOpts.anathemaFillHoldBias = FILL_HOLD;
    mixOpts.anathemaFillMaxCost = FILL_COST;
  }
}

const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', heurOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const myDecide = (st) => {
  const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const anaEmblem = (p) => (p?.emblems ?? []).find((e) => e && e.grantCardId === ANA) ?? null;
const tagsOf = (u) => [...(u?.grants ?? []), ...(u?.keywords ?? [])]
  .map((x) => (typeof x === 'string' ? x : (x?.key ?? x?.name ?? '')))
  .map((s) => String(s).toLowerCase());
const hitsFace = (u) => tagsOf(u).some((k) => k.includes('canhitleader') || k.includes('疾驰') || k === 'storm');
const atkOf = (u) => Number(u?.attack ?? u?.atk ?? 0) || 0;

const rows = [];
const details = [];

for (const OPP of OPPS) {
  const oppDeck = lib.decks[OPP];
  const agg = {
    games: 0, wins: 0, losses: 0, draws: 0,
    anaSeen: 0, anaTurnSum: 0, anaTurnMin: null, anaTurnMax: null,
    handGames: 0, handPlayed: 0, handTurnSum: 0,
    emblemTurnSum: 0, emblemGames: 0,
    trigSum: 0, trigCapHit: 0,
    comboMaxSum: 0, comboMaxPeak: 0,
    faceSum: 0, faceAtkSum: 0, faceAtkPeak: 0,
    myTurns: 0,
    // 填充弹留存：我方每次收手时手里还剩几张 0/1 费牌（`FILL_COST` 以下）。
    fillSum: 0, fillZero: 0, fillEndTurns: 0, fillPlayed: 0,
  };
  for (let g = 0; g < GAMES; g += 1) {
    const seed = (BASE + g * 7919 + OPP * 104729) >>> 0;
    const env = new VectorEnv({
      ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
      deckMode: 'vsPool', opponentDecider: heurDecide,
    });
    await env.observe();
    let over = null;
    let anaTurn = null;
    let emblemTurns = 0;
    let trig = 0;
    let comboMax = 0;
    let faceMax = 0;
    let faceAtkMax = 0;
    let myTurns = 0;
    let fillSum = 0;
    let fillZero = 0;
    let fillEndTurns = 0;
    const emblemSeenTurns = new Set();
    const anaHandTurns = new Set();
    for (let steps = 0; steps < 5000; steps += 1) {
      const st = env.stateAt[0];
      const acts = env.actions[0];
      if (!st || !Array.isArray(acts) || acts.length === 0) break;
      const picked = myDecide(st);
      let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
      const endIdx = acts.findIndex((x) => x?.type === 'END_TURN');
      if (a < 0) a = endIdx >= 0 ? endIdx : acts.length - 1;
      if (st.activePlayer === 'me') {
        const turn = Number(st.turn) || 0;
        const em = anaEmblem(st.me);
        const anaOnBoard = (st.me.board ?? []).some((u) => u?.cardId === ANA);
        if (anaTurn === null && (anaOnBoard || em)) anaTurn = turn;
        if (em) emblemSeenTurns.add(turn);
        // 「摸到了但没打」和「压根没摸到」是两种完全不同的病，修法也不同：
        //   前者是出牌定价问题，后者是过牌定价问题。所以要分开计数。
        if (Array.isArray(st.me.hand) && st.me.hand.some((c) => c && Number(c.cardId ?? c.id) === ANA)) {
          anaHandTurns.add(turn);
        }
        const combo = Number(st.me.counters?.combo ?? 0) || 0;
        if (combo > comboMax) comboMax = combo;
        if (acts[a].type === 'END_TURN') {
          myTurns += 1;
          // 收手那一刻纹章还在、且本回合连击已达标 ⇒ 回合末会兑现一次。
          if (em && combo >= 3) trig += 1;
          // 填充弹留存：收手时手里还剩几张 0/1 费牌。这是「子弹有没有被留住」的直接读数，
          // 比胜率灵敏得多 —— 剂量扫描先看这一列，看它是否响应，再看胜率。
          // 费用取**原始费用**（`originalCost ?? cost`），与 rollout 里 2d 规则的判据一致：
          // 降费只改 `cost`，读 `cost` 会把「降到 0 费的アナテマ/セタス」也算成填充弹。
          const handNow = Array.isArray(st.me.hand) ? st.me.hand : [];
          const fillLeft = handNow.filter((c) => {
            const cs = Number(c?.originalCost ?? c?.cost);
            return Number.isFinite(cs) && cs >= 0 && cs <= FILL_COST;
          }).length;
          fillEndTurns += 1;
          fillSum += fillLeft;
          if (fillLeft === 0) fillZero += 1;
          const f = (st.me.board ?? []).filter(hitsFace);
          if (f.length > faceMax) faceMax = f.length;
          const fat = f.reduce((s, u) => s + atkOf(u), 0);
          if (fat > faceAtkMax) faceAtkMax = fat;
        }
      }
      const res = await env.step([a]);
      over = res.termReason[0];
      await env.observe();
      if (over !== null) break;
    }
    emblemTurns = emblemSeenTurns.size;
    agg.games += 1;
    agg.myTurns += myTurns;
    const w = String(over ?? '?');
    if (w === 'me') agg.wins += 1;
    else if (w === 'opponent') agg.losses += 1;
    else agg.draws += 1;
    if (anaTurn !== null) {
      agg.anaSeen += 1;
      agg.anaTurnSum += anaTurn;
      agg.anaTurnMin = agg.anaTurnMin === null ? anaTurn : Math.min(agg.anaTurnMin, anaTurn);
      agg.anaTurnMax = agg.anaTurnMax === null ? anaTurn : Math.max(agg.anaTurnMax, anaTurn);
    }
    if (emblemTurns > 0) { agg.emblemGames += 1; agg.emblemTurnSum += emblemTurns; }
    if (anaHandTurns.size > 0) {
      agg.handGames += 1;
      agg.handTurnSum += anaHandTurns.size;
      if (anaTurn !== null) agg.handPlayed += 1;
    }
    agg.trigSum += Math.min(trig, TRIG_CAP);
    if (trig >= TRIG_CAP) agg.trigCapHit += 1;
    agg.comboMaxSum += comboMax;
    if (comboMax > agg.comboMaxPeak) agg.comboMaxPeak = comboMax;
    agg.faceSum += faceMax;
    agg.faceAtkSum += faceAtkMax;
    if (faceAtkMax > agg.faceAtkPeak) agg.faceAtkPeak = faceAtkMax;
    agg.fillSum += fillSum;
    agg.fillZero += fillZero;
    agg.fillEndTurns += fillEndTurns;
    if (DETAIL) {
      details.push(`  seed${seed} vs deck${OPP} ${w === 'me' ? 'W' : w === 'opponent' ? 'L' : 'D'} | 安娜提玛首现 T${anaTurn ?? '-'} | 持牌 ${anaHandTurns.size} 回合 | 纹章 ${emblemTurns} 回合 | 兑现 ${trig} | combo 峰值 ${comboMax} | 疾驰峰值 ${faceMax} 体/${faceAtkMax} 攻 | 我方回合 ${myTurns}`);
    }
  }
  rows.push({ OPP, name: oppDeck?.name ?? '', ...agg });
}

const f1 = (a, b) => (b ? (a / b).toFixed(2) : '-');
const out = [];
out.push(`[连击妖核心链] deck${MAIN}（r12mix1）vs 各对手，seed ${BASE}，每对手 ${GAMES} 局`);
out.push('对手 | W-L-D | 安娜提玛出场局 | 首现回合(均/范围) | **手牌持有局 → 其中打出** | 持牌回合(均) | 纹章在场局 | 纹章在场回合(均) | 回合末兑现次数(均 上限3) | 兑满3次局 | combo峰值(均/最高) | 收手时疾驰体(均) | 收手时疾驰总攻(均/最高) | **收手时手握填充弹(均)** | 收手时零填充弹占比');
for (const r of rows) {
  out.push(`deck${r.OPP} ${r.name} | ${r.wins}-${r.losses}-${r.draws} | ${r.anaSeen}/${r.games} | ${f1(r.anaTurnSum, r.anaSeen)} (${r.anaTurnMin ?? '-'}~${r.anaTurnMax ?? '-'}) | ${r.handGames}/${r.games} → ${r.handPlayed} | ${f1(r.handTurnSum, r.handGames)} | ${r.emblemGames}/${r.games} | ${f1(r.emblemTurnSum, r.emblemGames)} | ${f1(r.trigSum, r.games)} | ${r.trigCapHit}/${r.games} | ${f1(r.comboMaxSum, r.games)}/${r.comboMaxPeak} | ${f1(r.faceSum, r.games)} | ${f1(r.faceAtkSum, r.games)}/${r.faceAtkPeak} | ${f1(r.fillSum, r.fillEndTurns)} | ${f1(r.fillZero * 100, r.fillEndTurns)}%`);
}
const tot = rows.reduce((s, r) => ({
  games: s.games + r.games, wins: s.wins + r.wins, losses: s.losses + r.losses,
  anaSeen: s.anaSeen + r.anaSeen, trigSum: s.trigSum + r.trigSum,
  emblemGames: s.emblemGames + r.emblemGames, trigCapHit: s.trigCapHit + r.trigCapHit,
  myTurns: s.myTurns + r.myTurns, handGames: s.handGames + r.handGames, handPlayed: s.handPlayed + r.handPlayed,
}), { games: 0, wins: 0, losses: 0, anaSeen: 0, trigSum: 0, emblemGames: 0, trigCapHit: 0, myTurns: 0, handGames: 0, handPlayed: 0 });
out.push('');
out.push(`合计 ${tot.games} 局 ${tot.wins}-${tot.losses} | 安娜提玛出场 ${tot.anaSeen}/${tot.games} (${f1(tot.anaSeen * 100, tot.games)}%) | 手牌持有 ${tot.handGames}/${tot.games} (${f1(tot.handGames * 100, tot.games)}%) → 其中打出 ${tot.handPlayed}/${tot.handGames} (${f1(tot.handPlayed * 100, tot.handGames)}%) | 纹章在场 ${tot.emblemGames}/${tot.games} (${f1(tot.emblemGames * 100, tot.games)}%) | 回合末兑现合计 ${tot.trigSum} 次 (${f1(tot.trigSum, tot.games)} 次/局，上限 ${TRIG_CAP}) | 兑满 ${tot.trigCapHit} 局 | 我方总回合 ${tot.myTurns}`);
if (DETAIL) { out.push(''); out.push(...details); }
console.log(out.join('\n'));
