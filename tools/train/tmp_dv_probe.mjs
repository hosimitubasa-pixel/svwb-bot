// ΔV 探针：只改「敌方随从血量」，看学出来的 V 怎么定价。
// 回答用户的问题：敌方随从血量是否纳入评分？
// 目的：把「打死 / 打残 / 不管」三种局面的 V 差量化成数字，
// 而不是靠系数符号猜。
import { readFileSync } from 'node:fs';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { phiVector, PHI_VECTOR_NAMES } from '../../src/decide/phi-vector.js';
import { learnedPhiValue, loadPhiModel } from '../../src/decide/phi-learned.js';

const ruleset = await loadRuleset('svwb');
const PHI = loadPhiModel('data/phi-learned-d130-pw.json');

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
const foe = (atk, hp) => unit('test-foe', `测试${atk}/${hp}`, atk, hp);

function state({ myBoard = [], oppBoard = [], hand = [], pp = 2 }) {
  const mk = (board, hp) => ({
    leader: { health: hp, maxHealth: 20, defense: hp },
    health: hp,
    maxHealth: 20,
    board,
    hand,
    deck: [],
    amulets: [],
    resource: pp,
    maxResource: pp,
    ep: 0,
    sep: 0,
  });
  return {
    me: mk(myBoard, 20),
    opponent: mk(oppBoard, 20),
    turn: 5,
    active: 'me',
    phase: 'main',
    log: [],
  };
}

function score(st) {
  const vec = phiVector(st, { ruleset });
  // learnedPhiValue(state, opts, model) —— 传 state 让它自己算 vec，model 显式给。
  const v = learnedPhiValue(st, { ruleset }, PHI);
  return { vec, v };
}

function show(label, st) {
  const { vec, v } = score(st);
  const pick = (...names) =>
    names.map((n) => `${n}=${vec[PHI_VECTOR_NAMES.indexOf(n)]}`).join(' ');
  console.log(
    `  ${label.padEnd(30)} V=${String(v.toFixed(3)).padStart(9)}   ${pick(
      'w.oppBoard',
      'x.oppBoardAtk',
      'x.oppBoardHp',
      'x.oppBoardCount',
    )}`,
  );
  return v;
}

function delta(title, a, b, note = '') {
  console.log(`\n=== ${title} ===`);
  const va = show('A: ' + a.label, a.st);
  const vb = show('B: ' + b.label, b.st);
  const d = vb - va;
  console.log(`  ΔV(B−A) = ${d.toFixed(3)}   ${note}`);
  return d;
}

// 场景 1：敌方 3/3 —— 打死 / 打残 / 不管
delta(
  '敌方 3/3：打死 vs 不管',
  { label: '有 3/3', st: state({ oppBoard: [foe(3, 3)] }) },
  { label: '无（已打死）', st: state({ oppBoard: [] }) },
  '打死应该 ΔV>0（好事）',
);
delta(
  '敌方 3/3：打残成 3/1 vs 不管',
  { label: '有 3/3', st: state({ oppBoard: [foe(3, 3)] }) },
  { label: '残血 3/1', st: state({ oppBoard: [foe(3, 1)] }) },
  '打伤应该 ΔV>0（好事）',
);
delta(
  '敌方 2/2：打死 vs 不管',
  { label: '有 2/2', st: state({ oppBoard: [foe(2, 2)] }) },
  { label: '无（已打死）', st: state({ oppBoard: [] }) },
  '打死应该 ΔV>0',
);

// 场景 2：我方场面（对照组，看两边是否有系统性偏差）
delta(
  '我方 1/1 妖精：有 vs 无',
  { label: '无', st: state({}) },
  { label: '有 1 只妖精', st: state({ myBoard: [fairy()] }) },
  '有随从应该 ΔV>0',
);

// 场景 3：真实交换 —— 2 妖精换掉 3/3（我方两妖全灭 + 敌方归零）
delta(
  '真实交换：2 妖精换 3/3',
  { label: '交换前（2妖 vs 3/3）', st: state({ myBoard: [fairy(), fairy()], oppBoard: [foe(3, 3)] }) },
  { label: '交换后（空场）', st: state({}) },
  '若 ΔV<0 ⇒ V 认为这场交换是亏的',
);

