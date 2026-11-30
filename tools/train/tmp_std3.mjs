// deck 130 三项硬标准的量化探针。
//
// 用户给的三条标准（照抄）：
//   1. 场面交换
//   2. 进化回合后连击卡要触发 90% 以上，除了发芽可以当弹药
//   3. 如果抽卡修好，可能会爆牌，能够进行手牌管理，保证抽卡不爆
//
// 本文件只负责「量出来」，不改任何决策。三个标准的操作性定义：
//
//   【标准1 场面交换】只统计**我方回合内**的攻击，按进化回合分前后两段。
//     · 交换 = ATTACK 且 targetKind==='UNIT'
//     · 交易结果用我方回合内 uid 消失来判定：
//         win  = 敌方随从消失、我方攻击者仍在   → 赚
//         even = 双方都消失                      → 平
//         lose = 我方攻击者消失、敌方仍在        → 亏（白送）
//     · 交换净值 = 敌方随从总死亡 − 我方随从总死亡
//   判据：「白送」占比要低、t1–t4（进化前）要有实际交换而不是一味打脸。
//
//   【标准2 连击触发】从能进化的回合起（先手 t5 / 后手 t4，读 ruleset），
//     统计带 combo 门槛（gate.src='counter' & key='combo' & min>=1）的牌被打出时
//     是否真的触发。発芽の組員 单独剔除（用户明确说它可以当弹药）。
//     判据：触发率 ≥ 90%。
//     注意连击含自己：打出后 combo = 打出前 combo + 1，用打出后的值比 min。
//
//   【标准3 爆牌】手牌上限 9（ruleset.handMax）。两种口径都记：
//     · 预测溢出：打出/触发一次抽牌时 max(0, 手牌 + 抽数 − 9) 之和
//     · 满手回合数：回合结束时手牌 == 9 的回合数
//     · 可避免的爆牌：抽牌发生前手牌已 ≥ 9 − 抽数（说明是先把自己塞满再抽）
//   判据：预测溢出接近 0。
import { writeFileSync } from 'node:fs';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards, resolveActionTuning } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, loadPhiModel, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 130));
const OPP = Number(arg('opp-deck', 11));
const GAMES = Number(arg('games', 24));
const BASE = Number(arg('seed', 20260101));
const MAXT = Number(arg('max-turns', 40));
const OUT = String(arg('out', 'tmp_std3.log'));
const TRACE_OUT = String(arg('trace-out', 'tmp_std3_trace.log'));
const CGW_RAW = arg('combo-gate-draw-wait', null);
const CGW = CGW_RAW == null ? null : (Number(CGW_RAW) || 0);
const BTP = Number(arg('bad-trade-penalty', 0)) || 0;
const CPB = Number(arg('combo-prep-bias', 0)) || 0;
const OVG = Number(arg('overflow-guard', 0)) || 0;
// `--inner-combo-bias` 用 null 哨兵：0 是合法值（关掉），不能用 `|| 0` 吞掉。
const ICB_RAW = arg('inner-combo-bias', null);
const ICB = ICB_RAW == null ? null : (Number(ICB_RAW) || 0);

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_MODEL = loadPhiModel('data/phi-learned-d130-pw.json');
const MIX_LAMBDA = Number(arg('mix-lambda', 3));

const TUNE = { ...resolveActionTuning(deck) };
delete TUNE.evolveKeyCards;
if (CGW != null) TUNE.comboGateDrawWait = CGW;
if (BTP !== 0) TUNE.badTradePenalty = BTP;
if (CPB !== 0) TUNE.comboPrepBias = CPB;
if (OVG !== 0) TUNE.overflowGuard = OVG;
if (ICB !== null) TUNE.innerComboBias = ICB;
const mixOpts = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: 12,
  ...TUNE,
  keyCards: KC,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + MIX_LAMBDA * v;
  },
};

