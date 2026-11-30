// 本回合攻击分配的枚举 + 剪枝。
//
// 起因：`deepsearch.solveTurn` 枚举的是**动作序列**，而同一回合内攻击顺序是无关的
// ——k 个攻击者产生 k! 倍完全等价的路径。实测 A~G 七个换场场景里树只有 4~76 个
// 节点（0~3 ms），说明**树规模从来不是瓶颈**；真瓶颈是叶值：`positionValue` 与
// `Φ+λV` 都是线性的，而「能不能打死」是布尔量。
//
// 实测证据（`tools/train/tmp_trade_probe.mjs`，deck 130 的 V 表）：
//   · 我方一只 1/1 妖精对 V 净贡献 **+2.3552**，敌方一只 3/3 只有 **+0.0605**
//     ⇒ V 把我方小随从定价成敌方大随从的 39 倍；
//   · A（2 妖精打 3/3，杀不死）与 E（3 妖精打 3/3，能杀死）在**任何**线性系数
//     取值下决策完全同步：扫 `x.myBoardAtk` 4.315→3→2→1→0，两者始终同进同退。
//     因为两者的单步收益逐项相同，差别只在「第三步之后能否归零」。
//
// 所以本模块不复用 Φ/V，改用**显式战术公式**打分（见 `tacticalScore`）：
//     净收益 = 击杀掉的敌方攻击力 − d · 我方损失的攻击力 + w · 打脸伤害
// `killGain` 只有真的把随从打死才拿得到 —— 这一项天然是非线性的，正是线性 Φ
// 缺的那块。默认 d=0.2、w=0.5 时七个场景全部复现既定战术判断（见 tools 里的
// `_probe-alloc` 输出）。
//
// 与 rollout 的关系：本模块**只管本回合的攻击怎么分**，不做出牌决策、不跨回合。
// 它适合做 rollout 之前的候选裁剪器（把明显亏的分配扔掉），而不是替代 rollout。

import { enumerateActions, applyActionLocally } from '../core/legality.js';

export const ALLOC = {
  /** 我方损失的攻击力按这个折扣计入成本。0 = 完全不心疼自己的随从。 */
  myLossWeight: 0.2,
  /** 打脸伤害权重。必须 < 1，否则「能打脸就先打脸」会压过所有换场。 */
  faceWeight: 0.5,
  /** 穷举节点上限。攻击者 ≤ 8、目标 ≤ 6 时组合数 6^8=168 万，必须设硬预算。 */
  maxNodes: 20000,
  /** 同一目标上超出其剩余血量的伤害不计收益 ⇒ 多余攻击者应改打别的目标。 */
  wasteOverkill: true,
};

const atkOf = (u) => Math.max(0, Number(u?.attack) || 0);
const hpOf = (u) => Math.max(0, Number(u?.health) || 0);

function sumBoardAtk(state, side) {
  const board = Array.isArray(state?.[side]?.board) ? state[side].board : [];
  let s = 0;
  for (const u of board) s += atkOf(u);
  return s;
}

function hpOfSide(state, side) {
  return Math.max(0, Number(state?.[side]?.health) || 0);
}

/**
 * 显式战术打分（相对 `before` 局面，收益越高越好）。
 *
 * 三项各有依据：
 *   · `killGain` —— 敌方攻击力下降量。用**攻击力**而不是随从个数度量威胁：
 *     2/2 与 3/3 挨打的能力不同，但只要活着每回合都能打脸，威胁差距就体现为攻击力。
 *     而且「打成残血但没死」攻击力不变 ⇒ `killGain` 为 0，不会把白打当成解场。
 *   · `myLoss` —— 我方攻击力下降量，按 `myLossWeight` 折算。取 0.2 而不是 1：
 *     进攻方本来就该用随从去换，完全计较等于不敢换场；但也不能取 0，否则
 *     「3 只妖精全送掉换 1 只 3/3」会和「白嫖」同分。
 *   · `faceDmg` —— 打到脸上的伤害，权重 < 1，否则一切换场都会被抢脸压过去。
 *
 * 为什么不需要额外罚「泄漏伤害」：没打死的随从攻击力仍在，`killGain` 自然是 0，
 * 那笔账已经由「没赚到 killGain」体现，再罚一次就重复计算了。
 */
export function tacticalScore(before, after, opts = {}) {
  const d = Number(opts.myLossWeight ?? ALLOC.myLossWeight);
  const w = Number(opts.faceWeight ?? ALLOC.faceWeight);

  const killGain = sumBoardAtk(before, 'opponent') - sumBoardAtk(after, 'opponent');
  const myLoss = sumBoardAtk(before, 'me') - sumBoardAtk(after, 'me');
  const faceDmg = Math.max(0, hpOfSide(before, 'opponent') - hpOfSide(after, 'opponent'));

  return killGain - d * myLoss + w * faceDmg;
}

/** 从一批动作里挑出「指定 uid 的随从」的所有 ATTACK 候选。 */
function attacksOfUid(actions, cur, uid) {
  const board = Array.isArray(cur?.me?.board) ? cur.me.board : [];
  const out = [];
  for (let i = 0; i < actions.length; i += 1) {
    const a = actions[i];
    if (a?.type !== 'ATTACK') continue;
    const u = board[a.attackerIndex];
    if (u && String(u.uid) === String(uid)) out.push({ action: a, index: i });
  }
  return out;
}

