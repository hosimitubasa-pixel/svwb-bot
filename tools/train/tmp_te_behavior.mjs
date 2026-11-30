// A7 行为验收：不看胜率，只看用户点出的四个毛病有没有修。
//
//   ① 连击：回合末 `me.counters.combo`（= 本回合打出张数）
//   ② 过牌：回合末手牌数、以及「摸到牌的动作」次数
//   ③ 证物：`神域的物证`(90001210) 的 ACTIVATE 次数（2026-11-25 之前整局 = 0）
//   ④ 妖精：`妖精`(90011110，1/1 突进) 被当脸伤卖掉 vs 用来解场 vs 留场
//
// 口径与 bench `te` 臂一致：`makeTeLeaf` + `makeTeOpts`（tools/train/te-defaults.mjs）。
// 用法：
//   node tools/train/tmp_te_behavior.mjs --games 8 --seeds 20260201,20260202 --node-cap 3000
//   node tools/train/tmp_te_behavior.mjs --arms a7 --te-combo-w 0 --te-rush-keep-w 0   # 消融对照
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { buildDeployOpts, pickDeployAction, loadDeployModel } from '../../src/decide/deploy.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { enumerateActions } from '../../src/core/legality.js';
import { makeTeLeaf, makeTeOpts } from './te-defaults.mjs';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : dflt;
};

const MAIN = Number(arg('--deck', 142));
const OPP = Number(arg('--opp-deck', 39));
const GAMES = Number(arg('--games', 8));
const MAXT = Number(arg('--max-turns', 40));
const NODE_CAP = Number(arg('--node-cap', 3000));
const ARMS = String(arg('--arms', 'a4,a7')).split(',').map((s) => s.trim()).filter(Boolean);
const SEEDS = String(arg('--seeds', '20260201,20260202'))
  .split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n));

// te-leaf 的覆盖（与 bench 同名同默认；这里只做 --te-* 的透传）
const numOver = (flag, key) => {
  const i = process.argv.indexOf(flag);
  if (i < 0) return {};
  const v = Number(process.argv[i + 1]);
  return Number.isFinite(v) ? { [key]: v } : {};
};
const TE_OVER = {
  ...numOver('--te-combo-w', 'comboW'),
  ...numOver('--te-rush-keep-w', 'rushKeepW'),
  ...numOver('--te-draw-w', 'drawW'),
  ...numOver('--te-draw-low-w', 'drawLowW'),
  ...numOver('--te-low-hand', 'lowHand'),
};

const FAIRY = '90011110';   // 妖精：1/1 突进，唯一用途就是解场
const EVIDENCE = '90001210'; // 神域的物证：1 费启动摸 1 张并自毁
const RUSH = ['突进', '疾驰'];

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];

const NAME = new Map();
for (const c of cards.cards ?? []) NAME.set(String(c.id ?? c.cardId), c.name ?? String(c.id));
const nm = (id) => NAME.get(String(id)) ?? `#${id}`;

let model = null;
try {
  model = loadDeployModel(MAIN).model;
} catch {
  model = null;
}
const opts = buildDeployOpts(deck, model);
const oppOpts = { weights: resolvePhi(oppDeck), phi: resolvePhi(oppDeck) };
const te = makeTeLeaf(opts.valueFn, TE_OVER);
const a7Opts = makeTeOpts(te.valueFn, { nodeCap: NODE_CAP, drawCap: 2, oppBoardAtkPenalty: 0 });