// ---- 卡名 / id 索引 ----
const NAME_BY_ID = new Map();
const ID_BY_NAMEJA = new Map();
const CARD_BY_ID = new Map();
for (const c of (cards.cards ?? [])) {
  if (c?.id == null) continue;
  const id = String(c.id);
  CARD_BY_ID.set(id, c);
  NAME_BY_ID.set(id, c.nameJa ?? c.name ?? id);
  for (const k of [c.nameJa, c.name]) if (k) ID_BY_NAMEJA.set(String(k), id);
}
const cardName = (id) => NAME_BY_ID.get(String(id)) ?? String(id);
const ID_GRACE = ID_BY_NAMEJA.get('発芽の組員') ?? null;
// 备用：卡库名可能是「発芽の組員」的变体，按前缀再兜一次。
if (!ID_GRACE) {
  for (const [k, v] of ID_BY_NAMEJA) if (k.startsWith('発芽')) { ID_BY_NAMEJA.set('発芽の組員', v); break; }
}

// ---- 门槛表：combo gate（抽牌 / 伤害两条通道都算「连击卡」）----
const gateOfCard = (id) => {
  const c = CARD_BY_ID.get(String(id));
  if (!c) return null;
  const eff = c.effects ?? {};
  const scan = (arr) => {
    if (!Array.isArray(arr)) return null;
    for (const d of arr) {
      const g = d?.gate;
      if (g && String(g.src ?? '') === 'counter' && String(g.key ?? '') === 'combo' && Number(g.min) > 0) {
        return Number(g.min);
      }
    }
    return null;
  };
  const onPlay = eff.onPlay ?? {};
  const fromDraw = scan(onPlay.draw);
  if (fromDraw != null) return { min: fromDraw, kind: 'draw' };
  const fromDmg = scan(onPlay.damage);
  if (fromDmg != null) return { min: fromDmg, kind: 'damage' };
  return null;
};
const GATE = new Map();
for (const id of CARD_BY_ID.keys()) {
  const g = gateOfCard(id);
  if (g) GATE.set(id, g);
}

// ---- 抽牌量：onPlay.draw 的 count 之和（无 gate 或 gate 已满足时）----
const drawCountOf = (id) => {
  const c = CARD_BY_ID.get(String(id));
  const arr = c?.effects?.onPlay?.draw;
  if (!Array.isArray(arr)) return 0;
  let n = 0;
  for (const d of arr) if (!d?.gate) n += Number(d.count) || 0;
  return n;
};

const heurOpts = { keywords: KEYWORD_VALUE };
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', heurOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const myDecide = (st) => {
  const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const HMAX = Number(ruleset.handMax) || 9;
const evoFrom = Number(ruleset.raw?.evolution?.evolve?.fromTurn?.first ?? 5);

const boardOf = (st) => (Array.isArray(st?.me?.board) ? st.me.board : []);
const oppBoardOf = (st) => (Array.isArray(st?.opponent?.board) ? st.opponent.board : []);
const handOf = (st) => (Array.isArray(st?.me?.hand) ? st.me.hand : []);
const uidsOf = (arr) => new Set(arr.map((u) => String(u?.uid ?? '')));

// ---- 统计容器 ----
const phaseKey = (turn) => (turn >= evoFrom ? 'post' : 'pre');
const mkPhase = () => ({
  atkUnit: 0, atkFace: 0, tradeWin: 0, tradeEven: 0, tradeLose: 0,
  oppDeath: 0, myDeath: 0, turns: 0,
});
const S = {
  pre: mkPhase(), post: mkPhase(),
  combo: { plays: 0, fired: 0, byCard: new Map() }, // 仅进化回合后、排除発芽
  comboEarly: { plays: 0, fired: 0 },               // 进化前（只做参考）
  // 白打现场：曲千代/舎弟頭 在 combo<min 时被叫出来的那一刻长什么样。
  // 要区分两种白打：(a) 敌方场面压着、只能当解牌救场（合理）；
  // (b) 敌方空场/自己 PP 还剩一堆，纯属有费就出（应该等）。
  whiff: [], // {turn, name, combo, need, pp, ppLeft, oppBoard, oppAtk, myBoard}
  badTrade: [], // 进化后白送现场 {turn, mine, theirs, myAtk, myHp, thAtk, thHp}
  overflow: 0, overflowEvents: 0, hand9Turns: 0, handMaxSeen: 0,
  drawEvents: 0, drawsAttempted: 0,
  games: [],                                         // {seed, result, turns}
};

