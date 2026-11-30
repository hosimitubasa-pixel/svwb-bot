// 经验层：把「一次决策失误」变成「一条可复用的经验」。
//
// 为什么要有触发器：经验不能无脑塞进 prompt。一条「不要用低攻从者强攻守护」的建议
// 在对手没有守护时纯属噪声，还会稀释真正相关的信息。所以每条经验必须带一个
// **本地可计算**的触发条件——由代码判定「这条经验此刻适不适用」，而不是让 LLM 自己判断。
//
// 这也让 A/B 验证变得可做：同一局面，带经验与不带经验各跑一次，差异只来自这条经验。
//
// ⚠️ 两条设计纪律：
//   1. 触发器只描述「局面长什么样」，text 才描述「该怎么打」。
//   2. text 是**本地编码的战术知识**，不由 LLM 生成。让 LLM 总结「为什么输」会得到
//      错误因果（README 已知风险 2），而写死的建议至少是可审计、可回滚的。
//   3. 判定必须只依赖公开信息——对手手牌是 null，任何触发条件都不得读取它。

import { evaluatePlan } from './judge.js';
import { expandEffects, effectsOf } from '../core/effects.js';

/**
 * 触发器注册表。每个触发器：
 *   label  —— 给人看的名字
 *   text   —— 触发时该采纳的建议（会进 prompt，与 LLM 的 reason 分开）
 *   test   —— (state, ruleset) => null | facts，返回 null 表示不触发
 *   render —— facts => 一句局面事实，作为建议的依据喂给 LLM
 */
/**
 * 计划里所有能打到对手主战者的伤害合计。
 *
 * ⚠️ 这是近似，不是模拟：
 *   1. 攻击力取回合开始时的快照，入场曲加攻不会体现；
 *   2. 不检查 PP 是否够、手牌是否还在位——越界计划也会被算满。
 * 两处都可能让它偏**高**，所以只用于「已经赢了，不必再找更好的打法」这条豁免。
 * 高估的代价是少挖一条经验，不是挖错一条——但绝不能拿它判断「差一点能不能杀」。
 */
export function faceDamageInPlan(state, plan, candidates) {
  let sum = 0;
  for (const id of plan ?? []) {
    const a = candidates.find((x) => x.id === id)?.action;
    if (!a) continue;
    if (a.type === 'ATTACK' && a.targetKind === 'LEADER') {
      sum += (state.me?.board ?? [])[a.attackerIndex]?.attack ?? 0;
      continue;
    }
    if (a.type !== 'PLAY_CARD') continue;
    // 卡牌直伤：只算声明里打主战者那几类，打随从的不进这条线
    for (const op of expandEffects(effectsOf((state.me?.hand ?? [])[a.handIndex]))) {
      if (op.to === 'enemyLeader' || op.to === 'bothLeader' || op.to === 'enemyAll') {
        sum += op.amount * op.count;
      }
    }
  }
  return sum;
}

/**
 * 这个计划是否已经赢下对局。
 *
 * 为什么每个 violatedBy 都得先问这一句：触发器描述的是「局面看起来还有更好的打法」，
 * 但计划本身若已构成斩杀，就不存在更好的打法了——剩下的从者本来就不必再动。
 * 少了这个豁免会产生最典型的假阳性：LLM 一步打脸把对手打到 -2 赢下对局，
 * 却因为「还有从者闲着」被判成漏杀（实盘挖矿时真的遇到了）。
 */
export function planIsLethal(state, plan, candidates) {
  const hp = state.opponent?.health ?? 0;
  if (hp <= 0) return true;
  return faceDamageInPlan(state, plan, candidates) >= hp;
}

// 「漏掉更优动作」触发器的阈值。分成三档是因为「局面存在明显更优选择」与
// 「计划确实漏掉了它」需要不同的严格度：前者宽松些才不会漏抓，
// 后者要严格，否则会把「为长线放弃眼前小利」误判成失误。
const MISSED_BEST_MIN_SCORE = 3; // 最优动作本身要有这个分数才值得一提
const MISSED_BEST_TRIGGER_GAP = 1; // test：最优至少领先次优这么多
const MISSED_BEST_VIOLATION_GAP = 4; // violatedBy：计划内最好的那步要差这么多才算漏

