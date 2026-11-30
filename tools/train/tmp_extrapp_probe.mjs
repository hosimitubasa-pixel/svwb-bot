// 透支 PP（ruleset.extraPp）打分探针。
//
// 问的问题只有一个：后手 t4、资源 4/4、手上「安娜提玛(4 费) + 任意 1 费牌」时，
// `scoreAction(USE_EXTRA_PP)` 到底给多少分？
//   · 老口径只扫「正好差 1 费的单张」⇒ 4 费那张 `cost > res` 为假、1 费那张也为假
//     ⇒ 一张都不入选 ⇒ 0 分 ⇒ 任何正分动作都压过它 ⇒ 永远打不出「4+1」两动。
//   · 新口径用 0/1 背包算「cap=res 与 cap=res+1 的最优可打出手牌价值之差」⇒ 应 > 0。
//
// 同时打印「透 vs 不透」本回合实际能打出的总费用与张数，作为逻辑对齐的证据。

import { scoreAction } from '../../src/decide/heuristic.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';

const ruleset = loadRuleset('svwb');

function card(id, name, cost, atk, hp) {
  return { cardId: id, name, cost, attack: atk, health: hp, type: '随从' };
}

// 10714110 操量的安纳提玛·达斯特迪兹：4 费 3/3
const ANATHEMA = () => card('10714110', '操量的安纳提玛·达斯特迪兹', 4, 3, 3);
// 10911110 发芽组员：1 费 1/1 突进
const SPROUT = () => card('10911110', '发芽组员', 1, 1, 1);

function state({ hand, res, turn = 4, mySeat = 'second' }) {
  const me = {
    leader: { health: 20 },
    health: 20,
    maxHealth: 20,
    board: [],
    hand,
    deck: [],
    amulets: [],
    resource: res,
    maxResource: res,
    ep: 2,
    sep: 2,
    extraPp: { uses: 0, total: 2, pending: false, available: true, usedThisTurn: false },
  };
  const opponent = {
    leader: { health: 20 },
    health: 20,
    maxHealth: 20,
    board: [],
    hand: [],
    deck: [],
    amulets: [],
    resource: 4,
    maxResource: 4,
    ep: 2,
    sep: 2,
  };
  return {
    me,
    opponent,
    mySeat,
    activePlayer: 'me',
    turn,
    terminal: 0,
    ruleset,
  };
}

const ACTION = { type: 'USE_EXTRA_PP' };

function show(title, st, note) {
  const scOn = scoreAction(st, ACTION, st, {});
  const scOff = scoreAction(st, ACTION, st, { extraPpComboValue: 0 });
  const mark = scOn > scOff + 1e-9 ? '改善' : scOn === scOff ? '不变' : '变差';
  console.log(`\n=== ${title} ===`);
  console.log(`  资源 ${st.me.resource}/${st.me.maxResource}  手牌 ${st.me.hand.map((c) => `${c.name}(${c.cost})`).join(' + ') || '空'}`);
  console.log(`  老口径(只找差 1 费单张) sc = ${scOff.toFixed(4)}`);
  console.log(`  新口径(0/1 背包组合)   sc = ${scOn.toFixed(4)}   [${mark}]`);
  if (note) console.log(`  预期：${note}`);
}

show(
  '后手 t4，4/4，安娜提玛(4) + 发芽组员(1)',
  state({ res: 4, hand: [ANATHEMA(), SPROUT()] }),
  '透支后能打 4+1 两动，应 sc>0；老口径应 =0',
);

show(
  '后手 t4，4/4，安娜提玛(4) + 3 张 1 费',
  state({ res: 4, hand: [ANATHEMA(), SPROUT(), SPROUT(), SPROUT()] }),
  '透支后能打 4+1+1（5 PP 只能 4+1，两张 1 费要 6），仍是 >0',
);

show(
  '后手 t4，4/4，只有安娜提玛(4)',
  state({ res: 4, hand: [ANATHEMA()] }),
  '不透支也打得完，且没有第 2 张牌 ⇒ sc 应 =0（不该白点）',
);

show(
  '后手 t4，4/4，只有一张 5 费牌',
  state({ res: 4, hand: [card('x99', '某 5 费', 5, 4, 4)] }),
  '老口径能覆盖的情形（正好差 1 费），新口径不应变差',
);

show(
  '后手 t2，2/2，两张 2 费',
  state({ res: 2, turn: 2, hand: [card('a', '2 费 A', 2, 2, 2), card('b', '2 费 B', 2, 2, 2)] }),
  '2+2=4 需要 4 PP，但透支只有 1 点 ⇒ 打不出两动，sc 应 =0',
);

show(
  '后手 t2，2/2，2 费 + 1 费',
  state({ res: 2, turn: 2, hand: [card('a', '2 费 A', 2, 2, 2), SPROUT()] }),
  '2+1=3 恰好要透支 1 点 ⇒ sc 应 >0',
);