const lines = [];
const lossBlocks = [];

for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed,
    maxTurns: MAXT, deckMode: 'vsPool', opponentDecider: heurDecide,
  });
  await env.observe();
  let over = null;
  const trace = [];

  for (let steps = 0; steps < 6000; steps += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;
    const myTurn = st.activePlayer === 'me';
    const turn = Number(st.turn) || 0;
    const ph = phaseKey(turn);

    const picked = myDecide(st);
    let ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (ai < 0) ai = acts.findIndex((x) => x?.type === 'END_TURN');
    if (ai < 0) ai = acts.length - 1;
    const act = acts[ai];

    const comboBefore = Number(st?.me?.counters?.combo ?? 0) || 0;
    const handBefore = handOf(st).length;
    const myUidsBefore = uidsOf(boardOf(st));
    const oppUidsBefore = uidsOf(oppBoardOf(st));
    const atkU = (myTurn && act?.type === 'ATTACK' && act.targetKind === 'UNIT')
      ? boardOf(st)[Number(act.attackerIndex)] : null;
    const tgtU = (myTurn && act?.type === 'ATTACK' && act.targetKind === 'UNIT')
      ? oppBoardOf(st)[Number(act.targetIndex)] : null;

    if (myTurn) S[ph].turns += 1;

    // ---- 标准2 / 标准3：连击卡与抽牌（只看我方动作）----
    let note = '';
    if (myTurn && act?.type === 'PLAY_CARD') {
      const cid = String(act.cardId ?? '');
      const comboAfter = comboBefore + 1;
      const gate = GATE.get(cid);
      if (gate) {
        const isGrace = ID_GRACE != null && cid === ID_GRACE;
        const fired = comboAfter >= gate.min;
        const bucket = turn >= evoFrom ? S.combo : S.comboEarly;
        if (!isGrace) {
          bucket.plays += 1;
          if (fired) bucket.fired += 1;
          if (turn >= evoFrom) {
            const k = cid;
            if (!S.combo.byCard.has(k)) S.combo.byCard.set(k, { name: cardName(cid), min: gate.min, plays: 0, fired: 0 });
            const rec = S.combo.byCard.get(k);
            rec.plays += 1;
            if (fired) rec.fired += 1;
          }
        }
        note += ` [连击卡 ${cardName(cid)} 需${gate.min} 打出后${comboAfter}${isGrace ? ' (发芽·弹药)' : ''}]`
          + (fired ? ' 触发' : ' ✗白打');
        if (!fired && !isGrace && turn >= evoFrom) {
          const ob = oppBoardOf(st);
          // 「物理可达性」：这一手打出去之后连击 = comboBefore+1，还差 need 张。
          // 手里（排除这张）还有没有 `need` 张、且它们的总费 ≤ 打完这张后剩下的 PP？
          // 不满足 ⇒ 本回合无论怎么排序都到不了 gate，属于手牌/费用限制而非决策错误。
          const needLeft = Math.max(0, (Number(gate.min) || 0) - (comboBefore + 1));
          const costSelf = Number(CARD_BY_ID.get(cid)?.cost) || 0;
          const ppNow = Number(st.me.resource) || 0;
          const handArr = Array.isArray(st.me.hand) ? st.me.hand : [];
          const others = [];
          for (let q = 0; q < handArr.length; q += 1) {
            if (q === Number(act.handIndex ?? -1)) continue;
            const hq = handArr[q];
            if (!hq) continue;
            others.push(Number(hq.cost ?? 0) || 0);
          }
          others.sort((a, b) => a - b);
          const feasible = needLeft <= 0 || (others.length >= needLeft
            && others.slice(0, needLeft).reduce((a, b) => a + b, 0) <= (ppNow - costSelf));
          S.whiff.push({
            turn, name: cardName(cid), combo: comboBefore, need: gate.min,
            pp: ppNow, cost: costSelf, needLeft, feasible,
            oppBoard: ob.length,
            oppAtk: ob.reduce((a, u) => a + (Number(u?.attack) || 0), 0),
            oppHp: Number(st.opponent?.hp) || 0,
            myBoard: boardOf(st).length,
            hand: handBefore,
          });
        }
      }
      // 抽牌溢出预测：只算不设 gate 的 draw 段（设了 gate 的看是否触发）
      let dc = 0;
      const drawArr = CARD_BY_ID.get(cid)?.effects?.onPlay?.draw;
      if (Array.isArray(drawArr)) {
        for (const d of drawArr) {
          const gmin = Number(d?.gate?.min) || 0;
          const ok = !d?.gate || (comboBefore + 1) >= gmin;
          if (ok) dc += Number(d.count) || 0;
        }
      }
      if (dc > 0) {
        S.drawEvents += 1;
        S.drawsAttempted += dc;
        // 打出这张牌本身占 1 张手牌，先出后抽
        const handAfterPlay = Math.max(0, handBefore - 1);
        const ov = Math.max(0, handAfterPlay + dc - HMAX);
        if (ov > 0) {
          S.overflow += ov;
          S.overflowEvents += 1;
          note += ` ✗爆牌${ov}张(手${handAfterPlay}+抽${dc}>${HMAX})`;
        } else {
          note += ` 抽${dc}(手${handAfterPlay})`;
        }
      }
    }

    // 血量字段：state 上是 `health`（不是 `hp`）。第一版写成 `.hp` 时全员 undefined。
    const myHp = Number(st.me.health ?? st.me.hp ?? 0) || 0;
    const opHp = Number(st.opponent.health ?? st.opponent.hp ?? 0) || 0;
    // 每个动作**单独一行**（原来是逗号拼成一整行，负局无法逐行读）。
    trace.push(`t${turn}${myTurn ? '我' : '敌'} ${act?.type === 'END_TURN' ? '结束回合' : act?.type}`
      + `${act?.type === 'PLAY_CARD' ? ' ' + cardName(act.cardId) : ''}`
      + `${act?.type === 'EVOLVE' ? (act.mode === 'super' ? '超进化' : '进化') + ' ' + cardName(boardOf(st)[Number(act.attackerIndex)]?.cardId) : ''}`
      + `${act?.type === 'ATTACK' ? ` ${cardName(boardOf(st)[Number(act.attackerIndex)]?.cardId)}→${act.targetKind === 'UNIT' ? cardName(oppBoardOf(st)[Number(act.targetIndex)]?.cardId) : '主战者'}` : ''}`
      + ` | 连击${comboBefore} PP${st.me.resource}/${st.me.maxResource} 手${handBefore} 我场${boardOf(st).length} 敌场${oppBoardOf(st).length} 血${myHp}/${opHp}`
      + note);

    const res = await env.step([ai]);
    over = res.termReason[0];
    await env.observe();
    if (over !== null) break;

    const st2 = env.stateAt[0];
    if (!st2) break;

    // ---- 标准1：只在「同一个我方回合内」结算交换 ----
    if (myTurn && st2.activePlayer === 'me') {
      const myAfter = uidsOf(boardOf(st2));
      const oppAfter = uidsOf(oppBoardOf(st2));
      let myDead = 0;
      for (const u of myUidsBefore) if (!myAfter.has(u)) myDead += 1;
      let oppDead = 0;
      for (const u of oppUidsBefore) if (!oppAfter.has(u)) oppDead += 1;
      S[ph].myDeath += myDead;
      S[ph].oppDeath += oppDead;
      if (act?.type === 'ATTACK') {
        const aUid = String(atkU?.uid ?? '');
        if (act.targetKind === 'UNIT') {
          S[ph].atkUnit += 1;
          const iDied = aUid && !myAfter.has(aUid);
          const oDied = oppDead > 0;
          if (oDied && !iDied) S[ph].tradeWin += 1;
          else if (oDied && iDied) S[ph].tradeEven += 1;
          else if (!oDied && iDied) {
            S[ph].tradeLose += 1;
            if (ph === 'post') {
              S.badTrade.push({
                turn, mine: cardName(atkU?.cardId), theirs: cardName(tgtU?.cardId),
                myAtk: Number(atkU?.attack) || 0, myHp: Number(atkU?.health) || 0,
                thAtk: Number(tgtU?.attack) || 0, thHp: Number(tgtU?.health) || 0,
                thMaxHp: Number(tgtU?.maxHealth) || 0,
              });
            }
          }
        } else {
          S[ph].atkFace += 1;
        }
      }
    }
    // ---- 标准3：满手 ----
    const hNow = handOf(st2).length;
    if (hNow > S.handMaxSeen) S.handMaxSeen = hNow;
    if (myTurn && st2.activePlayer !== 'me' && hNow >= HMAX) S.hand9Turns += 1;
  }

  const resStr = String(over);
  S.games.push({ seed, result: resStr, turns: trace.length });
  lines.push(`s${seed} ${resStr === 'me' ? '胜' : resStr === 'opponent' ? '负' : '平'} (${trace.length} 步)`);
  if (resStr === 'opponent') {
    lossBlocks.push([`===== 负局 seed=${seed} =====`, ...trace, '']);
  }
  if (String(over) === 'me') lines[lines.length - 1] += ' ✓';
}

