// 「从以下**未发动**的能力中随机发动 1 个」的择一实现。
//
// 为什么必须在 core 里、且两边共用一份：真实对局（adapter/mock-game.js）与候选评分
// （core/legality.js）都要结算这条能力。「哪几个模式已经发动过」是**承载者实例**上的
// 状态（纹章实例、随从实例），不是玩家级计数器——两份实现各记一份，评分看到的面
// 就会和对局不一样，而且不会报错，只是评分悄悄偏了。
//
// 随机源由调用方给：mock 传 ctx.rng（同种子可复现），legality 不传、退化成「取第一个
// 未发动」的确定性下移。方向都是漏算或多算一个模式，不会凭空造出卡面上没有的收益。
//
// 与 effects.js 的分工：
//   effects.js  把每个模式各自展开成完整 op 列表，打包成一条 {op:'randomUnfired', modes}
//   本文件      只负责「抽哪一个」+ 记账，展开后的 op 交回原结算管线

/**
 * 把 op 列表里的 randomUnfired 就地展开成「这个时点真的会发动的那一个模式」。
 *
 * 其余 op 原样透传，顺序不变（三个模式都是自方收益/自方代价，与其它段互不影响，
 * 所以插在同一位置不会改变结算语义）。
 *
 * @param {object[]} ops 一次时点展开出的 op 列表
 * @param {object|null} host 承载这条能力的实例（纹章或随从）。它的 `unfired` 数组
 *   记录**已发动过的模式下标**；实例离场或消失，这份记录跟着没了——
 *   重新获得一张同纹章时从头开始，正是卡面「未发动」的语义。
 * @param {(() => number)|undefined} rng 随机源；缺省时下移为首个未发动模式
 * @returns {object[]} 展开后的 op 列表（可能是同一对象，未做深拷贝）
 */
export function resolveUnfiredOps(ops, host, rng) {
  if (!Array.isArray(ops) || ops.length === 0) return ops ?? [];
  // 绝大多数时点的 op 列表里没有这条：先做一次廉价判定，避免给每次结算都分配新数组。
  if (!ops.some((op) => op?.op === 'randomUnfired')) return ops;

  const out = [];
  for (const op of ops) {
    if (op?.op !== 'randomUnfired') {
      out.push(op);
      continue;
    }
    const modes = Array.isArray(op.modes) ? op.modes : [];
    if (modes.length === 0) continue;

    const done = Array.isArray(host?.unfired) ? host.unfired : [];
    const left = modes.map((_, i) => i).filter((i) => !done.includes(i));
    // 模式都发动过了：卡面写的是「从未发动的能力中随机发动」，没有候选就什么都不做
    //（不是「重新开始一轮」——那会让【吟唱_3】的三选一变成无限循环的收益）。
    if (left.length === 0) continue;

    // 两种择一规则，卡面用词不同，语义也不同：
    //   随机（缺省）    —— 「从以下未发动的能力中**随机**发动 1 个」；
    //   按顺序（order） —— 「**按顺序**发动以下 1 个未发动的能力」，取下标最小的那个。
    // 顺序分支**不消耗随机源**：消耗会挪动同种子下其它随机点的走向，让回放不可复现。
    let chosen;
    if (op.order === 'sequential') {
      chosen = left[0];
    } else {
      const r = typeof rng === 'function' ? Number(rng()) : 0;
      const at = Number.isFinite(r)
        ? Math.max(0, Math.min(left.length - 1, Math.floor(r * left.length)))
        : 0;
      chosen = left[at];
    }
    if (host && typeof host === 'object') host.unfired = [...done, chosen];

    const picked = modes[chosen];
    if (Array.isArray(picked)) out.push(...picked);
  }
  return out;
}