// `pickDeployAction` 已经返回 `{action, ...}`（deploy.js:129），别再包一层。
const pickA4 = (st) => pickDeployAction(st, ruleset, opts);
const PROBE_EV = arg('--probe-ev', '') === '1';
let probed = false;
const pickA7 = (st) => {
  te.refresh(st);
  if (PROBE_EV && !probed) {
    const am = Array.isArray(st?.me?.amulets) ? st.me.amulets : [];
    const usable = am.filter((u) => cid(u) === EVIDENCE && u?.hasActivatedThisTurn !== true && (Number(st?.me?.resource) || 0) >= 1);
    // 只探「手牌已经打空/见底」的局面：这时启动摸 1 张是纯赚，如果 A7 仍选收手就是硬错。
    if (usable.length > 0 && (st?.me?.hand ?? []).length <= Number(process.env.PROBE_MAXHAND ?? 1)) {
      probed = true;
      const all = enumerateActions(st, ruleset);
      const actives = all.filter((x) => x?.type === 'ACTIVATE');
      const endIdx = all.findIndex((x) => x?.type === 'END_TURN');
      console.log(`\n[probe] T${st.turn} PP=${st.me.resource} 手牌=${(st.me.hand ?? []).length} 护符=${am.map((u) => nm(cid(u))).join('/')}`);
      console.log(`[probe] 枚举总动作 ${all.length}，其中 ACTIVATE ${actives.length}：${JSON.stringify(actives)}`);
      console.log(`[probe] leaf cfg：${JSON.stringify({ drawW: te.cfg?.drawW, drawLowW: te.cfg?.drawLowW, lowHand: te.cfg?.lowHand, comboW: te.cfg?.comboW, rushKeepW: te.cfg?.rushKeepW, bigLeftW: te.cfg?.bigLeftW })}`);
      // 这里必须先按**当前决策点**重填 root：主管线的 refresh 还没跑到，沿用上一回合的基线
      // 会让本条探针的所有 v 值（含「te 选中」）全部失真。
      te.refresh?.(st);
      const r = enumerateTurnEnds(st, ruleset, a7Opts);
      const first = r.index != null ? all[r.index] : null;
      console.log(`[probe] te 选中 = ${JSON.stringify(first)}  exact=${r.exact} val=${r.value} depth=${r.depth}`);
      // 每个首步各自的最优叶值（perFirst 诊断口径）
      const r2 = enumerateTurnEnds(st, ruleset, { ...a7Opts, perFirst: 1 });
      const key = (x) => JSON.stringify(x);
      const rows = [];
      for (const a of all) {
        if (a?.type === 'END_TURN') continue;
        const i = r2 ? all.findIndex((x) => key(x) === key(a)) : -1;
        const e = r2.perFirst?.get(i);
        if (e) rows.push({ idx: i, type: a.type, card: nm(cid(a)), v: e.v, depth: e.depth, st: e.st });
      }
      rows.sort((x, y) => y.v - x.v);
      const brief = (s) => {
        const b = (arr) => (Array.isArray(arr) ? arr : []).filter((u) => u && u.alive !== false);
        const ate = b(s?.me?.board).reduce((t, u) => t + (Number(u.atk) || 0), 0);
        const ote = b(s?.opponent?.board).reduce((t, u) => t + (Number(u.atk) || 0), 0);
        return `我场${b(s?.me?.board).length}(${ate}) 敌场${b(s?.opponent?.board).length}(${ote}) 我血${s?.me?.health} 敌血${s?.opponent?.health} 手${(s?.me?.hand ?? []).length} PP${s?.me?.resource} 牌库${s?.me?.deckCount} 计数${JSON.stringify(s?.me?.counters ?? null)}`;
      };
      for (const x of rows.slice(0, 5)) {
        console.log(`[probe]   首步#${x.idx} ${x.type} ${x.card} ⇒ v=${x.v} depth=${x.depth} | ${brief(x.st)} | 复算=${te.valueFn(x.st)}`);
      }
      const evRow = rows.find((x) => x.type === 'ACTIVATE');
      if (evRow && rows.indexOf(evRow) >= 5) {
        console.log(`[probe]   首步#${evRow.idx} ${evRow.type} ${evRow.card} ⇒ v=${evRow.v} depth=${evRow.depth} | ${brief(evRow.st)} | 复算=${te.valueFn(evRow.st)}`);
      }
      if (evRow) console.log(`[probe]   ⇒ ACTIVATE 最好只排第 ${rows.indexOf(evRow) + 1}/${rows.length}，差首位 ${(rows[0].v - evRow.v).toFixed(3)}`);
      const endRow = r2.perFirst?.get(endIdx) ?? r2.perFirst?.get(-1);
      if (endRow) console.log(`[probe]   收手(endIdx ${endIdx}) v=${endRow.v} | ${brief(endRow.st)}`);
      if (process.env.EV_TRACE) {
        console.log(`[probe] perFirst keys=${[...(r2.perFirst?.keys?.() ?? [])].join(',')} endIdx=${endIdx}`);
      }
      // 探针里调用 `te.valueFn(叶子)` 会把 `te` 的 root 闭包改写成叶子局面；
      // 后面主管线还要再跑一次 `enumerateTurnEnds`，不还原就会用错基线（实测会把最优选
      // 成 END_TURN）。所以探针结束必须按决策点重填一次。
      te.refresh?.(st);
    }
  }
  const r = enumerateTurnEnds(st, ruleset, a7Opts);
  if (r.exact && r.index != null) {
    const all = enumerateActions(st, ruleset);
    if (all[r.index]) return { action: all[r.index] };
  }
  return { action: pickDeployAction(st, ruleset, opts) };
};
const oppDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', oppOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const cid = (x) => String(x?.cardId ?? x?.id ?? '');
const alive = (b) => (Array.isArray(b) ? b : []).filter((u) => (Number(u?.health) || 0) > 0);
const isRush = (u) => {
  const kws = Array.isArray(u?.keywords) ? u.keywords : [];
  return (Number(u?.attack) || 0) <= 1 && kws.some((k) => RUSH.includes(k));
};

