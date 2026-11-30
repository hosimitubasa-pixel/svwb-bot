/**
 * 牌库内卡牌的永久修改。
 *
 * 目前来源有三类：
 *   1. 纹章「操量的安纳提玛·达斯特迪兹」——
 *      「自己的回合结束时，【连击_3】使自己的牌组中的所有随从+1/+1」（deckBuff）。
 *   2. 「使自己的牌组中的所有费用为…的卡牌消失」/「重复卡牌只保留 1 张」
 *      （vanishDeck / dedupeDeck，破灭屠戮者 / 试炼的石板）。
 *   3. 「使自己的牌组中的所有卡牌的费用变为一半」（deckCostHalf，绚丽凤凰·小凤）。
 * 它们改的不是场面，而是**还没抽上来的**那些卡，所以不能塞进
 * core/damage.js 的结算管线：那条管线手里只有 self / foe 两个 player 对象，
 * 牌库既不在 player 上（见 adapter/mock-game.js 的 ctx.piles），也不该被 core 随手摸到。
 *
 * 因此与 summon / tohand / draw 同样分成两个出口：
 *
 *   applyDeckOps(pile, ops, ruleset, opts)
 *     真实结算。只有 mock 引擎握着牌库顺序。
 *
 *   浅模拟（core/legality.js）**没有**对应实现，这是刻意的：
 *     它只看得到 deckCount，看不到牌库内容（见 core/draw.js 文件头）。
 *     凭数量假造「牌库里的卡」会立刻污染动作空间。代价是浅模拟评估不到
 *     这类延迟收益——牌库加成要到**抽上来之后**才影响候选评分，这与
 *     「加入牌组」(deckAdd) 在浅模拟里不结算的处理一致。
 *
 * 不变量：**绝不修改传入的卡库条目**。卡库对象在整局乃至整个进程里被共享
 * （adapter/mock-game.js 的 buildPile 直接把库里的条目塞进牌库），
 * 就地改 `atk` 会让这一次加成泄漏到之后每一局、每一个测试断言里。
 * 所以这里一律先复制成新对象再替换牌库槽位。
 */

import { gatePasses, gateSatisfied } from './dynamic.js';

const isFollower = (card, ruleset) => ruleset.typeById.get(card.typeId) === 'follower';

/**
 * 把一条牌库身材增减落到牌库槽位上。
 *
 * 累积语义：卡面上写的是「自己的回合结束时…+1/+1」，每次触发都是一次独立的
 * 加成，所以重复触发要叠加。副本的 `atk` / `life` 已是上次加成后的值，
 * 直接在此基础上再加即可，不需要另存基数。
 */
function buffCard(card, deltaAttack, deltaHealth) {
  const atk = (Number(card.atk) || 0) + deltaAttack;
  const life = (Number(card.life) || 0) + deltaHealth;
  // 复制而非就地改：见文件头的不变量。
  return { ...card, atk, life };
}

/**
 * 「使自己的牌组中的所有费用为1、3、5、7、9的卡牌消失」。
 *
 * 「消失」不是「破坏」：不进墓地、不触发【谢幕曲】、不算被破坏，所以这里直接从
 * 牌库数组里摘掉，不走任何伤害/破坏管线。返回摘掉的张数——调用方要拿它当 X。
 *
 * 费用读**卡面费用**（牌库里的条目就是卡库对象，只有原始 cost）：
 * 借用减费后的值会把 5 费卡数成 3 费，X 凭空虚高。
 */