const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '-');
const wins = S.games.filter((x) => x.result === 'me').length;
const losses = S.games.filter((x) => x.result === 'opponent').length;
const drawsN = S.games.length - wins - losses;

const R = [];
R.push(`[汇总] deck${MAIN} vs deck${OPP} ${S.games.length} 局：胜${wins} 负${losses} 平${drawsN}`
  + `  CGW=${CGW == null ? `继承deck(${TUNE.comboGateDrawWait ?? 0})` : CGW}`
  + `  BTP=${BTP} CPB=${CPB} OVG=${OVG} ICB=${ICB === null ? '继承arm(60)' : ICB}  手牌上限${HMAX}  进化回合先手t${evoFrom}`);
R.push('');
R.push('=== 标准1：场面交换（仅我方回合）===');
R.push('  阶段            我方回合数  攻击随从  攻击主战  交易赚  交易平  交易亏(白送)  敌随从死  我随从死  净值');
for (const [k, label] of [['pre', `进化前 t1–t${evoFrom - 1}`], ['post', `进化后 t${evoFrom}+`]]) {
  const p = S[k];
  const trades = p.tradeWin + p.tradeEven + p.tradeLose;
  R.push(`  ${label.padEnd(16)} ${String(p.turns).padStart(6)}  ${String(p.atkUnit).padStart(8)}  ${String(p.atkFace).padStart(8)}`
    + `  ${String(p.tradeWin).padStart(6)}  ${String(p.tradeEven).padStart(6)}  ${String(p.tradeLose).padStart(9)}`
    + `  ${String(p.oppDeath).padStart(8)}  ${String(p.myDeath).padStart(8)}  ${String(p.oppDeath - p.myDeath).padStart(6)}`
    + `   (交易${trades}次 白送率${pct(p.tradeLose, trades)})`);
}
R.push('');
R.push('=== 标准2：连击卡触发率（进化回合后，排除発芽の組員）===');
R.push(`  打出 ${S.combo.plays} 次，触发 ${S.combo.fired} 次 = ${pct(S.combo.fired, S.combo.plays)}   [目标 ≥90%]`);
R.push(`  对照：进化前 打出 ${S.comboEarly.plays} 次，触发 ${S.comboEarly.fired} 次 = ${pct(S.comboEarly.fired, S.comboEarly.plays)}`);
for (const [, v] of [...S.combo.byCard.entries()].sort((a, b) => b[1].plays - a[1].plays)) {
  R.push(`    ${v.name.padEnd(24)} 需连击${v.min}  打出${String(v.plays).padStart(3)}  触发${String(v.fired).padStart(3)}  ${pct(v.fired, v.plays)}`);
}
if (!S.combo.plays) R.push('  （无样本）');
R.push('');
R.push('  --- 白打现场（进化回合后）---');
{
  const w = S.whiff;
  const freeWhiff = w.filter((x) => x.oppBoard === 0);
  const costlyWhiff = w.filter((x) => x.oppBoard > 0);
  R.push(`  白打 ${w.length} 次：敌方空场时白打 ${freeWhiff.length} 次，敌方有场面时白打 ${costlyWhiff.length} 次`);
  // 可达性分解：决定「触发率 90%」这个标准到底现实不现实。
  const imposs = w.filter((x) => !x.feasible);
  const avoidable = w.filter((x) => x.feasible);
  R.push(`  其中**物理不可达** ${imposs.length} 次（手里没有足够的便宜牌/PP 补齐连击），`
    + `**决策可避免** ${avoidable.length} 次`);
  if (w.length) {
    const upper = (S.combo.fired + avoidable.length) / Math.max(1, S.combo.plays);
    R.push(`  ⇒ 决策修好后的理论上限 ≈ ${(upper * 100).toFixed(1)}%`
      + `（已触发 ${S.combo.fired} + 可避免 ${avoidable.length} / 打出 ${S.combo.plays}）`);
  }
  for (const x of w) {
    R.push(`    t${x.turn} ${x.name} 连击${x.combo}/需${x.need} 费${x.pp}(牌${x.cost}) 手${x.hand}`
      + ` 敌场${x.oppBoard}(攻${x.oppAtk}) 我场${x.myBoard}`
      + `${x.feasible ? '  ← 可避免' : '  ← 物理不可达'}`
      + `${x.oppBoard === 0 ? '  (空场)' : ''}`);
  }
  if (!w.length) R.push('    （无）');
}
R.push('');
R.push('  --- 进化后白送（我方攻击敌方随从、我方死敌方没死）---');
for (const x of S.badTrade) {
  R.push(`    t${x.turn} ${x.mine}(${x.myAtk}/${x.myHp}) → ${x.theirs}(${x.thAtk}/${x.thHp})`
    + `${x.thHp > x.myAtk ? '  打不死' : ''}`);
}
if (!S.badTrade.length) R.push('    （无）');
R.push('');
R.push('=== 标准3：爆牌 / 手牌管理 ===');
R.push(`  抽牌事件 ${S.drawEvents} 次，应抽 ${S.drawsAttempted} 张`);
R.push(`  预测溢出 ${S.overflow} 张（发生在 ${S.overflowEvents} 次抽牌中）`);
R.push(`  回合末满手(${HMAX})回合数 ${S.hand9Turns}   全局最大手牌 ${S.handMaxSeen}`);
R.push('');
R.push('=== 逐局 ===');
R.push(...lines);

// `lossBlocks` 每一项是「一局的字符串数组」，直接 join('\n') 会对每个内层数组调用
// Array.prototype.toString（逗号连接）⇒ 整局被压成一行。必须 flat() 展平成一动作一行。
const lossBlocksFlat = lossBlocks.flat();
const text = [...R, '', '--- 负局完整流水 ---', ...lossBlocksFlat].join('\n');
writeFileSync(OUT, text, 'utf8');
writeFileSync(TRACE_OUT, lossBlocksFlat.join('\n') || '（无负局）', 'utf8');
console.log(R.join('\n'));
console.log(`\n[写完] ${OUT}`);
console.log(`[负局流水] ${TRACE_OUT}  共 ${losses} 局负`);