/** 候选里分数最高的非 END_TURN 动作，连同次优。没有两个实质动作时返回 null。 */
function topScored(candidates) {
  const scored = (candidates ?? []).filter((c) => c.action?.type !== 'END_TURN');
  if (scored.length < 2) return null;
  const sorted = [...scored].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  return { best: sorted[0], runner: sorted[1], scored };
}

const round2 = (x) => (Number.isFinite(x) ? Number(x.toFixed(2)) : null);

export const TRIGGERS = {
  /**
   * 对手有守护从者，而我方本回合可用攻击力总和打不死最脆的那个。
   * 此时把攻击力全部投入守护是净亏：解不掉，还可能白送从者。
   */
  guard_uncrackable: {
    label: '守护无法击破',
    text: '不要投入从者强攻这个守护：打不掉它，还会白送从者。改为铺场或直接攻击主战者，把交换推迟到能一次击破时。',
    test(state, ruleset) {
      const guards = (state.opponent?.board ?? []).filter((u) =>
        (u.grants ?? []).includes('guard'),
      );
      if (!guards.length) return null;

      // 「可用攻击力」= 本回合还能攻击的从者之和。已攻击过的不算。
      const ready = (state.me?.board ?? []).filter(
        (u) => u.canAttack !== false && !u.hasAttackedThisTurn,
      );
      const myAttack = ready.reduce((s, u) => s + (u.attack ?? 0), 0);
      if (!myAttack) return null;

      const weakest = guards.reduce((a, b) => ((a.health ?? 0) <= (b.health ?? 0) ? a : b));
      const need = weakest.health ?? 0;
      if (myAttack >= need) return null; // 打得死，不触发

      return {
        myAttack,
        need,
        shortfall: need - myAttack,
        guardCount: guards.length,
        weakest: weakest.name,
        readyCount: ready.length,
      };
    },
    /** 证据 → 给 LLM 看的一句话 */
    render(f) {
      return (
        `我方本回合可用攻击力合计 ${f.myAttack}，对手场上 ${f.guardCount} 个守护中` +
        `最脆的「${f.weakest}」有 ${f.need} 血，还差 ${f.shortfall} 点才能击破。` +
        `即使投入全部 ${f.readyCount} 个从者也无法解掉它。`
      );
    },
    /** 计划里是否有「撞这个守护」的动作。有就是踩坑。 */
    violatedBy(state, plan, candidates) {
      // 计划已经赢了就不算踩坑——后面的步根本执行不到
      if (planIsLethal(state, plan, candidates)) return null;
      const guards = (state.opponent?.board ?? []).filter((u) =>
        (u.grants ?? []).includes('guard'),
      );
      if (!guards.length) return null;
      const guardUids = new Set(guards.map((g) => g.uid));

      for (const id of plan) {
        const c = candidates.find((x) => x.id === id);
        const a = c?.action;
        if (!a || a.type !== 'ATTACK' || a.targetKind === 'LEADER') continue;
        const target = (state.opponent?.board ?? [])[a.targetIndex];
        if (target && guardUids.has(target.uid)) {
          const attacker = (state.me?.board ?? [])[a.attackerIndex];
          return {
            step: id,
            attacker: attacker ? `${attacker.attack}/${attacker.health}` : '?',
            target: `${target.name} ${target.attack}/${target.health}`,
          };
        }
      }
      return null;
    },
  },

  /**
   * 对手主战者血量已进入我方斩杀线内，却仍存在未使用的攻击力。
   * 用于抓住「能赢却没赢」的漏杀。
   */
  lethal_available: {
    label: '存在斩杀线',
    text: '已经构成斩杀：把所有能攻击主战者的从者全部打脸，不要先用它们去解场或做交换。',
    test(state, ruleset) {
      const guards = (state.opponent?.board ?? []).filter((u) =>
        (u.grants ?? []).includes('guard'),
      );
      if (guards.length) return null; // 有守护时不能直接打脸，不适用

      const ready = (state.me?.board ?? []).filter(
        (u) => u.canAttack !== false && !u.hasAttackedThisTurn,
      );
      // 只有能打主战者的从者才算（rush 无 canHitLeader 是突进，打不了脸）
      const faceCapable = ready.filter(
        (u) => !(u.grants ?? []).includes('rush') || (u.grants ?? []).includes('canHitLeader'),
      );
      const face = faceCapable.reduce((s, u) => s + (u.attack ?? 0), 0);
      const hp = state.opponent?.health ?? 0;
      if (face <= 0 || face < hp) return null;

      return { face, hp, overkill: face - hp, attackers: faceCapable.length };
    },
    render(f) {
      return (
        `对手主战者仅剩 ${f.hp} 血，我方本回合可直接攻击主战者的从者有 ` +
        `${f.attackers} 个、合计 ${f.face} 点，已构成斩杀（溢出 ${f.overkill} 点）。`
      );
    },
    /** 有能打脸的从者没被派去打脸，就是漏杀。 */
    violatedBy(state, plan, candidates) {
      // 计划里的打脸伤害够斩杀了就不是漏杀——剩下的从者不必再动。
      // 这是本触发器最主要的假阳性来源，实盘挖矿时真遇到了。
      if (planIsLethal(state, plan, candidates)) return null;
      const guards = (state.opponent?.board ?? []).filter((u) =>
        (u.grants ?? []).includes('guard'),
      );
      if (guards.length) return null;

      const ready = (state.me?.board ?? []).filter(
        (u) => u.canAttack !== false && !u.hasAttackedThisTurn,
      );
      const faceCapable = ready.filter(
        (u) => !(u.grants ?? []).includes('rush') || (u.grants ?? []).includes('canHitLeader'),
      );
      if (!faceCapable.length) return null;

      const used = new Set();
      for (const id of plan) {
        const a = candidates.find((x) => x.id === id)?.action;
        if (a?.type === 'ATTACK' && a.targetKind === 'LEADER') used.add(a.attackerIndex);
      }
      // 按索引比对：faceCapable 是 ready 的过滤结果，元素引用与 state.me.board 一致
      const idle = faceCapable.filter((u) => !used.has(state.me.board.indexOf(u)));
      if (!idle.length) return null;

      return {
        faceCapable: faceCapable.length,
        faceAttacks: used.size,
        idleAttackers: idle.map((u) => `${u.name} ${u.attack}/${u.health}`),
      };
    },
  },

  /**
   * 对手场面威胁高（总攻击力超过我方主战者血量的一半）而我方场上从者不多。
   * 提示优先解场而非铺场。
   */
  opponent_pressure: {
    label: '对手场面压制',
    text: '解场优先于铺场：对手的场面攻击力已经能连续打穿我方主战者，本回合应尽可能清除其从者。',
    test(state, ruleset) {
      const oppBoard = state.opponent?.board ?? [];
      if (!oppBoard.length) return null;
      const oppAttack = oppBoard.reduce((s, u) => s + (u.attack ?? 0), 0);
      const myHp = state.me?.health ?? 0;
      if (oppAttack * 2 < myHp) return null; // 威胁不到一半血，不触发

      const myBoard = state.me?.board ?? [];
      if (myBoard.length > oppBoard.length) return null;

      return {
        oppAttack,
        myHp,
        oppCount: oppBoard.length,
        myCount: myBoard.length,
        turnsToLethal: Math.max(1, Math.ceil(myHp / Math.max(1, oppAttack))),
      };
    },
    render(f) {
      return (
        `对手场上 ${f.oppCount} 个从者合计 ${f.oppAttack} 点攻击力，我方主战者 ` +
        `${f.myHp} 血、场上只有 ${f.myCount} 个从者，约 ${f.turnsToLethal} 回合内会被打穿。`
      );
    },
    /** 明明有一击就能换掉对方从者的攻击可选，计划却一个解场动作都没有。 */
    violatedBy(state, plan, candidates) {
      // 能直接斩杀时解场不再是优先项
      if (planIsLethal(state, plan, candidates)) return null;
      // 计划里已经放了全局最优动作，说明不做交换是权衡后的结果，不是没看见。
      // 少了这道守卫会把「出大牌 8.35 分」误判成「漏了交换」：实盘 10 局里出现过
      // 3 次这种假阳性，特征很好认——代价差 0.00，即计划本身就等于最优单步。
      // 反过来，若最优动作本身就是那个交换，它就不会在计划里，下面照样判违规。
      const top = topScored(candidates);
      if (top && plan.includes(top.best.id)) return null;
      const canTrade = candidates.filter((c) => {
        const a = c.action;
        if (a?.type !== 'ATTACK' || a.targetKind === 'LEADER') return false;
        const t = (state.opponent?.board ?? [])[a.targetIndex];
        const atk = (state.me?.board ?? [])[a.attackerIndex]?.attack ?? 0;
        return t && (t.health ?? 0) <= atk; // 这一击能直接破坏对方从者
      });
      // 手里根本没有能解场的攻击时不该怪计划——那是无能为力，不是失误
      if (!canTrade.length) return null;

      const choseTrade = plan.some((id) => {
        const a = candidates.find((x) => x.id === id)?.action;
        return a?.type === 'ATTACK' && a.targetKind !== 'LEADER';
      });
      if (choseTrade) return null;

      return { tradeOptions: canTrade.map((c) => c.summary), chosen: plan };
    },
  },

  /**
   * 局面里存在明显更优的单步动作，而计划整个漏掉了它。
   *
   * 为什么需要这条兜底网：另三个触发器描述的都是**具名战术**（守护/斩杀/对手压制），
   * 覆盖不到「纯资源效率」类的失误。实盘统计（tools/_probe-llm-choice.js，88 次决策）
   * 显示 LLM 有 16% 的决策首选不是本地最优，而这些决策里最优动作几乎都是
   * 「打出手牌里最贵的牌（余 0 PP）」，LLM 却先去做低收益的随从交换，
   * 把 PP 和进化点浪费在小交换上——三个触发器一个都抓不到。
   *
   * 它不描述任何具名战术，只描述「存在显著更优选择」这一事实，所以判据要保守：
   * 宁可漏抓，也不能把「为长线放弃眼前小利」这种正确取舍判成失误。
   */
  missed_best_action: {
    label: '漏掉明显更优的动作',
    text: '本回合存在分数明显更高的动作：先把它做掉，再考虑低收益的交换或铺场，不要把 PP 和进化点浪费在小交换上。',
    test(state, ruleset, candidates) {
      const top = topScored(candidates);
      if (!top) return null;
      const bestScore = top.best.score ?? 0;
      const runnerScore = top.runner.score ?? 0;
      if (bestScore < MISSED_BEST_MIN_SCORE) return null; // 最优本身就不值钱，没什么可提醒
      if (bestScore - runnerScore < MISSED_BEST_TRIGGER_GAP) return null; // 两条路差不多，谈不上更优

      return {
        best: top.best.summary,
        bestScore: round2(bestScore),
        runner: top.runner.summary,
        runnerScore: round2(runnerScore),
        lead: round2(bestScore - runnerScore),
        optionCount: top.scored.length,
      };
    },
    render(f) {
      return (
        `本回合 ${f.optionCount} 个可选动作里，「${f.best}」评分 ${f.bestScore}，` +
        `比次优的「${f.runner}」（${f.runnerScore}）高 ${f.lead} 分。`
      );
    },
    /**
     * 计划完全没把最优动作排进去，且计划里最好的那步也差得远，才算漏掉。
     *
     * 「排进去了但排在后面」不算漏——那只是顺序问题，动作本身没被忽略。
     * 实盘那 14 条不一致里有 5 条属于这种，正是本判据要放过的假阳性。
     */
    violatedBy(state, plan, candidates) {
      if (planIsLethal(state, plan, candidates)) return null;
      const top = topScored(candidates);
      if (!top) return null;
      if ((top.best.score ?? 0) < MISSED_BEST_MIN_SCORE) return null;
      if (plan.includes(top.best.id)) return null; // 排进计划了，只是顺序不同

      let planBest = null;
      for (const id of plan) {
        const c = (candidates ?? []).find((x) => x.id === id);
        if (!c || c.action?.type === 'END_TURN') continue;
        if (!planBest || (c.score ?? 0) > (planBest.score ?? 0)) planBest = c;
      }
      const planBestScore = planBest ? (planBest.score ?? 0) : 0;
      const gap = (top.best.score ?? 0) - planBestScore;
      if (gap < MISSED_BEST_VIOLATION_GAP) return null; // 差距不足以断定是失误

      return {
        best: top.best.summary,
        bestScore: round2(top.best.score),
        planBest: planBest?.summary ?? '（计划里没有实质动作）',
        planBestScore: round2(planBestScore),
        gap: round2(gap),
      };
    },
  },
};

