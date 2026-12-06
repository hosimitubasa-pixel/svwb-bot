/**
 * 抽牌结算。
 *
 * 规则（rulesets/svwb.json `hand` = {start:4, secondPlayerExtra:1, max:9}）：
 *   - 牌库非空：顶牌进手；
 *   - 手牌已满（规则值 9）：抽到即弃 —— 既不进手，也不进墓地；
 *   - 牌库为空：疲劳。第 k 次失败的抽牌让主战者受到 k 点伤害，k 按本局累计。
 *
 * 结算位置：抽牌 op 排在整条序列的最后（见 core/effects.js 的展开顺序，以及
 * adapter/mock-game.js 里的调用次序）。理由与 core/tohand.js 相同——抽到的卡是
 * **下一回合**的资源，不能回头给本回合的连击/魔力增幅凑数。
 *
 * 两个出口刻意分开，因为可见信息不同：
 *
 *   applyDrawOps(pile, hand, ops, ruleset, mapCard)
 *     真实结算。只有 mock 引擎握着牌库顺序（ctx.piles），能把具体的卡塞进手牌。
 *
 *   simulateDrawCounts(deckCount, handCount, ops, ruleset)
 *     纯计数。浅模拟（core/legality.js）只看得到 deckCount，看不到牌库内容，
 *     所以只推算「抽到几张 / 弃几张 / 疲劳几次」，一张卡也不落。
 *     这一点是刻意的：若凭 deckCount 假造手牌，枚举层立刻会看见一堆不存在的
 *     「可打出」动作，污染整个动作空间——代价远大于「浅模拟里手牌数不长」。
 *     手牌增长的收益因此由评分层（decide/heuristic.js 的抽牌价值）单独补偿。
 */

import { clsNameMatches, gatePasses, gateSatisfied, resolveValue } from './dynamic.js';

/** 规则里的手牌上限。ruleset 归一化后是 handMax，原始 JSON 在 raw.hand.max。 */
export function handMaxOf(ruleset) {
  const v = ruleset?.handMax ?? ruleset?.raw?.hand?.max;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 9;
}

/** 抽牌的纯计数：把一批 op 拆成逐张去向，不改任何结构。 */
function countDraws(deckLeft, handCount, ops, max, ruleset = null, opts = {}) {
  let drawn = 0;
  let discarded = 0;
  let fatigue = 0;
  let deck = Math.max(0, Math.trunc(Number(deckLeft) || 0));
  let hand = Math.max(0, Math.trunc(Number(handCount) || 0));

  const wantFoe = opts.target === 'foe';
  for (const op of ops) {
    if (!op || op.op !== 'draw') continue;
    if ((op.to === 'foe') !== wantFoe) continue;
    // 动态张数在这里也要物化，否则真实结算抽 3 张、浅模拟抽 1 张，AI 会低估自己
    // 的手牌增长（超出手牌上限时还会漏算疲劳）。
    const dyn = countOf(op, ruleset, opts);
    if (dyn === null || dyn === 0) continue;
    // 门槛判定：真实结算（applyDrawOps）早就判了 gate，浅模拟这里此前**整段漏判**，
    // 于是「【连击_3】抽 1 张」在任何连击数下都算成抽到牌——带条件的抽牌被当成无条件，
    // 疲劳与手牌增长双双虚高。与 applyDrawOps 保持同一判据（同本源 gateSatisfied）。
    // 缺上下文时 gateSatisfied 按不成立处理（漏算，不误算），方向安全。
    if (
      op.gate &&
      !gateSatisfied(op.gate, opts.self ?? null, opts.selfUnit ?? null, opts.foe ?? null, ruleset, {
        spent: opts.spent instanceof Set ? opts.spent : new Set(),
        handCards: opts.handCards ?? null,
      })
    ) {
      continue;
    }
    const raw = Number(op.count);
    const count = dyn ?? (Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 1);
    for (let i = 0; i < count; i += 1) {
      if (deck <= 0) {
        // 疲劳：牌库已空，抽牌变成主战者伤害。
        fatigue += 1;
        continue;
      }
      deck -= 1;
      if (hand >= max) {
        discarded += 1;
        continue;
      }
      hand += 1;
      drawn += 1;
    }
  }
  return { drawn, discarded, fatigue };
}

