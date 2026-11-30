// 「从以下能力中随机发动 N 个」的择多实现（魔猫戏法）。
//
// 为什么必须在 core 里、且两边共用一份：真实对局（adapter/mock-game.js）与候选评分
// （core/legality.js）都要结算这条能力。两份实现各写一套抽签，「评分看到的收益」与
// 「对局真拿到的收益」就会悄悄分叉，而且不会报错，只是评分偏了。
//
// 与 effects.js 的分工：
//   effects.js  把每个候选分支各自展开成完整 op 列表，并给每一条打上同一组标记
//               （pickGroup / pickIndex / pickCount / pickSig）
//   本文件      只负责「这一组抽哪几个分支」+ 记账，然后丢掉没抽中的整支 op
//
// 为什么靠 pickSig 而不是只靠 pickGroup：同一份声明会在**多个结算段**各自展开一次
// （伤害段、召唤段、检索段…），每次展开都会生成新的 op 对象与新的组号。若各段各抽
// 一次签，召唤段抽到（1）(2)、伤害段抽到（2）(3)，三个分支就全都发动了——多算一个。
// 所以抽签结果记在调用方给的 pickBook 上，键由「组号 + 分支内容签名」决定，一次
// 打出内所有段读到同一份结果。pickBook 由调用方在每次打出前换新，下一次打出才重新抽。
//
// 随机源由调用方给：mock 传 ctx.rng（同种子可复现），legality 不传、退化成「按卡面
// 顺序取前 N 个」的确定性下移。两个方向都可能少拿或多拿一个分支，但都不会凭空造出
// 卡面上没有的收益。

/**
 * 从候选下标里不重复地抽 `count` 个，返回**按卡面顺序**排好的下标数组。
 *
 * 导出给 adapter 用：有些「随机 N 种」的候选集不来自卡面分支，而是结算期才有的
 * 名册（如「随机 N 种与本次对战中被破坏的护符同名的护符」）。随机抽取的写法只留
 * 一份，两种来源的抽样就不会一个洗牌一个不洗。
 */
export function drawBranchIndexes(pool, count, rng) {
  const want = Math.min(pool.length, Number.isFinite(count) && count > 0 ? Math.trunc(count) : 1);
  if (want <= 0) return [];
  // 全抽（或没有随机源）时不必洗牌：顺序保持卡面顺序，结算也按卡面顺序。
  if (want >= pool.length || typeof rng !== 'function') return pool.slice(0, want);

  const arr = [...pool];
  for (let i = 0; i < want; i += 1) {
    const r = Number(rng());
    const span = arr.length - i;
    const off = Number.isFinite(r) ? Math.max(0, Math.min(span - 1, Math.floor(r * span))) : 0;
    const j = i + off;
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  // 抽中顺序是随机的，结算顺序不该跟着随机：按分支原序输出。
  return arr.slice(0, want).sort((a, b) => a - b);
}

/**
 * 把 op 列表里的「随机发动 N 个」分支就地择签：未抽中的整支丢弃，抽中的原样保留。
 *
 * 不含组标记的 op 原样透传，顺序不变（分支内部与其它段互不影响，所以在同一位置
 * 过滤不改变结算语义）。
 *
 * **嵌套组**：一个分支内部还能再展开出一组新的「随机发动N个」（卡面写法如
 * 「本随从+4/+4。发动本随从的【入场曲】」——重放的入场曲自己又要抽一次签）。
 * 里层的 op 既受自己那组约束、也受外层分支是否抽中的约束，所以外层的组标记不能
 * 覆盖里层的，而是追加进 `pickParents`（外层在后）：任意层数都按链逐层判。
 *
 * @param {object[]} ops 一次时点展开出的 op 列表
 * @param {{rng?: Function, pickBook?: Map}|null} [ctx] 随机源与记账本。
 *   `pickBook` 由调用方在**一次打出**范围内共用（下一次打出换新的 Map），
 *   这样召唤段/伤害段/检索段展开同一份声明时读到的是同一次抽签结果。
 * @returns {object[]} 过滤后的 op 列表（可能是同一对象，未做深拷贝）
 */
export function resolveRandomPickOps(ops, ctx = null) {
  if (!Array.isArray(ops) || ops.length === 0) return ops ?? [];
  // 绝大多数时点的 op 列表里没有这条：先做一次廉价判定，避免给每次结算都分配新数组。
  if (!ops.some((op) => typeof op?.pickGroup === 'string')) return ops;

  const rng = typeof ctx?.rng === 'function' ? ctx.rng : null;
  const book = ctx?.pickBook instanceof Map ? ctx.pickBook : null;

  // 同一组会被问到多次（每个 op 各问一次，嵌套时父组还会再被问），
  // 所以候选池与抽签结果都按「组号+签名」只算一次。
  const pools = new Map();
  const chosenFor = (group, sig, count) => {
    const key = `${group}#${sig}`;
    const hit = book ? book.get(key) : null;
    if (Array.isArray(hit)) return hit;
    let pool = pools.get(key);
    if (!pool) {
      pool = [];
      for (const other of ops) {
        if (other?.pickGroup !== group) continue;
        if ((typeof other.pickSig === 'string' ? other.pickSig : '') !== sig) continue;
        if (Number.isInteger(other.pickIndex) && !pool.includes(other.pickIndex)) {
          pool.push(other.pickIndex);
        }
      }
      pool.sort((a, b) => a - b);
      pools.set(key, pool);
    }
    const chosen = drawBranchIndexes(pool, Number(count), rng);
    if (book) book.set(key, chosen);
    return chosen;
  };

  const out = [];
  for (const op of ops) {
    if (typeof op?.pickGroup !== 'string') {
      out.push(op);
      continue;
    }
    const sig = typeof op.pickSig === 'string' ? op.pickSig : '';
    if (!chosenFor(op.pickGroup, sig, op.pickCount).includes(op.pickIndex)) continue;
    const parents = Array.isArray(op.pickParents) ? op.pickParents : [];
    let dead = false;
    for (const par of parents) {
      if (!par || typeof par.group !== 'string') continue;
      const psig = typeof par.sig === 'string' ? par.sig : '';
      if (chosenFor(par.group, psig, par.count).includes(par.index)) continue;
      dead = true;
      break;
    }
    if (!dead) out.push(op);
  }
  return out;
}