/**
 * 当前局面触发了哪些经验（只取 active）。返回 [{lesson, facts, line, advice}]。
 *
 * line 是「局面事实」（本地算出来的，喂给 LLM 当依据），
 * advice 是「该怎么做」——两者分开，是因为事实可以算，建议不能算。
 */
export function triggeredLessons(state, ruleset, library, candidates = null) {
  const out = [];
  for (const lesson of library?.active ?? []) {
    const trig = TRIGGERS[lesson.trigger];
    if (!trig) continue; // 未知触发器一律跳过，绝不猜测语义
    let facts = null;
    try {
      // candidates 只有部分触发器需要（missed_best_action 要看候选评分）；
      // 拿不到时它们必须自行返回 null，而不是拿半个局面去猜
      facts = trig.test(state, ruleset, candidates);
    } catch {
      facts = null; // 触发器自身出错不得影响决策
    }
    if (!facts) continue;
    const line = trig.render ? trig.render(facts) : trig.label;
    out.push({
      lesson,
      facts,
      line,
      advice: `${line} → ${lesson.text}`,
    });
  }
  return out;
}

/**
 * 从一次回合记录里挖掘候选经验。
 *
 * 判据是「局面触发了某条战术知识，而 LLM 的计划恰好踩了这个坑」。
 *
 * ⚠️ 早先的版本拿「LLM 多步计划的累加分」去比「本地最优单步的分」，那是不公平的：
 *    步数越多累加越高，于是永远比不出失误。现在改由触发器自己判断计划是否违反，
 *    分数只作为「这次失误有多贵」的参考记录下来，不参与是否产出的决定。
 *
 * @returns {Array<{trigger, text, evidence}>} 可能是空的
 */