/**
 * 真实抽牌结算：从 pile 头部取牌，经 mapCard 转成手牌结构后压入 hand。
 *
 * @param {Array} pile 牌库（会被原地 shift，元素通常是卡库原始条目）
 * @param {Array} hand 手牌（会被原地 push）
 * @param {Array} ops  expandEffects 产出的 op 列表，非 draw 的会被忽略
 * @param {object} ruleset
 * @param {(raw:any)=>any} [mapCard] pile 元素 → 手牌结构（mock 传 toHandCard）
 * @param {object} [opts]      门槛判据来源 `{ self, selfUnit, foe }`。带条件的抽牌
 *        （「若自己的手牌的张数为5张或以下，则抽取1张卡牌」）是**整条 op 发生或不发生**，
 *        必须在这里判；缺上下文时按不成立处理（漏算，不误算）。
 * @returns {{drawn:number, discarded:number, fatigue:number}}
 */
/** 定向抽牌的匹配：卡库原始条目的过滤条件（字段与 summonDeck 同源）。 */
function drawMatches(entry, op) {
  if (!entry || typeof entry !== 'object') return false;
  // 「抽取所有『X』」：卡名精确相等。不做前缀/包含匹配——同系列卡共享前缀，
  // 模糊匹配会把本来只该取一张的检索变成取一整族。
  if (op.name != null && String(entry.name) !== String(op.name)) return false;
  if (op.type && String(entry.type) !== op.type) return false;
  if (op.maxCost != null && (Number(entry.cost) || 0) > op.maxCost) return false;
  // 「抽取1张原始费用为5或以上的卡牌」（11042310 收集的显现）：`originalCost` 优先，
  // 卡库条目没有该字段时退回 cost——牌库里的条目本来就是卡面费用。
  if (op.minCost != null && (Number(entry.originalCost ?? entry.cost) || 0) < op.minCost) return false;
  // 「费用为N」是等值；与 maxCost 分开判，卡面写「费用为1」不等于「1费或以下」。
  if (op.costEq != null && (Number(entry.cost) || 0) !== op.costEq) return false;
  // 生命值取卡库的 life（手牌结构里叫 health），两者都要认。
  if (op.healthEq != null) {
    const life = Math.trunc(Number(entry.life ?? entry.health ?? 0));
    if (life !== op.healthEq) return false;
  }
  if (op.tribe) {
    const tribes = Array.isArray(entry.tribe) ? entry.tribe : [];
    if (!tribes.includes(op.tribe)) return false;
  }
  // 职业限定（「抽取2张皇家护卫·随从」）：卡库条目的 cls 是「皇家」，卡面写「皇家护卫」，
  // 两者不完全同形，所以走 dynamic.js 的 clsNameMatches（与 buff/grant/浅模拟同一份比对）。
  // 这里精确相等就会一张也抽不到——静默的 0 命中，比少抽更糟。
  if (op.cls && !clsNameMatches(entry.cls, op.cls)) return false;
  // 关键词限定（「抽取1张拥有【融合】的卡牌」，11072110）：卡库条目自带 keywords，
  // 与手里追加的 handKeyword 是两件事，所以按键名分开。条目缺 keywords 时按不匹配处理
  // （漏算：宁可不抽，也不把任意一张当拥有该关键词的卡）。
  if (op.keyword) {
    const keys = Array.isArray(entry.keywords) ? entry.keywords : [];
    if (!keys.includes(op.keyword)) return false;
  }
  return true;
}

/**
 * 定向抽牌的「费用为 X」：X 常常是计数器（「抽取1张费用为X的随从，X为自己的【连击】」），
 * 展开期拿不到值，只记录来源（costEqSpec），真正的数在这里物化。
 *
 * 返回值是三态，因为**认不出会退化成「抽 0 费」**——那是把一次随机检索换成一张
 * 具体卡，属于算错，不是漏算：
 *   undefined  没有动态费用（照旧不过滤 / 用展开期的 costEq）
 *   number     物化成功（0 合法，「0 费随从」是真实存在的检索条件）
 *   null       这条 op 认不出，调用方必须整条跳过
 *
 * 「认不出」判两次：形状必须是 `{counter:'…'}`（ref 词汇留给伤害通道，不在这里开第二套），
 * 且计数器必须已在 ruleset.counters 里声明——拼错的名字读出来同样是 0，只能靠声明表挡。
 */