function vanishByCost(pile, op) {
  const want = new Set((op.costs ?? []).map((c) => Number(c)));
  // 「使自己的牌组中的所有原始费用为4或以下的卡牌消失」（11044110 天噬三恶·莱特欧芙）：
  // 卡面给的是**上界**而不是费用清单，`costs` 那条路表达不了（穷举 0..4 会把
  // 未来可能出现的逻辑费用写死进数据）。只认 minCost/maxCost 两个数值，
  // 缺一个就是缺一边的边界，按开区间处理。两条判据同时缺省时退回 costs 清单，
  // 保证既有卡片行为不变。
  const hasRange = Number.isFinite(Number(op.maxCost)) || Number.isFinite(Number(op.minCost));
  const minCost = Number.isFinite(Number(op.minCost)) ? Number(op.minCost) : null;
  const maxCost = Number.isFinite(Number(op.maxCost)) ? Number(op.maxCost) : null;
  let vanished = 0;
  for (let i = pile.length - 1; i >= 0; i -= 1) {
    const card = pile[i];
    if (!card) continue;
    const cost = Number(card.originalCost ?? card.cost);
    if (!Number.isFinite(cost)) continue;
    if (hasRange) {
      if (minCost !== null && cost < minCost) continue;
      if (maxCost !== null && cost > maxCost) continue;
    } else if (!want.has(cost)) {
      continue;
    }
    pile.splice(i, 1);
    vanished += 1;
  }
  return vanished;
}

/**
 * 「使自己的牌组中的重复卡牌消失并只保留1张」（试炼的石板）。
 *
 * 「重复」按 **cardId** 判，与 adapter 的 deckUnique 投影同一口径——按卡名判会把
 * 同名不同卡（换装/异画）当成重复吞掉。每组保留**牌库中靠前**的那张：卡面没规定
 * 留哪张，靠前的那张决定后续抽牌顺序，留它最不扰动牌序。
 *
 * 与 vanishByCost 同样是原地 splice（「消失」不进墓地、不触发谢幕曲），
 * 返回摘掉的张数，供调用方记账。
 */
function dedupePile(pile) {
  const seen = new Set();
  let removed = 0;
  // 正着扫（倒着扫就变成「保留靠后的那张」），边删边把下标退一格。
  for (let i = 0; i < pile.length; i += 1) {
    const card = pile[i];
    if (!card) continue;
    const id = String(card.cardId ?? card.id ?? '');
    if (!id) continue;
    if (!seen.has(id)) {
      seen.add(id);
      continue;
    }
    pile.splice(i, 1);
    i -= 1;
    removed += 1;
  }
  return removed;
}

/**
 * 「使自己的牌组中的所有卡牌的费用变为一半」（绚丽凤凰·小凤 / 10244120）。
 *
 * 三个必须钉住的点：
 *
 *   1. **绝不就地改 cost**：牌库槽位里放的是**卡库对象本身**（buildPile 直接塞引用），
 *      就地写 cost 会把「半价」泄漏到之后每一局、每一条测试断言里。
 *      所以和其他牌库改写一样先复制再替换槽位。
 *   2. **原始费用必须留下来**。减半改的是「当前费用」，「原始费用为N」的门槛
 *      （core/dynamic.js:598 一族的 originalCost）判的是卡面数字。第一条记录
 *      原值到 originalCost，后续再减半只动 cost。不记的话第二张小凤（或减半后
 *      抽上来的卡）的原始费用会被读成半价，门槛白丢一整条效果。
 *   3. **取整向下**（5 → 2，1 → 0）。卡面只说「一半」，没有四舍五入的依据；
 *      向下取整是**保守方向**：少算自己的费用，不会凭空造出比对手更便宜的一手牌。
 *      0 费卡保持 0（`Math.floor(0 / 2) === 0`，无需特判）。
 */
function halfCostPile(pile) {
  let halved = 0;
  for (let i = 0; i < pile.length; i += 1) {
    const card = pile[i];
    if (!card) continue;
    const cur = Number(card.cost);
    if (!Number.isFinite(cur)) continue;
    const original = Number(card.originalCost ?? cur);
    // 已经是 0/1 费的卡减半后不再变化，但**仍要补记 originalCost**：
    // 漏记会让 later 的门槛读到一个半价。
    const next = Math.max(0, Math.floor(cur / 2));
    pile[i] = { ...card, cost: next, originalCost: Number.isFinite(original) ? original : cur };
    if (next !== cur) halved += 1;
  }
  return halved;
}