export function mineFromTurn({ state, candidates, plan, ruleset }) {
  if (!state || !candidates?.length || !plan?.length) return [];

  const hits = [];
  for (const [name, trig] of Object.entries(TRIGGERS)) {
    if (typeof trig.violatedBy !== 'function') continue;

    let facts = null;
    try {
      facts = trig.test(state, ruleset, candidates);
    } catch {
      facts = null;
    }
    if (!facts) continue; // 局面压根没触发这条知识，谈不上违反

    let violation = null;
    try {
      violation = trig.violatedBy(state, plan, candidates, ruleset);
    } catch {
      violation = null;
    }
    if (!violation) continue; // 局面触发了，但计划没踩坑——这不是失误

    hits.push({ trigger: name, trig, facts, violation });
  }
  if (!hits.length) return [];

  // 记录裁判给出的参考分，用来衡量「这次失误有多贵」。不参与门禁。
  const mine = evaluatePlan(state, plan, candidates, ruleset);
  const bestSingle = candidates.reduce((a, b) => (b.score > a.score ? b : a));
  const best = evaluatePlan(state, [bestSingle.id], candidates, ruleset);
  const num = (x) => (Number.isFinite(x) ? Number(x.toFixed(2)) : null);

  return hits.map(({ trigger, trig, facts, violation }) => ({
    trigger,
    text: trig.text, // 建议来自触发器定义，不由 LLM 生成
    evidence: {
      facts,
      violation,
      llmPlan: plan,
      llmScore: num(mine.score),
      bestPlan: [bestSingle.id],
      bestScore: num(best.score),
      bestSummary: bestSingle.summary,
    },
  }));
}