function costEqOf(op, ruleset, opts) {
  if (op.costEqSpec == null) return op.costEq ?? undefined;
  const spec = op.costEqSpec;
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  const name = typeof spec.counter === 'string' ? spec.counter : '';
  if (!name) return null;
  const declared = ruleset?.counters ?? {};
  if (!Object.prototype.hasOwnProperty.call(declared, name)) return null;
  const v = resolveValue(spec, opts.self ?? null, null);
  if (!Number.isFinite(v) || v < 0) return null;
  return Math.trunc(v);
}

/**
 * 抽牌张数的动态来源（`countSpec`）：「抽取X张卡牌。X为自己的【连击】」（10513310 优雅的虫风花）。
 *
 * 与 costEqOf 完全同构，理由也一样：连击是**结算那一刻**才知道的数，展开期只搬运来源；
 * 而且它常常是 0（本回合第一张牌），所以返回值必须能区分「没有动态张数」与「X=0」：
 *   undefined  没有 countSpec（照旧读 count）
 *   number     物化成功（**0 合法**——连击 0 就是抽 0 张，一张都不许抽）
 *   null       形状认不出，调用方整条跳过
 *
 * 只认 `{counter:'…'}`：ref 那套词汇属于伤害通道（见 damage.js 的 evalAmount），
 * 抽牌段不开第二套，否则同一个 ref 在两边迟早读成不同的数。
 * 计数器还必须在 ruleset.counters 里声明过——拼错的名字读出来同样是 0，
 * 那就成了「静默地少抽 X 张」。
 */
function countOf(op, ruleset, opts) {
  if (op.countSpec == null) return undefined;
  const spec = op.countSpec;
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  const name = typeof spec.counter === 'string' ? spec.counter : '';
  if (!name) return null;
  const declared = ruleset?.counters ?? {};
  if (!Object.prototype.hasOwnProperty.call(declared, name)) return null;
  const v = resolveValue(spec, opts.self ?? null, null);
  if (!Number.isFinite(v) || v < 0) return null;
  return Math.trunc(v);
}