/**
 * 结算一批 op 里所有针对牌库的改动。
 *
 * 返回 { buffed, vanished, deduped, halved } —— 实际被改 / 被摘 / 被半价的卡张数，
 * 仅供调用方记账/诊断。
 * 门槛（gate）在这里判，与 core/damage.js 同源（gatePasses），
 * 所以「【连击_3】」这类条件在两个出口上的判据不会分叉。
 *
 * opts.only 只结算指定的那一种 op：X 型效果要在伤害之前**预跑**消失那一步
 * （「费用1、3、5、7、9的卡消失。对所有随从分配X点伤害，X为消失的张数」），
 * 而整批 op 稍后还会被结算一次——没有这个过滤器，deckBuff 会被加两遍。
 */
export function applyDeckOps(pile, ops, ruleset, opts = {}) {
  const only = typeof opts.only === 'string' ? opts.only : null;
  const EMPTY = { buffed: 0, vanished: 0, deduped: 0, halved: 0 };
  if (!Array.isArray(pile)) return EMPTY;
  if (pile.length === 0 && only !== 'vanishDeck') return EMPTY;

  const self = opts.self ?? null;
  const foe = opts.foe ?? null;
  const selfUnit = opts.selfUnit ?? null;
  // 与伤害/召唤通道共用的消耗型门槛记账本（opts.spent）：前半段付过即算成立。
  // handCards 同理，供「跨方手牌费用合计」类门槛读双方手牌正文（10502120）。
  const gateCtx = { spent: opts.spent instanceof Set ? opts.spent : new Set(), handCards: opts.handCards ?? null };
  let buffed = 0;
  let vanished = 0;
  let deduped = 0;
  let halved = 0;

  for (const op of ops ?? []) {
    if (!op) continue;
    const kind = op.op;
    if (
      only
        ? kind !== only
        : kind !== 'deckBuff' && kind !== 'vanishDeck' && kind !== 'dedupeDeck' && kind !== 'deckCostHalf'
    ) {
      continue;
    }

    if (kind === 'deckCostHalf') {
      // 目标词表只有「自己的牌组」。未知目标不猜：把对手牌库半价（或两边都半价）
      // 是把对局结果整条算错，比不结算危险得多。
      if (op.to !== 'selfDeck') continue;
      if (!gateSatisfied(op.gate, self, selfUnit, foe, ruleset, gateCtx)) continue;
      halved += halfCostPile(pile);
      continue;
    }

    if (kind === 'dedupeDeck') {
      if (op.to !== 'selfDeck') continue;
      if (!gateSatisfied(op.gate, self, selfUnit, foe, ruleset, gateCtx)) continue;
      deduped += dedupePile(pile);
      continue;
    }

    if (kind === 'vanishDeck') {
      if (op.to !== 'selfDeck') continue;
      if (!gateSatisfied(op.gate, self, selfUnit, foe, ruleset, gateCtx)) continue;
      vanished += vanishByCost(pile, op);
      continue;
    }

    // 目标词表目前只有「自己的牌组中的所有随从」。未知目标不猜：
    // 猜错会把加成落到不该加的卡上，而漏加只是少算一段收益。
    if (op.to !== 'selfDeckFollowerAll') continue;
    if (!gateSatisfied(op.gate, self, selfUnit, foe, ruleset, gateCtx)) continue;

    const deltaAttack = Number(op.deltaAttack) || 0;
    const deltaHealth = Number(op.deltaHealth) || 0;
    if (deltaAttack === 0 && deltaHealth === 0) continue;

    for (let i = 0; i < pile.length; i += 1) {
      const card = pile[i];
      if (!card || !isFollower(card, ruleset)) continue;
      pile[i] = buffCard(card, deltaAttack, deltaHealth);
      buffed += 1;
    }
  }

  return { buffed, vanished, deduped, halved };
}