function newAgg() {
  return {
    turns: 0,          // 我方回合数
    plays: 0,          // 出牌张数
    activates: 0,
    ev: 0,             // 进化/超进化次数
    comboSum: 0,       // 每回合末连击数之和
    comboMax: 0,
    handEndSum: 0,     // 每回合末手牌数之和
    ppLeftSum: 0,      // 每回合末剩余 PP 之和
    draws: 0,          // 「净摸牌」估计：回合末手牌 − 起点手牌 + 出牌数
    fairySeen: 0,      // 场上出现过的妖精数（每回合末在场 + 已消费）
    fairyFace: 0,      // 妖精打脸
    fairyTrade: 0,     // 妖精换随从
    fairyKept: 0,      // 回合末仍活在场
    evidencePlayed: 0,
    evAvail: 0,        // 物证「本回合还能启动」的决策点数（PP 够且未启动过）
    evSkipped: 0,      // 其中没有选择启动的次数
  };
}

async function runArm(SEED, pickFn) {
  const env = new VectorEnv({
    ruleset,
    cards,
    deckPool: [deck, oppDeck],
    cardIdx,
    numEnvs: 1,
    seed: SEED,
    maxTurns: MAXT,
    deckMode: 'vsPool',
    seatMode: 'alternate',
    opponentDecider: oppDecide,
  });
  await env.observe();
  const agg = newAgg();
  const evByCard = new Map();
  let out = 0;
  let curTurn = null;
  let turnStartHand = 0;
  let turnPlays = 0;
  for (let step = 0; out < GAMES; step += 1) {
    if (step > 400000) break;
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) {
      await env.observe();
      continue;
    }
    // 新的我方回合：记录起点手牌
    if (curTurn !== st.turn) {
      curTurn = st.turn;
      turnStartHand = Array.isArray(st.me?.hand) ? st.me.hand.length : 0;
      turnPlays = 0;
    }
    const pick = pickFn(st);
    const picked = pick?.action ?? pick ?? { type: 'END_TURN' };
    let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (a < 0) {
      const e = acts.findIndex((x) => x?.type === 'END_TURN');
      a = e >= 0 ? e : acts.length - 1;
    }
    const act = acts[a];

    // ---- 物证「可选但跳过」探针：先于动作分支，读的是决策前局面 ----
    {
      const am = Array.isArray(st?.me?.amulets) ? st.me.amulets : [];
      const usable = am.filter(
        (u) => cid(u) === EVIDENCE && u?.hasActivatedThisTurn !== true
          && (Number(st?.me?.resource) || 0) >= 1,
      ).length;
      if (usable > 0) {
        agg.evAvail += 1;
        if (act?.type !== 'ACTIVATE') agg.evSkipped += 1;
        if (process.env.EV_TRACE) {
          console.log(
            `[ev] T${st?.turn} PP=${st?.me?.resource} 手=${(st?.me?.hand ?? []).length} `
            + `牌库=${st?.me?.deckCount} 选择=${act?.type} `
            + `可打=${enumerateActions(st, ruleset).filter((a) => a.type === 'PLAY_CARD').length}`,
          );
        }
      }
    }

    // ---- 动作级统计 ----
    if (act?.type === 'PLAY_CARD') {
      agg.plays += 1;
      turnPlays += 1;
      const c = st?.me?.hand?.[act.handIndex];
      if (cid(c) === EVIDENCE) agg.evidencePlayed += 1;
    } else if (act?.type === 'ACTIVATE') {
      agg.activates += 1;
      const k = cid(act);
      evByCard.set(k, (evByCard.get(k) ?? 0) + 1);
    } else if (act?.type === 'EVOLVE') {
      agg.ev += 1;
    } else if (act?.type === 'ATTACK') {
      const who = st?.me?.board?.[act.attackerIndex];
      const leader = String(act.targetKind ?? '').toUpperCase().includes('LEADER');
      if (isRush(who)) {
        if (leader) agg.fairyFace += 1;
        else agg.fairyTrade += 1;
      }
    } else if (act?.type === 'END_TURN') {
      // 回合末口径：连击、手牌、剩余 PP、留场妖精
      agg.turns += 1;
      const combo = Number(st?.me?.counters?.combo) || 0;
      agg.comboSum += combo;
      if (combo > agg.comboMax) agg.comboMax = combo;
      const handEnd = Array.isArray(st.me?.hand) ? st.me.hand.length : 0;
      agg.handEndSum += handEnd;
      agg.ppLeftSum += Number(st?.me?.resource) || 0;
      // 摸牌数 = 回合末手牌 − 起点手牌 + 本回合出牌数（同 te-leaf ③ 口径）
      const drawn = handEnd - turnStartHand + turnPlays;
      if (drawn > 0) agg.draws += drawn;
      agg.fairyKept += alive(st?.me?.board).filter((u) => isRush(u)).length;
      agg.fairySeen += alive(st?.me?.board).filter((u) => isRush(u)).length;
    }

    const res = await env.step([a]);
    if (res.termReason[0] !== null) out += 1;
    await env.observe();
  }
  return { agg, evByCard };
}