export function applyDrawOps(pile, hand, ops, ruleset, mapCard = (c) => c, opts = {}) {
  const max = handMaxOf(ruleset);
  let drawn = 0;
  let discarded = 0;
  let fatigue = 0;

  // 消耗型门槛的记账本：与伤害/召唤通道共用同一本账时（opts.spent），
  // 同一张牌前半段已经付过的门槛在抽牌段就不再要求「场上还够」。
  const gateCtx = { spent: opts.spent instanceof Set ? opts.spent : new Set(), handCards: opts.handCards ?? null };
  const wantFoe = opts.target === 'foe';
  for (const rawOp of ops) {
    if (!rawOp || rawOp.op !== 'draw') continue;
    if ((rawOp.to === 'foe') !== wantFoe) continue;
    // 动态费用/动态张数都在这一刻物化（见 costEqOf / countOf）：认不出就整条 op 不结算。
    const dynCost = costEqOf(rawOp, ruleset, opts);
    if (dynCost === null) continue;
    const dynCount = countOf(rawOp, ruleset, opts);
    if (dynCount === null) continue;
    // X=0（连击 0）：抽 0 张。这里必须直接跳过，不能退到下面 `count || 1` 的兜底，
    // 否则「抽 0 张」会变成「白抽 1 张」。
    if (dynCount === 0) continue;
    let op = dynCost === undefined ? rawOp : { ...rawOp, costEq: dynCost };
    if (dynCount !== undefined) op = { ...op, count: dynCount };
    if (
      op.gate &&
      !gateSatisfied(op.gate, opts.self ?? null, opts.selfUnit ?? null, opts.foe ?? null, ruleset, gateCtx)
    ) {
      continue;
    }
    const raw = Number(op.count);
    const count = Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 1;
    // 带过滤键 = 定向抽牌（「抽取1张生命值为4的随从」）：从牌库里挑一张符合条件的卡。
    // 牌库里没有这样的卡时什么都不发生——既不会改成抽牌库顶，也不算疲劳
    // （疲劳是「牌库空了却还要抽」，与「没找到目标」是两件事）。
    const filtered =
      op.type != null ||
      op.tribe != null ||
      op.cls != null ||
      op.maxCost != null ||
      op.minCost != null ||
      op.costEq != null ||
      op.healthEq != null ||
      op.name != null ||
      op.distinct === true;
    // 「，使其获得【K】」只加给**这次抽到的那几张**。手牌结构来自 mapCard
    // （mock 传 toHandCard），它的 keywords 直接引用了卡库数组——就地 push 会
    // 改到卡库本身，同一张卡的后续抽牌、以及对手的同名牌都会跟着带关键词。
    // 所以复制一份再追加。
    const intoHand = (rawCard) => {
      let card = mapCard(rawCard);
      const costDelta = Number(op.costDelta);
      if (Number.isFinite(costDelta) && costDelta !== 0) {
        card = { ...card, cost: Math.max(0, (Number(card.cost) || 0) + Math.trunc(costDelta)) };
      }
      const kws = Array.isArray(card?.keywords) ? card.keywords : null;
      if (!op.handKeyword || !kws || kws.includes(op.handKeyword)) {
        hand.push(card);
        return;
      }
      hand.push({ ...card, keywords: [...kws, op.handKeyword] });
    };
    // 「抽取所有『X』」：取走牌库里所有匹配项，不再受 count 限制。
    // 手牌上限照常：满了就**停**（break），不能继续把剩下的同名卡抽出来弃掉——
    // 那样一次超进化会把牌库里的同名牌全烧成弃牌，收益为零还白毁牌库。
    if (op.all === true && filtered) {
      for (;;) {
        if (!pile || pile.length === 0) break;
        if (hand.length >= max) break;
        const at = pile.findIndex((c) => drawMatches(c, op));
        if (at < 0) break;
        const [hit] = pile.splice(at, 1);
        intoHand(hit);
        drawn += 1;
      }
      continue;
    }
    // distinct：同一张卡只许出现一次（「抽取2种费用为1的法术」）。
    const seen = new Set();
    for (let i = 0; i < count; i += 1) {
      if (!pile || pile.length === 0) {
        fatigue += 1;
        continue;
      }
      if (filtered) {
        const at = pile.findIndex(
          (c) => drawMatches(c, op) && !(op.distinct === true && seen.has(String(c.name))),
        );
        if (at < 0) break;
        const [hit] = pile.splice(at, 1);
        if (op.distinct === true) seen.add(String(hit.name));
        if (hand.length >= max) {
          discarded += 1;
          continue;
        }
        intoHand(hit);
        drawn += 1;
        continue;
      }
      const raw2 = pile.shift();
      if (hand.length >= max) {
        // 手牌上限：抽到时即弃，不进手也不进墓地（与回合开始抽牌同一规则）。
        discarded += 1;
        continue;
      }
      intoHand(raw2);
      drawn += 1;
    }
  }
  return { drawn, discarded, fatigue };
}

/**
 * 浅模拟用的纯计数出口。看不到牌库内容，因此只推算数量，不落卡。
 *
 * deckCount 缺失时（旧 fixture / 未投影的对手）按「牌库无限」处理：
 * 假定牌库空会让每次效果抽牌都被算成疲劳伤害，浅模拟的血量会凭空暴跌，
 * 那种偏差比「少算一次疲劳」危险得多。
 */
export function simulateDrawCounts(deckCount, handCount, ops, ruleset, opts = {}) {
  const max = handMaxOf(ruleset);
  const deck =
    deckCount == null || !Number.isFinite(Number(deckCount)) ? Number.POSITIVE_INFINITY : Number(deckCount);
  return countDraws(deck === Number.POSITIVE_INFINITY ? 9999 : deck, handCount, ops, max, ruleset, opts);
}

/** 疲劳累计伤害：第 k 次失败抽牌造成 k 点，返回这 k 次的总伤害。 */
export function fatigueDamageSum(fromCount, times) {
  const start = Math.max(0, Math.trunc(Number(fromCount) || 0));
  const n = Math.max(0, Math.trunc(Number(times) || 0));
  let total = 0;
  for (let i = 1; i <= n; i += 1) total += start + i;
  return total;
}
