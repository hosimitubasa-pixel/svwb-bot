// 探针：构造固定局面，枚举全部动作并打印 scoreAction 分数。
// 目的：验证「2 妖精 vs 3/3」「2 妖精 vs 2/2+3/3」在有无连击 3 手牌时的实际决策。
import { readFileSync } from 'node:fs';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { scoreAction, VALUE, KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { solveTurn } from '../../src/decide/deepsearch.js';
import { bestAttackPlan, ALLOC } from '../../src/decide/allocator.js';
import { learnedPhiValue, loadPhiModel, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';
import { PHI_VECTOR_NAMES } from '../../src/decide/phi-vector.js';
import { rememberEffects } from '../../src/core/effects.js';

const ruleset = await loadRuleset('svwb');

const readJson = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const cardsRaw = readJson('../../data/cards/sv-cards.json');
const cardList = Array.isArray(cardsRaw)
  ? cardsRaw
  : (cardsRaw.cards ?? cardsRaw.list ?? Object.values(cardsRaw));
rememberEffects(cardList);

const deck130 = readJson('../../data/decks/svwb-龟-连击妖-01.json');
const tuning = deck130.actionTuning ?? deck130.phi?.actionTuning ?? {};
// weightsOf = opts?.weights ?? VALUE 是整表替换，不是浅合并 —— 必须带上完整 VALUE。
const weights = { ...VALUE, ...tuning };
const probeOpts = { keywords: KEYWORD_VALUE, weights };
console.log('tuning =', JSON.stringify(tuning));
console.log('earlyAtkTradeWeight =', weights.earlyAtkTradeWeight, ' atkWeight =', weights.atkWeight, ' hpWeight =', weights.hpWeight);

// ---- 复刻 bench 的 r12mix 决策链路（rollout 12 步 + Φ + 3·V）----
const PHI = loadPhiModel('data/phi-learned-d130-pw.json');
// V 表系数覆盖实验：node tmp_trade_probe.mjs x.oppBoardHp=-2 x.oppBoardAtk=-3.1
// 背景：w.oppBoard(-2.339) + x.oppBoardAtk(+3.102) + x.oppBoardHp(+1.961) + x.oppBoardCount(-2.497)
// 使「敌一只 3/3」对 V 的净贡献只有 +0.06 ⇒ V 看不见敌方场面。
// 尤其 x.oppBoardHp 是**正**系数：把敌人打伤反而让 V 下降，这是符号错误。
const overrides = process.argv.slice(2).filter((s) => s.includes('='));
if (overrides.length && Array.isArray(PHI.a)) {
  for (const o of overrides) {
    const eq = o.indexOf('=');
    const name = o.slice(0, eq);
    const val = Number(o.slice(eq + 1));
    const i = PHI_VECTOR_NAMES.indexOf(name);
    if (i < 0) { console.log('  !! 未知维度:', name); continue; }
    if (!Number.isFinite(val)) { console.log('  !! 非法值:', o); continue; }
    console.log(`  覆盖 ${name}: ${PHI.a[i].toFixed(6)} → ${val}`);
    PHI.a[i] = val;
  }
}
if (!overrides.length) console.log('  （V 表未改动，α=1 基线）');

// 叶面「残留敌方场攻」罚项（rollout.js L1154-1162，默认 0）。
// 猜想：击杀让敌场攻归零 ⇒ 这笔罚项减少 = 换场奖励，
// 且只有**真的打死**才吃得到 ⇒ 天然区分「3妖能杀3/3」与「2妖杀不死」。
const penArg = process.argv.slice(2).find((s) => s.startsWith('pen='));
const PEN = penArg ? Number(penArg.slice(4)) : 0;
console.log('oppBoardAtkPenalty =', PEN);

// END_TURN 按「当前敌方场面攻击力」扣分（rollout.js L417-425）。
// 猜想：这才是「留场面」的正确定价——12 步续线里对手回合变成我方白拿的出牌，
// 于是 END_TURN 系统性虚高、敌人的反击在模拟中不存在；本项直接把收手按敌场攻折价。
const etpaArg = process.argv.slice(2).find((s) => s.startsWith('etpa='));
const ETPA = etpaArg ? Number(etpaArg.slice(5)) : 0;
console.log('endTurnBiasPerAtk =', ETPA);
// 「有资源却收手」税（rollout.js L386）：辅助验证空过是否只是虚高。
const idleArg = process.argv.slice(2).find((s) => s.startsWith('idle='));
const IDLE = idleArg ? Number(idleArg.slice(5)) : 0;
console.log('idlePenalty =', IDLE);
// 击杀奖励（rollout.js 新增，非线性指示项）：killBonus × 敌攻 × [本步打死]。
const killArg = process.argv.slice(2).find((s) => s.startsWith('kill='));
const KILL = killArg ? Number(killArg.slice(5)) : 0;
console.log('killBonus =', KILL);
// 解场分配首步（allocator.js，仅当枚举序列真打死随从时生效）。
const pabArg = process.argv.slice(2).find((s) => s.startsWith('pab='));
const PAB = pabArg ? Number(pabArg.slice(4)) : 0;
console.log('attackPlanBias =', PAB);
// 接管门：被击杀随从的开局攻击力之和至少要有这么多（分「换 2/2」与「换 3/3」）。
const mkaArg = process.argv.slice(2).find((s) => s.startsWith('mka='));
const MKA = mkaArg ? Number(mkaArg.slice(4)) : 0;
console.log('allocMinKillAtk =', MKA);
// 攻击分配器的两个语义参数：我方损失折扣 d、打脸权重 w。
const dArg = process.argv.slice(2).find((s) => s.startsWith('d='));
const ALLOC_D = dArg ? Number(dArg.slice(2)) : ALLOC.myLossWeight;
const wArg = process.argv.slice(2).find((s) => s.startsWith('w='));
const ALLOC_W = wArg ? Number(wArg.slice(2)) : ALLOC.faceWeight;
console.log('allocator d =', ALLOC_D, ' w =', ALLOC_W);
const keyCards = deck130.phiKeyCards ?? [];
const MIX_LAMBDA = Number(deck130.phiMixLambda ?? 3);
const leafOpts = { weights, keywords: KEYWORD_VALUE };
const valueFn = (st) => {
  const v = learnedPhiValue(st, { weights, keyCards }, PHI);
  if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
  return positionValue(st, leafOpts) + MIX_LAMBDA * v;
};
const rolloutOpts = {
  ...tuning,
  weights,
  keywords: KEYWORD_VALUE,
  valueFn,
  oppBoardAtkPenalty: PEN,
  endTurnBiasPerAtk: ETPA,
  idlePenalty: IDLE,
  killBonus: KILL,
  attackPlanBias: PAB,
  allocMinKillAtk: MKA,
  steps: 12,
  table: 'phi',
  mix: true,
  mixLambda: MIX_LAMBDA,
  keyCards,
};
console.log('V 表 = data/phi-learned-d130-pw.json  λ =', MIX_LAMBDA, ' keyCards =', JSON.stringify(keyCards));

const mei = cardList.find((c) => String(c.id) === '10012110');
console.log('手牌卡:', mei?.id, mei?.name, 'cost=', mei?.cost, 'kw=', JSON.stringify(mei?.keywords), JSON.stringify(mei?.keywordValues));
const meiHand = mei
  ? {
      cardId: String(mei.id),
      name: mei.name,
      cost: mei.cost,
      type: mei.type,
      attack: mei.atk,
      health: mei.life,
      keywords: mei.keywords ?? [],
      keywordValues: mei.keywordValues ?? [],
      text: mei.text,
    }
  : null;

let uidSeq = 0;
function unit(cardId, name, atk, hp, grants = [], keywords = []) {
  return {
    uid: `u${++uidSeq}`,
    cardId,
    name,
    attack: atk,
    health: hp,
    maxHealth: hp,
    canAttack: true,
    hasAttackedThisTurn: false,
    grants,
    keywords,
  };
}
const fairy = () => unit('90011110', '妖精', 1, 1, ['rush'], ['突进']);
const big33 = () => unit('test-33', '测试3/3', 3, 3);
const mid22 = () => unit('test-22', '测试2/2', 2, 2);

function baseState({ myBoard, oppBoard, hand = [], pp = 2 }) {
  return {
    gameId: 'probe',
    turn: 3,
    activePlayer: 'me',
    mySeat: 'first',
    events: [],
    playedByOpponent: [],
    me: {
      name: 'me', heroClass: '精灵', health: 20,
      resource: pp, maxResource: 2, deckCount: 30,
      handCount: hand.length, hand, board: myBoard,
    },
    opponent: {
      name: 'opp', heroClass: '精灵', health: 20,
      resource: 2, maxResource: 2, deckCount: 30,
      handCount: 0, hand: null, board: oppBoard,
    },
  };
}

function describe(a) {
  let s = a.type;
  if (a.type === 'ATTACK') {
    s += ` ${a.attackerIndex}->${a.targetKind === 'LEADER' ? 'LEADER' : `U${a.targetIndex}`}`;
  }
  if (a.type === 'PLAY_CARD') s += ` hand#${a.handIndex}`;
  if (a.targetKind && a.type !== 'ATTACK') s += ` ->${a.targetKind}${a.targetIndex ?? ''}`;
  return s;
}

function run(label, st) {
  console.log(`\n=== ${label} ===`);
  let acts = [];
  try {
    acts = enumerateActions(st, ruleset);
  } catch (e) {
    console.log('  枚举失败:', e.message);
    return;
  }
  const rows = [];
  for (const a of acts) {
    let sc = null;
    let err = null;
    let detail = '';
    try {
      const next = applyActionLocally(st, a, ruleset);
      sc = scoreAction(st, a, next, probeOpts);
      detail =
        `[board ${st.me.board.length}->${next.me.board.length}` +
        ` res ${st.me.resource}->${next.me.resource}` +
        ` hand ${st.me.hand.length}->${next.me.hand.length}` +
        ` oppHp ${st.opponent.health}->${next.opponent.health}` +
        ` oppBoard ${st.opponent.board.map((u) => u.health).join('/')}->${next.opponent.board.map((u) => u.health).join('/')}]`;
    } catch (e) {
      err = e.message;
    }
    rows.push({ label: describe(a), sc, err, detail });
  }
  rows.sort((x, y) => {
    const a = typeof x.sc === 'number' ? x.sc : -Infinity;
    const b = typeof y.sc === 'number' ? y.sc : -Infinity;
    return b - a;
  });
  for (const r of rows) {
    const s = typeof r.sc === 'number' ? r.sc.toFixed(2) : 'ERR';
    console.log(`  ${String(s).padStart(9)}  ${r.label}${r.detail ? '   ' + r.detail : ''}${r.err ? '   // ' + r.err : ''}`);
  }
  const best = rows[0];
  console.log(`  => 单步 argmax: ${best?.label} (${typeof best?.sc === 'number' ? best.sc.toFixed(2) : 'ERR'})`);

  // rollout 决策层（= bench 的 r12mix 实际链路）
  try {
    const out = scoreCandidatesRollout(st, ruleset, rolloutOpts) ?? {};
    const rActions = out.actions ?? [];
    const rScores = out.scores ?? [];
    const norm = rActions
      .map((a, i) => ({ label: describe(a), sc: Number(rScores[i] ?? NaN) }))
      .sort((x, y) => y.sc - x.sc);
    console.log(`  --- rollout(${rolloutOpts.steps}步 + Φ + ${MIX_LAMBDA}·V) 决策 ---`);
    for (const r of norm) console.log(`  ${String(r.sc.toFixed(2)).padStart(9)}  ${r.label}`);
    console.log(`  => 实际决策: ${norm[0]?.label} (${norm[0]?.sc?.toFixed?.(2)})`);
  } catch (e) {
    console.log('  rollout 失败:', e.message);
  }

  // 本回合穷举（deepsearch.solveTurn）：用户提的「枚举再剪枝」的现状基线。
  // 目的：验证「枚举」本身能否把 A(2妖杀不死) 与 E(3妖能杀) 分开 —— 这正是
  // 所有叶值/系数调整都做不到的事（两者单步收益完全相同）。
  try {
    const t0 = Date.now();
    const r = solveTurn(st, ruleset, {
      nodeCap: 400000,
      maxDepth: 12,
      valueFn,
      ...tuning,
      weights,
      keywords: KEYWORD_VALUE,
      lethalPlan: true,
    });
    const ms = Date.now() - t0;
    const acts = enumerateActions(st, ruleset);
    const pick = r.aborted ? null : acts[r.index];
    console.log(`  --- 本回合穷举（nodeCap 400000, 无剪枝） ---`);
    console.log(`    nodes=${r.nodes} depth=${r.depth} ${r.aborted ? 'ABORTED（预算爆掉，结果不可用）' : ''} ${ms}ms`);
    console.log(`  => 穷举决策: ${pick ? describe(pick) : '(无)'}  value=${r.value}`);
  } catch (e) {
    console.log('  穷举失败:', e.message);
  }

  // 攻击分配枚举（allocator.js）：显式战术公式，不依赖 Φ/V。
  try {
    const t0 = Date.now();
    const al = bestAttackPlan(st, ruleset, { myLossWeight: ALLOC_D, faceWeight: ALLOC_W });
    const ms0 = Date.now() - t0;
    const planTxt = al.plan.length ? al.plan.map(describe).join(' , ') : '（不攻击）';
    console.log(`  --- 攻击分配枚举（d=${ALLOC_D} w=${ALLOC_W}） nodes=${al.nodes} ${ms0}ms ---`);
    console.log(`  => 分配决策: ${al.firstAction ? describe(al.firstAction) : '空过'}  score=${al.score.toFixed(3)}`);
    console.log(`     完整计划: ${planTxt}`);
  } catch (e) {
    console.log('  分配枚举失败:', e.message);
  }
}

run('A  2 妖精 vs 3/3，无手牌，2pp', baseState({
  myBoard: [fairy(), fairy()],
  oppBoard: [big33()],
}));

run('B  2 妖精 vs 3/3，手牌=小梅(1费连击3打3)，2pp', baseState({
  myBoard: [fairy(), fairy()],
  oppBoard: [big33()],
  hand: meiHand ? [meiHand] : [],
}));

run('C  2 妖精 vs 2/2 + 3/3，无手牌，2pp', baseState({
  myBoard: [fairy(), fairy()],
  oppBoard: [mid22(), big33()],
}));

run('D  2 妖精 vs 2/2 + 3/3，手牌=小梅，2pp', baseState({
  myBoard: [fairy(), fairy()],
  oppBoard: [mid22(), big33()],
  hand: meiHand ? [meiHand] : [],
}));

run('E  3 妖精 vs 3/3，无手牌，2pp', baseState({
  myBoard: [fairy(), fairy(), fairy()],
  oppBoard: [big33()],
}));

run('F  3 妖精 vs 2/2 + 3/3，无手牌，2pp', baseState({
  myBoard: [fairy(), fairy(), fairy()],
  oppBoard: [mid22(), big33()],
}));

run('G  3 妖精 vs 2/2，无手牌，2pp', baseState({
  myBoard: [fairy(), fairy(), fairy()],
  oppBoard: [mid22()],
}));

// ============================================================
// 叶值盲检测：12 步 rollout 的"叶"到底认不认「把伤害打进怪身上」
//
// rollout 深度是 12 步，问题不在深度。这里直接把「连打 N 击后」的终局
// 逐一喂给同一个 valueFn（= r12mix 的叶估值 positionValue + λ·V），
// 看分数是不是随伤害推进单调上升。若 S3 < S0，说明搜索走不到的根因是
// 叶值函数本身不奖励「伤害已入账但未击杀」，光加深/加宽搜索没用。
// ============================================================
function evalLeaf(label, st) {
  const pure = positionValue(st, leafOpts);
  const v = learnedPhiValue(st, { weights, keyCards }, PHI);
  const fn = valueFn(st);
  console.log(
    `  ${label.padEnd(34)} positionValue=${pure.toFixed(2).padStart(9)}`
    + `  V=${v.toFixed(4).padStart(10)}  λV=${(MIX_LAMBDA * v).toFixed(2).padStart(9)}`
    + `  valueFn=${fn.toFixed(2).padStart(9)}`
  );
}

console.log('\n=== 叶值检测 1：3 妖精 vs 3/3，逐步把三只妖精撞上去 ===');
evalLeaf('S0 不打      3妖 / 敌3/3', baseState({ myBoard: [fairy(), fairy(), fairy()], oppBoard: [big33()] }));
evalLeaf('S1 撞1下     2妖 / 敌3/2', baseState({ myBoard: [fairy(), fairy()], oppBoard: [unit('test-33', '测试3/3', 3, 2)] }));
evalLeaf('S2 撞2下     1妖 / 敌3/1', baseState({ myBoard: [fairy()], oppBoard: [unit('test-33', '测试3/3', 3, 1)] }));
evalLeaf('S3 撞3下(杀) 0妖 / 敌空', baseState({ myBoard: [], oppBoard: [] }));
evalLeaf('Sf 全打脸    3妖 / 敌3/3 脸17', (() => {
  const st = baseState({ myBoard: [fairy(), fairy(), fairy()], oppBoard: [big33()] });
  st.opponent.health = 17;
  return st;
})());

console.log('\n=== 叶值检测 2：2 妖精 vs 2/2，逐步撞两下 ===');
evalLeaf('T0 不打      2妖 / 敌2/2', baseState({ myBoard: [fairy(), fairy()], oppBoard: [mid22()] }));
evalLeaf('T1 撞1下     1妖 / 敌2/1', baseState({ myBoard: [fairy()], oppBoard: [unit('test-22', '测试2/2', 2, 1)] }));
evalLeaf('T2 撞2下(杀) 0妖 / 敌空', baseState({ myBoard: [], oppBoard: [] }));