// 场景 4：故意把敌方随从血量从 1 加到 3，看 V 方向
delta(
  '敌方 3/1 → 3/3（敌方变强）',
  { label: '3/1', st: state({ oppBoard: [foe(3, 1)] }) },
  { label: '3/3', st: state({ oppBoard: [foe(3, 3)] }) },
  '敌方变强应该 ΔV<0',
);

// 场景 5：安娜提玛 10714110 的入场曲 —— 敌方 1 个随从 -0/-X（攻击力归零）。
// 这是「解场」的另一种形态：不消灭，但废掉攻击力。V 若给 oppBoardAtk 正系数，
// 就会把这张关键解牌的效果判成负收益 —— 这正是 anathema* 系列调参全是死路的机制解释。
delta(
  '安娜提玛效果：敌方 3/3 → 0/3（攻击力归零）',
  { label: '敌方 3/3', st: state({ oppBoard: [foe(3, 3)] }) },
  { label: '敌方 0/3（被减攻）', st: state({ oppBoard: [foe(0, 3)] }) },
  '废掉攻击力应该 ΔV>0（好事）',
);
delta(
  '安娜提玛效果：敌方 4/4 → 0/4',
  { label: '敌方 4/4', st: state({ oppBoard: [foe(4, 4)] }) },
  { label: '敌方 0/4（被减攻）', st: state({ oppBoard: [foe(0, 4)] }) },
  '废掉攻击力应该 ΔV>0（好事）',
);

// 场景 6：保留手牌 vs 打出去（资源交换）。V 是否把手牌当负担？
// 「进化回合前不轻易卖资源」要成立，多留 1 张牌就必须 ΔV>0。
delta(
  '多留 1 张手牌（1→2）',
  { label: '手牌 1 张', st: state({ hand: [{ cardId: 'x1', name: '牌1', cost: 2 }] }) },
  {
    label: '手牌 2 张',
    st: state({
      hand: [
        { cardId: 'x1', name: '牌1', cost: 2 },
        { cardId: 'x2', name: '牌2', cost: 2 },
      ],
    }),
  },
  '留资源应该 ΔV>0',
);
delta(
  '多留 1 张手牌（3→4）',
  {
    label: '手牌 3 张',
    st: state({
      hand: [
        { cardId: 'x1', name: '牌1', cost: 2 },
        { cardId: 'x2', name: '牌2', cost: 2 },
        { cardId: 'x3', name: '牌3', cost: 2 },
      ],
    }),
  },
  {
    label: '手牌 4 张',
    st: state({
      hand: [
        { cardId: 'x1', name: '牌1', cost: 2 },
        { cardId: 'x2', name: '牌2', cost: 2 },
        { cardId: 'x3', name: '牌3', cost: 2 },
        { cardId: 'x4', name: '牌4', cost: 2 },
      ],
    }),
  },
  '留资源应该 ΔV>0',
);

// 场景 7：卖资源换场面 —— 丢 1 张牌换 1 只 1/1 妖精，净 ΔV 是否为正？
// 若为正 ⇒ V 主动鼓励「把手牌换成随从」，即系统性地卖资源。
delta(
  '卖资源：手牌 2 张换 1 只妖精',
  {
    label: '手牌 2、无场面',
    st: state({
      hand: [
        { cardId: 'x1', name: '牌1', cost: 2 },
        { cardId: 'x2', name: '牌2', cost: 2 },
      ],
    }),
  },
  {
    label: '手牌 1、1 只妖精',
    st: state({
      myBoard: [fairy()],
      hand: [{ cardId: 'x1', name: '牌1', cost: 2 }],
    }),
  },
  '真正的资源换场面应看牌质量，若 ΔV>0 说明 V 无条件鼓励打空手牌',
);

console.log('\n--- 系数参考 ---');
for (const n of ['w.oppBoard', 'x.oppBoardAtk', 'x.oppBoardHp', 'x.oppBoardCount', 'w.myBoard', 'x.myBoardAtk', 'x.myHandCount']) {
  const i = PHI_VECTOR_NAMES.indexOf(n);
  console.log(`  ${n.padEnd(18)} a=${String(PHI.a[i].toFixed(4)).padStart(10)}`);
}