const pickOf = (name) => (name === 'a4' ? pickA4 : pickA7);

console.log(`A7 行为验收｜deck ${MAIN} vs ${OPP}（heur）｜${SEEDS.length} seed × ${GAMES} 局｜nodeCap ${NODE_CAP}`);
if (Object.keys(TE_OVER).length) console.log(`te-leaf 覆盖：${JSON.stringify(TE_OVER)}`);

const rows = [];
for (const armName of ARMS) {
  const tot = newAgg();
  const evTotal = new Map();
  for (const SEED of SEEDS) {
    const { agg, evByCard } = await runArm(SEED, pickOf(armName));
    for (const k of Object.keys(tot)) tot[k] += agg[k];
    for (const [k, v] of evByCard) evTotal.set(k, (evTotal.get(k) ?? 0) + v);
  }
  const per = (x) => (tot.turns ? x / tot.turns : 0);
  rows.push({
    arm: armName,
    turns: tot.turns,
    连击: per(tot.comboSum),
    连击峰: tot.comboMax,
    出牌: per(tot.plays),
    摸牌: per(tot.draws),
    手牌: per(tot.handEndSum),
    空PP: per(tot.ppLeftSum),
    启动: tot.activates,
    进化: tot.ev,
    妖精卖脸: tot.fairyFace,
    妖精换怪: tot.fairyTrade,
    妖精留场: per(tot.fairyKept),
    物证打出: tot.evidencePlayed,
    物证启动: evTotal.get(EVIDENCE) ?? 0,
    物证可选: tot.evAvail,
    物证跳过: tot.evSkipped,
  });
}

const COLS = ['arm', 'turns', '连击', '连击峰', '出牌', '摸牌', '手牌', '空PP', '启动', '进化', '妖精卖脸', '妖精换怪', '妖精留场', '物证打出', '物证启动', '物证可选', '物证跳过'];
const fmt = (v) => (typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toFixed(2)) : String(v));
const w = COLS.map((c) => Math.max(c.length, ...rows.map((r) => fmt(r[c]).length)));
console.log(`\n=== 行为指标（连击/出牌/摸牌/手牌/空PP/妖精留场 为「每回合」均值）===`);
console.log(COLS.map((c, i) => c.padEnd(w[i])).join('  '));
for (const r of rows) console.log(COLS.map((c, i) => fmt(r[c]).padEnd(w[i])).join('  '));
console.log('\n注：① 连击 = 回合末 counters.combo（本回合打出张数）；② 摸牌 = 手牌差 + 出牌数；');
console.log('    ④ 妖精卖脸/换怪 = 1 攻突进单位 ATTACK 的落点，留场 = 回合末仍在场的 1 攻突进数。');