/**
 * 枚举本回合所有**互不等价**的攻击分配，返回最优解。
 *
 * 等价性怎么消掉的：按初始场面的 uid 升序固定处理顺序，每个攻击者只决策
 * 「打谁 / 不打」，处理完就前进 —— 于是「A 先打 B 再打 C」与「C 先打 A 再打 B」
 * 不再各搜一遍，序列的 k! 冗余被压成分配的组合数。
 *
 * @returns {{score:number, firstAction:object|null, plan:Array, nodes:number}}
 *   `firstAction` 为 null 表示最优解是**一个都不攻击**（此时上层应保留 END_TURN）。
 */
export function bestAttackPlan(state, ruleset, opts = {}) {
  const maxNodes = Math.max(1, Math.trunc(Number(opts.maxNodes ?? ALLOC.maxNodes) || 0));

  const meBoard = Array.isArray(state?.me?.board) ? state.me.board : [];
  // 处理顺序 = 初始场面的 uid 顺序，与之后下标如何移位无关。
  const order = meBoard.map((u) => String(u?.uid ?? '')).filter((s) => s !== '');

  let nodes = 0;
  let best = { score: 0, firstAction: null, plan: [], kills: 0, killAtk: 0 };

  /** 敌方还活着的随从数。`kills = 开局 − 结束时`，用来判断这份计划是否真解掉了场。 */
  const aliveFoes = (st) => (Array.isArray(st?.opponent?.board) ? st.opponent.board : [])
    .filter((u) => Number(u?.health ?? 0) > 0).length;
  const foeAtStart = aliveFoes(state);

  // 开局每个敌方随从的攻击力。`kills` 只说「死了几个」，说不出「死的是什么」——
  // 「2 只妖精换掉 2/2」与「3 只妖精换掉 3/3」在 kills 上都是 1，成本也一样（妖精全灭
  // + 连击材料烧掉），但前者亏、后者值。差别就在击杀目标的攻击力，所以把它单列出来。
  const foeAtkByUid = new Map();
  for (const u of (Array.isArray(state?.opponent?.board) ? state.opponent.board : [])) {
    const uid = String(u?.uid ?? '');
    if (uid !== '') foeAtkByUid.set(uid, Number(u?.attack ?? 0) || 0);
  }
  const killAtkOf = (st) => {
    const alive = new Set((Array.isArray(st?.opponent?.board) ? st.opponent.board : [])
      .filter((u) => Number(u?.health ?? 0) > 0)
      .map((u) => String(u?.uid ?? '')));
    let sum = 0;
    for (const [uid, atk] of foeAtkByUid) if (!alive.has(uid)) sum += atk;
    return sum;
  };


  function dfs(cur, k, firstAction, plan) {
    if (nodes > maxNodes) return;
    nodes += 1;

    // 每个节点都允许「就此停手」：当前局面的得分参与比较。
    const sc = tacticalScore(state, cur, opts);
    if (sc > best.score + 1e-9 && (plan.length > 0 || sc > 0)) {
      best = {
        score: sc,
        firstAction: firstAction ?? null,
        plan: plan.slice(),
        kills: Math.max(0, foeAtStart - aliveFoes(cur)),
        killAtk: killAtkOf(cur),
      };
    }
    if (k >= order.length) return;

    const uid = order[k];
    const board = Array.isArray(cur?.me?.board) ? cur.me.board : [];
    // 已经死掉的攻击者直接跳过（不占分支）。
    if (!board.some((u) => String(u?.uid) === uid)) {
      dfs(cur, k + 1, firstAction, plan);
      return;
    }

    let acts;
    try {
      acts = enumerateActions(cur, ruleset);
    } catch {
      return;
    }
    if (!Array.isArray(acts)) return;

    // 不过量攻击：若该目标剩余血量已经 <= 0 就不该再打（浅模拟可能残留 0 血）。
    const cands = attacksOfUid(acts, cur, uid).filter(({ action }) => {
      if (!ALLOC.wasteOverkill) return true;
      if (action.targetKind === 'LEADER') return hpOfSide(cur, 'opponent') > 0;
      const target = (cur?.opponent?.board ?? [])[action.targetIndex];
      return hpOf(target) > 0;
    });

    // 分支 1：这个攻击者不打，交给后面的攻击者。
    dfs(cur, k + 1, firstAction, plan);

    // 分支 2+：这个攻击者打各个目标。
    for (const { action } of cands) {
      let next;
      try {
        next = applyActionLocally(cur, action, ruleset);
      } catch {
        continue;
      }
      plan.push(action);
      dfs(next, k + 1, firstAction ?? action, plan);
      plan.pop();
    }
  }

  // 无攻击者时直接返回空计划，省掉一次 enumerateActions。
  if (order.length === 0) return { score: 0, firstAction: null, plan: [], nodes: 0, kills: 0, killAtk: 0 };
  dfs(state, 0, null, []);
  return {
    score: best.score,
    firstAction: best.firstAction,
    plan: best.plan,
    nodes,
    kills: best.kills,
    killAtk: best.killAtk,
  };
}
