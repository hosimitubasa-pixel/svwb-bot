// 动态数值：随计数器变化的费用与攻防。
//
// 为什么需要它：卡牌数值不是静态的。「屠戮破魔虫」的攻击力等于本回合已打出的
// 卡牌数（连击），带【魔力增幅时】的卡则随已使用法术数不断降费。斩杀计算若一律
// 用卡面静态数值，会系统性低估伤害——这正是「漏杀」假阳性的来源：
// 明明当回合能打死，计算却认为打不死。
//
// 引擎无关性（不变量 I1/I5）：本文件不认任何具体计数器名（combo / spellboost
// 在这里只是数据里的字符串），也不认任何具体卡牌。计数器表由 ruleset 声明，
// 单卡效果由卡牌数据声明，这里只做「读声明 → 算数值」。
//
// ⚠️ 已知边界：这里只处理「数值修正」。入场曲的其它效果（造成伤害、召唤、抽卡）
//    一律不结算——那些需要真实引擎。本文件的产物是「斩杀计算能用对数字」，
//    不是「模拟了对局」。

import { effectsOf } from './effects.js';
import { SUPER_EVOLVE_IMMUNE } from './states.js';

/**
 * 算出一个数值来源说明的当前值。说明本身是数据，不是代码：
 *   { fixed: 2 }                            定值
 *   { counter: 'combo' }                    计数器当前值
 *   { counter: 'spellboost', times: -1 }    计数器 × 系数（负数为减费）
 *   { counter: 'combo', max: 10 }           计数器带上限
 *   { counter: 'spellboost', from: 'card' } 读**本卡自己**的计数器
 *
 * 「计数器在哪」由 from 声明，不由计数器名推断：
 *   - 缺省（from 不是 'card'）：读玩家的 player.counters —— 连击、协作、墓地这类
 *     整局/整回合的公共计数都在这里。
 *   - from:'card'：读 owner（即这份 spec 所属的那张手牌卡/场上单位）的
 *     card.counters —— 【魔力增幅】是每张卡各自的计数，同名卡在手里也各计各的。
 *   本文件不认任何具体计数器名（不变量 I1），所以绝不能用 `if (counter === 'spellboost')`
 *   这种写法代替 from。
 *
 * 无法识别的形状一律返回 0 —— 不认识的声明不该悄悄改变数值。
 * 宁可少算，也不能凭空算出一个数：前者是保守，后者会让斩杀判定失真。
 *
 * @param {object} spec 数值来源说明
 * @param {import('./types.js').PlayerState} player 计数器持有者（通常是自己）
 * @param {object} [owner] 这份 spec 所属的卡/单位，仅 from:'card' 时用到
 */
export function resolveValue(spec, player, owner = null) {
  if (spec == null) return 0;
  if (typeof spec === 'number') return Number.isFinite(spec) ? spec : 0;
  if (typeof spec.fixed === 'number') return spec.fixed;
  if (typeof spec.counter !== 'string') return 0;

  const holder = spec.from === 'card' ? owner : player;
  const raw = holder?.counters?.[spec.counter];
  if (!Number.isFinite(raw)) return 0;

  let v = raw * (spec.times ?? 1);
  if (typeof spec.max === 'number') v = Math.min(v, spec.max);
  if (typeof spec.min === 'number') v = Math.max(v, spec.min);
  return v;
}

/**
 * 把一组数值来源求和。非数组一律当空。
 *
 * owner 原样透传给 resolveValue：只有 spec 里写了 from:'card' 的项会用到它，
 * 其余项照旧读 player 的计数器。
 */
function sumOf(specs, player, owner = null) {
  if (!Array.isArray(specs)) return 0;
  return specs.reduce((s, x) => s + resolveValue(x, player, owner), 0);
}

/**
 * 卡牌的当前有效费用。
 *
 * 费用下限为 0：减费可以减到 0，但不会变成负数（负数会反过来产生资源）。
 *
 * @param {import('./types.js').HandCard} card
 * @param {import('./types.js').PlayerState} me
 * @param {object} ruleset
 * @returns {number}
 */
export function effectiveCost(card, me, ruleset) {
  if (!card) return Infinity;
  const base = card.cost ?? 0;
  const mods = effectsOf(card)?.cost;
  if (!mods) return base;
  // ruleset 参数保留：将来若需要「费用不能低于某值」这类规则，由它声明。
  void ruleset;
  return Math.max(0, base + sumOf(mods, me, card));
}

/**
 * 这张牌打出时是否触发【爆能强化_N】。
 *
 * 判定依据是**剩余 PP**（`resource`），不是卡的费用：规则写的是「自己的能量点为 N
 * 或以上时」，与卡面费用无关。而且触发是**强制**的——PP 够就必须付 N，
 * 玩家没有「这次不强化」的选项，所以这不需要动作维度。
 *
 * @param {import('./types.js').HandCard} card
 * @param {import('./types.js').PlayerState} me
 * @returns {boolean}
 */
/**
 * 返回这张牌在当前 PP 下实际触发的【爆能强化_N】费用；未触发返回 0。
 * 同时兼容单档 `effects.enhance` 与多档 `effects.enhances`（如惨烈的剑王 7/8 费两档）。
 */
export function activeEnhanceCost(card, me) {
  const eff = effectsOf(card);
  const pp = Number(me?.resource ?? 0);
  if (Array.isArray(eff?.enhances) && eff.enhances.length > 0) {
    let best = 0;
    for (const e of eff.enhances) {
      const c = Number(e?.cost);
      if (Number.isFinite(c) && c > 0 && pp >= c && c > best) best = c;
    }
    return best;
  }
  const cost = Number(eff?.enhance?.cost);
  if (!Number.isFinite(cost) || cost <= 0) return 0;
  return pp >= cost ? cost : 0;
}

export function usesEnhance(card, me) {
  return activeEnhanceCost(card, me) > 0;
}

/**
 * 打出这张牌实际要付的 PP。
 *
 * 平时等于 effectiveCost；触发爆能强化时改为付 N（减费不能把强化费减掉，
 * 强化费本身就是这次打出的费用）。
 *
 * @param {import('./types.js').HandCard} card
 * @param {import('./types.js').PlayerState} me
 * @param {object} ruleset
 * @returns {number}
 */
export function playCost(card, me, ruleset) {
  const ec = activeEnhanceCost(card, me);
  if (ec > 0) return ec;
  return effectiveCost(card, me, ruleset);
}

/**
 * 这张牌的全部**打出模式**：普通 / 【激奏_N】/【结晶_N】。
 *
 * 与【爆能强化】的关键区别就在这里：爆能强化是**强制**的（PP 够就必须付，
 * 玩家没有「这次不强化」的选项，见 usesEnhance），所以它不是动作维度；
 * 而激奏/结晶是玩家**主动选择**的另一种用法——同一张手牌，「普通打出」与
 * 「激奏打出」是两个互斥的合法动作，费用、卡牌类型、结算内容全都不同。
 * 不枚举它们，评分器就永远看不到这条路，等于替玩家把牌废在手里。
 *
 * 三种模式的差别：
 *   normal       付 playCost（含爆能强化），按卡面类型落场
 *   accelerate   付 accelerate.cost，**当法术结算**：本体不进场，只结算 accelerate.onPlay
 *   crystallize  付 crystallize.cost，**当护符落场**：吟唱倒计数 + 谢幕曲 + 可选【启动】
 *
 * 返回的顺序固定为 normal 在前，让动作编号在旧卡上保持不变。
 *
 * @param {import('./types.js').HandCard} card
 * @param {import('./types.js').PlayerState} me
 * @param {object} ruleset
 * @returns {{mode: string, cost: number, cardType: string}[]}
 */
export function playModesOf(card, me, ruleset) {
  const eff = effectsOf(card);
  const out = [{ mode: 'normal', cost: playCost(card, me, ruleset), cardType: card?.type }];
  const acc = eff?.accelerate;
  if (acc && Number.isFinite(Number(acc.cost))) {
    out.push({ mode: 'accelerate', cost: Number(acc.cost), cardType: 'spell' });
  }
  const cry = eff?.crystallize;
  if (cry && Number.isFinite(Number(cry.cost))) {
    out.push({ mode: 'crystallize', cost: Number(cry.cost), cardType: 'amulet' });
  }
  return out;
}

/**
 * 把「打出模式」折成**这一次实际生效的卡**：类型与 effects 都换成该模式的定义。
 *
 * 两个引擎必须共用这一个函数。各写一套的后果不是报错，而是静默分叉——
 * 合法性判定按激奏算、真实结算按普通打出算，评分依据与对局结果对不上账，
 * 而且两边都「跑得通」，没有任何红灯。
 *
 * 结晶护符的效果是**通用定义**（crystallize.amulet）：引擎不特判「召唤本体」。
 * 现在这 5 张恰好都是召唤本体，但那是数据的选择，不是机制的形状——
 * 将来出现「结晶成护符、谢幕曲抽牌」的卡，这里一行都不用改。
 *
 * @param {import('./types.js').HandCard} card
 * @param {string|undefined} mode  playModesOf 返回的 mode
 * @returns {import('./types.js').HandCard}
 */
export function playAsCard(card, mode) {
  if (mode == null || mode === 'normal') return card;
  const eff = effectsOf(card);
  if (mode === 'accelerate') {
    const acc = eff?.accelerate;
    if (!acc) return card;
    // 当法术：本体不进场，只把激奏段当作入场曲来结算。
    return { ...card, type: 'spell', effects: { onPlay: acc.onPlay ?? {} } };
  }
  if (mode === 'crystallize') {
    const cry = eff?.crystallize;
    if (!cry) return card;
    // 当护符：effects 整体换成护符定义（countdown / lastWords / activate 都在里面）。
    return { ...card, type: 'amulet', effects: cry.amulet ?? {} };
  }
  return card;
}

/**
 * 攻击力/血量的字段名在两层数据里不同：卡库原始卡用 atk/life，
 * 手牌卡（HandCard）用 attack/health。这里两种都认。
 *
 * ⚠️ 只认一种会让「基础数值」静默变成 0——破魔虫基础攻击力本来就是 0，
 *    所以这个错在它身上看不出来，换一张基础数值非零的卡就全错了。
 */
const atkOf = (c) => c?.attack ?? c?.atk ?? 0;
const hpOf = (c) => c?.health ?? c?.life ?? 0;

/**
 * 这张卡落场后的单位数值。
 *
 * 入场曲类修正在这里一次性结算，与真实引擎一致——结算完攻击力就固定了，
 * 之后每次攻击都不必重算。所以这里返回的是终值，不是增量。
 *
 * @returns {{attack: number, health: number}}
 */
/**
 * 卡面变量 X 的当前值（「X起始为0，【魔力增幅时】使本卡牌的X+1」）。
 *
 * 声明写在卡牌数据的 effects.x 里，形如 `{ base: 0, per: { counter, times, from } }`——
 * 与费用修正同一套 spec 语言，引擎不认任何具体计数器名（不变量 I1）。
 *
 * 为什么要单独物化：X 只在**这张卡自己**的计数器上有意义，而打出去以后手里就没有它了
 * （见 core/damage.js 的 evalAmount 注释）。所以入场时把值定格到单位上，结算期读那个数。
 * 不写在 makeUnit 里各算一遍：浅模拟与真对局必须同一个口径，否则评分依据会和对局漂移。
 */
export function cardXValue(card, me) {
  const x = effectsOf(card)?.x;
  if (!x || typeof x !== 'object') return 0;
  const base = Number(x.base) || 0;
  const per = Array.isArray(x.per) ? x.per : x.per && typeof x.per === 'object' ? [x.per] : [];
  return base + sumOf(per, me, card);
}

export function projectUnit(card, me) {
  const onPlay = effectsOf(card)?.onPlay ?? {};
  return {
    attack: atkOf(card) + sumOf(onPlay.atk, me, card),
    health: hpOf(card) + sumOf(onPlay.hp, me, card),
    x: cardXValue(card, me),
  };
}

/**
 * 场上单位的当前攻击力。
 *
 * 与 projectUnit 的区别：projectUnit 管「还没落场的卡」，这里管「已经在场上的单位」。
 * 用于光环型修正（如「自己的其它从者 +1 攻击」）——这类修正随场面变化，
 * 不能像入场曲那样一次性结算掉。
 *
 * ⚠️ 目前仍无人消费：提取器已能识别光环句式（见 extract-effects.js 的「光环_随从入场涨身材」），
 *    但 mock 引擎在 makeUnit 时不查询场上的光环源，所以光环实际还没生效。保留接口是为了让
 *    落点明确——要让光环真正生效，该改的是 makeUnit，不是这里。
 */
export function effectiveAttack(unit, me) {
  const mods = effectsOf(unit)?.attack;
  if (!mods) return atkOf(unit);
  return Math.max(0, atkOf(unit) + sumOf(mods, me, unit));
}

/**
 * 按 ruleset 的声明累加计数器。
 *
 * ⚠️ 必须在效果结算**之后**调用：连击的定义是「本回合此前已打出的卡牌数」，
 *    先累加会让每张牌都把自己算进去，凭空多出 1 点攻击力。
 *
 * 浅模拟（core/legality.js）与真对局引擎（adapter/mock-game.js）都调这一个函数。
 * 两处各写一套的话，候选评分依据的模拟就会和真实对局算得不一样，
 * 而且这种偏差不会报错，只会让决策悄悄偏掉。
 */

/**
 * ruleset.counters 的派生表缓存。
 *
 * 声明式表本身不可变，而 bumpCounters 每次动作、resetTurnCounters 每个回合结束都要
 * 把它整个 Object.entries 一遍——枚举+数组分配是纯浪费。按 ruleset 引用缓存一次。
 */
const COUNTER_INC_CACHE = new WeakMap();
const COUNTER_TURN_CACHE = new WeakMap();

/** actionType → [[计数器名, inc 声明], ...]，只含声明了 inc 的计数器。 */
function incTable(ruleset) {
  if (!ruleset || typeof ruleset !== 'object') return null;
  let t = COUNTER_INC_CACHE.get(ruleset);
  if (t) return t;
  t = new Map();
  for (const [name, meta] of Object.entries(ruleset.counters ?? {})) {
    const inc = meta?.inc;
    if (!inc || !inc.on) continue;
    const list = t.get(inc.on) ?? [];
    list.push([name, inc]);
    t.set(inc.on, list);
  }
  COUNTER_INC_CACHE.set(ruleset, t);
  return t;
}

/** 回合结束要清零的计数器名（scope === 'turn'）。 */
function turnCounterNames(ruleset) {
  if (!ruleset || typeof ruleset !== 'object') return null;
  let names = COUNTER_TURN_CACHE.get(ruleset);
  if (names) return names;
  names = [];
  for (const [name, meta] of Object.entries(ruleset.counters ?? {})) {
    if (meta?.scope === 'turn') names.push(name);
  }
  COUNTER_TURN_CACHE.set(ruleset, names);
  return names;
}

export function bumpCounters(player, actionType, card, ruleset) {
  if (!player) return;
  player.counters ??= {};
  const table = incTable(ruleset);
  for (const [name, inc] of table?.get(actionType) ?? []) {
    if (inc.cardType && card?.type !== inc.cardType) continue;
    // inc.to === 'hand'：计数不落在玩家身上，而是落到手牌里**每张带该计数器的卡**
    // 各自的 counters 上（【魔力增幅】就是这样：每张卡各记各的账）。
    if (inc.to === 'hand') {
      bumpHandCounters(player, name);
      continue;
    }
    player.counters[name] = (player.counters[name] ?? 0) + 1;
  }
  // 「本次对战中进入战场的自己的其他『X』的张数」（gate src:'enterByName'）需要一个
  // 按**卡名**分开的计数，这不在 ruleset.counters 的声明式表里，所以在这里单独累加。
  // 只算从手牌打出的从者；召唤到场的不计——漏算，不会凭空放大身材。
  //
  // 注意与【协作】的区别：协作数的是「登场」这件事，所以走 UNIT_ENTER（召唤也算）；
  // 这里的 enter:卡名 数的是「从手牌打出这张卡」，两者的口径本就不同。
  if (actionType === 'PLAY_CARD' && card?.type === 'follower' && card.name) {
    addCounter(player, `enter:${card.name}`, 1);
  }
  // 「本次对战中进入战场的自己的『X』·随从的种类」（gate src:'enterTribeDistinct'）：
  // 与上面 enter:卡名 有三处不同——口径是「进入战场」（召唤也算，所以挂在 UNIT_ENTER
  // 而不是 PLAY_CARD）、数的是**种类**（按名字去重，同一张进两次仍算 1 种）、
  // 并且要留下种族以便按『创造物』这类限定筛。
  // 所以另开一份 enterLog（名字 → 种族数组），不动 enter:名 的既有语义。
  if (actionType === 'UNIT_ENTER' && card?.name) {
    player.enterLog ??= {};
    if (!player.enterLog[card.name]) {
      // 种族抄一份：召唤出来的单位可能被后续效果改掉 tribe，
      // 记入场那一刻的种族才符合「进入战场的『X』·随从」。
      player.enterLog[card.name] = Array.isArray(card.tribe) ? [...card.tribe] : [];
    }
  }
  // 「本次对战中自己使用的卡牌的原始费用包含 1 到 8 所有数值」（断绝的轮回·泽勒尔
  // 的瞬念召唤条件）数的**不是次数，而是费用取值的覆盖情况**，所以存位掩码：
  // 第 N 位 = 本局用过原始费用 N 的卡。不能用 +1 计数——用两张 3 费卡不等于用了 2 费卡。
  //
  // 必须读原始费用。减费后的当前费用会让「原始费用 1~8」凭空补齐，那是误算；
  // 卡面写的就是「原始费用」，所以这里也只认卡面费用（手牌卡若带 originalCost 优先用它，
  // 与 makeUnit / ownUnitCost gate 同一口径）。
  if (actionType === 'PLAY_CARD' && card) {
    const raw = Number(card.originalCost ?? card.cost);
    if (Number.isInteger(raw) && raw >= 0 && raw <= 30) {
      player.counters.costUsed = (player.counters.costUsed ?? 0) | (1 << raw);
    }
  }
}

/**
 * 这张卡的效果里是否出现了某个计数器（决定它是否享受该计数器的加成）。
 *
 * 判定方式是递归扫卡牌数据里的 spec，而不是看卡名白名单：一张卡只要在费用/攻防/
 * 伤害/X 里写了 `{counter:'X'}`，它就是「带【X】字段的卡」。这样卡库新增卡、
 * 或提取器修正字段后，手牌计数自动跟上，core 不必认识任何一张卡。
 *
 * 结果按卡对象缓存：手牌卡每次打出一张法术都要被判一次，而 effects 对象是
 * 卡库定义的共享引用，缓存命中率接近 100%。卡牌定义不可变，无需失效。
 */
const CARD_COUNTER_CACHE = new WeakMap();
export function cardCounterNames(card) {
  if (!card || typeof card !== 'object') return null;
  const cached = CARD_COUNTER_CACHE.get(card);
  if (cached !== undefined) return cached;
  const found = new Set();
  const seen = new Set();
  const walk = (v) => {
    if (!v || typeof v !== 'object' || seen.has(v)) return;
    seen.add(v);
    if (typeof v.counter === 'string' && v.counter) found.add(v.counter);
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    for (const k of Object.keys(v)) walk(v[k]);
  };
  walk(effectsOf(card));
  CARD_COUNTER_CACHE.set(card, found);
  return found;
}

/**
 * 给手牌里每张「带该计数器」的卡各自加 amount 次。
 *
 * 这是【魔力增幅】的唯一写入通道：
 *   - 打出一张法术 → bumpCounters 的 inc.to==='hand' 分支走这里（amount=1）；
 *   - 「使自己的所有手牌发动N次魔力增幅」→ damage.js 的 counter op 走这里（amount=N）。
 *
 * 不带的卡不受影响；同一张同名卡在手里有多张时，每张各自 +amount（它们各是独立实体）。
 */
export function bumpHandCounters(player, name, amount = 1) {
  if (!player || !name) return;
  if (!Number.isFinite(amount) || amount === 0) return;
  for (const h of player.hand ?? []) {
    const names = cardCounterNames(h);
    if (!names || !names.has(name)) continue;
    h.counters ??= {};
    h.counters[name] = (h.counters[name] ?? 0) + amount;
  }
}

/**
 * 计数器是否需要在回合结束时重置。
 * 作用域由 ruleset 声明，core 不硬编码哪个计数器是每回合的。
 */
/**
 * 卡牌效果直接给某个计数器加值（不是「某事件发生」的声明式累加）。
 * 例：「【谢幕曲】使自己的所有手牌发动1次魔力增幅」→ spellboost +1。
 *
 * 仍然不硬编码计数器名：名字由 op 带进来，ruleset 只负责声明范围与重置策略。
 */
export function addCounter(player, name, amount) {
  if (!player || !name) return;
  if (!Number.isFinite(amount) || amount === 0) return;
  player.counters ??= {};
  player.counters[name] = (player.counters[name] ?? 0) + amount;
}

// ─────────────── 土之印：护符堆叠资源 ───────────────
// 规则裁定（用户 2026-02 定案）：土之印**堆叠在护符上**，不是场外的池子。
// 一张带「土之印」关键词的护符自带 stack，stack ≥ 1 时只占**一个**场地格；
// 「使自己的战场上的土之印+4」就是把某一张已有的土之印护符的 stack 加 4，
// 而不是多铺 4 张护符。土之秘术_N 从 stack 里扣，扣到 0 则该护符离场。
//
// 为什么放在 core 而不是各适配器：legality 的浅模拟与 mock-game 的真对局必须算出
// 同一个数字，否则候选评分与真实结算会静默分叉（协作计数就是前车之鉴）。
//
// 「土之印」这个**关键词名**不硬编码在 core：它由 ruleset.counters 里的声明给出
// （见 svwb.json 的 earthRite.keyword），gate 里也自带一份 keyword 以便 gatePasses
// 无 ruleset 也能判。

/** 规则集声明的土之印关键词名；没声明就返回 null（该机制整体不激活）。 */
export function earthSigilKeyword(ruleset) {
  const kw = ruleset?.counters?.earthRite?.keyword;
  return typeof kw === 'string' && kw ? kw : null;
}

/** 这个单位是不是承载土之印的护符。 */
export function unitHasEarthSigil(unit, keyword) {
  if (!unit || !keyword) return false;
  if (unit.cardType !== 'amulet') return false;
  return Array.isArray(unit.keywords) && unit.keywords.includes(keyword);
}

/**
 * 场面上的土之印总量（所有土之印护符的 stack 之和）。
 * 这是【土之秘术_N】的判据来源。
 */
export function earthSigilTotal(player, keyword) {
  const kw = keyword ?? null;
  if (!kw) return 0;
  const amulets = Array.isArray(player?.amulets) ? player.amulets : [];
  let total = 0;
  for (const u of amulets) {
    if (!unitHasEarthSigil(u, kw)) continue;
    total += Math.max(0, Number(u?.stack) || 0);
  }
  return total;
}

/**
 * 护符入场时补上初始堆叠。
 *
 * 真实规则里「【土之印】」标记本身意味着这张护符带着 1 个土之印，
 * 所以入场即 stack=1。非土之印护符不写这个字段（undefined ⇒ 不计入总量）。
 */
export function initEarthSigil(unit, ruleset) {
  const kw = earthSigilKeyword(ruleset);
  if (!unit || !kw) return unit;
  if (!unitHasEarthSigil(unit, kw)) return unit;
  if (!Number.isFinite(Number(unit.stack)) || Number(unit.stack) <= 0) unit.stack = 1;
  return unit;
}

/**
 * 生成一张土之印护符——「土之印+N」在**场上没有载体**时的产物。
 *
 * 模板来自 `ruleset.counters.earthRite.sigil`（现在是大地之魔片 90031210）。
 * 没声明模板就返回 null，回退到旧的「空操作」方向——core 不硬编码卡 id。
 *
 * 为什么字段要造得跟 `makeUnit` 对齐：护符不是随从、不攻击不进化，本来用不到
 * 全部字段；但后续路径（`effectsOf` 按 cardId 查登记表拿【启动】/谢幕曲、
 * 场面投影读 name、毁坏流程读 countdown）都假定单位长得像 makeUnit 的产物。
 * 少了 uid 会让 forkForSim 的深拷贝在两个护符间串味，少了 cardType 会让
 * `unitHasEarthSigil` 直接判它不是土印。
 */
function makeSigilAmulet(player, stack, keyword, ruleset) {
  const cfg = ruleset?.counters?.earthRite?.sigil;
  const cardId = typeof cfg?.cardId === 'string' && cfg.cardId ? cfg.cardId : null;
  if (!cardId) return null;
  // 场地格：随从与护符共享（与 mock-game.js 的 cap 判定同源）。
  const cap = Number(ruleset?.boardMax ?? ruleset?.board?.max ?? 5) || 5;
  const board = Array.isArray(player?.board) ? player.board : [];
  const amulets = Array.isArray(player?.amulets) ? player.amulets : [];
  if (board.length + amulets.length >= cap) return null;
  const keywords = Array.isArray(cfg?.keywords) && cfg.keywords.length ? [...cfg.keywords] : [];
  if (keyword && !keywords.includes(keyword)) keywords.unshift(keyword);
  // uid 必须是确定性的（rollout / 浅模拟要求同一局面复现同一 uid），
  // 同时不能和场上已有的撞车——撞了深拷贝会认为它们是同一个单位。
  const used = new Set(amulets.map((a) => a?.uid));
  let n = amulets.length;
  while (used.has(`sigil-${n}`)) n += 1;
  const cost = Number(cfg?.cost) || 0;
  return {
    uid: `sigil-${n}`,
    cardId,
    name: typeof cfg?.name === 'string' && cfg.name ? cfg.name : cardId,
    originalCost: cost,
    cost,
    attack: 0,
    health: 0,
    maxHealth: 0,
    x: 0,
    canAttack: false,
    hasAttackedThisTurn: false,
    summonedThisTurn: false,
    attacksPerTurn: 1,
    attacksLeft: 0,
    grants: [],
    keywords,
    evolved: false,
    cardType: 'amulet',
    stack,
  };
}

/**
 * 【证据】的关键词。
 *
 * 与【土之印】不同，证据的堆叠规则没有 ruleset 配置位（土之印读
 * `ruleset.counters.earthRite.keyword`），只能按关键词识别。这条关键词本身就是规则的
 * 代名词：证据护符彼此等价，合计只占**一个**栏位，层数记在 `stack` 上。
 */
export const EVIDENCE_KEYWORD = '证据';

/** 场上的单位是不是【证据】护符。 */
export function isEvidenceAmulet(unit) {
  if (!unit) return false;
  // cardType 缺省时按护符处理：`player.amulets` 里的条目本来就是护符，而解析进来的
  // 局面快照可能没写这个字段（Rust 侧 `Unit::from_json` 对 amulets 数组的默认类型
  // 就是 Amulet）——两引擎必须同一口径，否则「满场合并 / 层数累加」会在这类局面上分叉。
  if (unit.cardType != null && unit.cardType !== 'amulet') return false;
  const tr = unit.tribe;
  if (Array.isArray(tr) && tr.some((t) => String(t ?? '') === EVIDENCE_KEYWORD)) return true;
  return Array.isArray(unit.keywords) && unit.keywords.some((k) => String(k ?? '') === EVIDENCE_KEYWORD);
}

/**
 * 待入场的卡是不是【证据】护符。
 *
 * 入场前还造不出单位（手牌 / 静态卡 / 召唤 op 三条入口都只有卡面字段），所以这里直接
 * 从 tribe / keywords 判。`cardType` 缺省时按护符处理：调用方的入口本来就只有护符通道。
 */
export function isEvidenceAmuletCard(tribe, keywords, cardType) {
  if (cardType != null && cardType !== 'amulet') return false;
  const tr = tribe;
  if (Array.isArray(tr) && tr.some((t) => String(t ?? '') === EVIDENCE_KEYWORD)) return true;
  return Array.isArray(keywords) && keywords.some((k) => String(k ?? '') === EVIDENCE_KEYWORD);
}

/**
 * 己方护符区是否已有可承接的【证据】栏位（未破坏、未过期）。
 *
 * 满场判定要用它：证据护符入场是**合并进已有栏位**、不占新格，所以场上已有证据时
 * 即便 `board.length + amulets.length >= boardMax` 也必须放行。
 */
export function hasEvidenceAmuletSlot(player) {
  const amulets = Array.isArray(player?.amulets) ? player.amulets : [];
  return amulets.some((a) => a && a.destroyed !== true && !a.expired && isEvidenceAmulet(a));
}

/** 可堆叠护符（土之印 / 证据）入场时的 stack 初始化。 */
export function initStackableAmulet(unit, ruleset) {
  initEarthSigil(unit, ruleset);
  if (!isEvidenceAmulet(unit)) return unit;
  if (!Number.isFinite(Number(unit.stack)) || Number(unit.stack) <= 0) unit.stack = 1;
  return unit;
}

/**
 * 把护符放进己方护符区，同类堆叠护符只占一个栏位。
 *
 * 行为按 90001210 / 11003210 的官方裁定：
 * - 场上没有证据栏位：追加新栏位（stack 由 `initStackableAmulet` 初始化）。
 * - 场上已有证据且**同名**：stack 累加，并把 `hasActivatedThisTurn` 重置为 false
 *   ——重新叠上去的证据是一份新证据，本回合的【启动】锁随之解开。
 * - 场上已有证据但**异名**：新卡接管该栏位（层数累加），旧卡离场。旧卡带【消失时】
 *   能力的会发动（裁定：「自己的战场上有『理想国·涅格尔赫亚』时使用『神域的物证』，
 *   消失时会发动」），所以旧卡以 `vanished = true` 通过 `replaced` 返回给调用方。
 *
 * @returns {{index:number, unit:object, merged:boolean, replaced:object|null}}
 */
export function placeAmuletWithStacking(player, unit, ruleset) {
  initStackableAmulet(unit, ruleset);
  if (!Array.isArray(player.amulets)) player.amulets = [];
  const amulets = player.amulets;
  if (isEvidenceAmulet(unit)) {
    const addLayers = Math.max(1, Number(unit.stack) || 1);
    const idx = amulets.findIndex(
      (a) => a && a.destroyed !== true && !a.expired && isEvidenceAmulet(a),
    );
    if (idx >= 0) {
      const slot = amulets[idx];
      const prev = Math.max(1, Number(slot.stack) || 1);
      let replaced = null;
      if (String(slot.cardId) !== String(unit.cardId)) {
        replaced = { ...slot, vanished: true, destroyed: true };
        // 新卡接管栏位（含 uid）：调用方持有的新 uid 才能解析到这张卡，
        // 旧 uid 指向的那张牌已经离场。整对象覆盖（而不是 Object.assign）是为了别把
        // 旧卡的 effects / countdown / expire 之类残留字段留在新卡上——Rust 侧这里是
        // `*slot = unit` 的整槽替换，两边必须同一口径。
        for (const k of Object.keys(slot)) delete slot[k];
        Object.assign(slot, unit);
      }
      slot.stack = prev + addLayers;
      slot.hasActivatedThisTurn = false;
      return { index: idx, unit: slot, merged: true, replaced };
    }
  }
  amulets.push(unit);
  return { index: amulets.length - 1, unit, merged: false, replaced: null };
}

/**
 * 「使自己的战场上的土之印+N」。
 *
 * 承载者优先级：有堆叠的土之印护符 → 堆叠被扣到 0 的土之印护符 → **生成一张新的**。
 * 加 stack 而不是多铺 N 张，因为裁定是「堆叠不占额外场地」。
 *
 * **场上没有土之印护符时生成一张土之印护符（stack=N）——用户裁定。**
 * 这里曾经写成空操作（「没有承载者就没有土之印可加」，方向取漏算以免场地格虚高），
 * 那是错的：它让「土之印+N」这条能力在空场时整条失效。实测后果是 deck 63 的
 * 『暴食的零嘴』t2 打出去 2 费零效果（模式1 加 0、模式2 又缺 2 枚可消耗），
 * 而这套牌全场只有 3 张『魔女的炼金炉』能提供第一个载体 ⇒ 起手摸不到就整条土之印轴瘫掉。
 *
 * @returns {{added:number, stack:number|null, created:object|null}}
 *   added=实际加了多少（可能为 0：模板未声明或场地满）；created=新生成的护符
 */
export function addEarthSigil(player, delta, keyword, ruleset) {
  const out = { added: 0, stack: null, created: null };
  const kw = keyword ?? null;
  const amount = Number(delta);
  if (!kw || !Number.isFinite(amount) || amount === 0) return out;
  if (!player) return out;
  if (!Array.isArray(player.amulets)) player.amulets = [];
  const amulets = player.amulets;
  const target = amulets.find((u) => unitHasEarthSigil(u, kw) && (Number(u.stack) || 0) > 0)
    ?? amulets.find((u) => unitHasEarthSigil(u, kw));
  if (target) {
    const prev = Number(target.stack) || 0;
    const next = Math.max(0, prev + amount);
    out.added = next - prev;
    target.stack = next;
    out.stack = next;
    return out;
  }
  const created = makeSigilAmulet(player, amount, kw, ruleset);
  if (!created) return out;
  amulets.push(created);
  out.added = amount;
  out.stack = amount;
  out.created = created;
  return out;
}

/**
 * 【土之秘术_N】的消耗。
 *
 * 不足 N 时**整句不发动**（用户裁定），由调用方按 ok=false 跳过该段全部 op。
 * 扣到 0 的护符从场面移除，记进 broken 让调用方去走破坏流程（谢幕曲/计数）。
 *
 * @returns {{ok:boolean, broken:Array, total:number}}
 */
export function consumeEarthSigil(player, need, keyword) {
  const kw = keyword ?? null;
  const want = Number(need);
  const amulets = Array.isArray(player?.amulets) ? player.amulets : [];
  const result = { ok: false, broken: [], total: 0 };
  if (!kw || !Number.isFinite(want) || want < 0) return result;
  const sigils = amulets.filter((u) => unitHasEarthSigil(u, kw));
  result.total = sigils.reduce((s, u) => s + Math.max(0, Number(u.stack) || 0), 0);
  if (result.total < want) return result;
  let left = want;
  for (const u of sigils) {
    if (left <= 0) break;
    const have = Math.max(0, Number(u.stack) || 0);
    const take = Math.min(left, have);
    if (take <= 0) continue;
    u.stack = have - take;
    left -= take;
    if (u.stack <= 0) result.broken.push(u);
  }
  if (result.broken.length) {
    player.amulets = amulets.filter((u) => !result.broken.includes(u));
  }
  result.ok = true;
  // 「自己发动【土之秘术】时，使本卡牌的费用-1」（10731310 召唤仆从 / 10733310 饕餮魔咒）
  // 需要一个「这一批结算里土之秘术发动了几次」的事实。core 不认识手牌被动，只把次数
  // 记在玩家身上，由 adapter 在动作收口处比对差值——否则十几个结算入口要各加一遍。
  // 只记**真的付了秘术**的那些：want 为 0 的写法等于没发动。
  if (want > 0) player.earthRiteFired = (Number(player.earthRiteFired) || 0) + 1;
  return result;
}

/**
 * 门槛判定：这条 op 现在该不该结算。
 *
 * 卡面上的【奥义】【协作】【连击】【觉醒】等标记是**条件**，不是效果的一部分：
 * 条件不成立时效果根本不发生。提取器把门槛物化成 `{ src, key, min }` 挂在 op 上，
 * 所以这里不需要认识「奥义」是什么，只做数值比较。
 *
 * 两种取值来源：
 *   src:'counter' → player.counters[key]（见 ruleset.counters 的声明）
 *   src:'maxPp'   → player.maxResource（【觉醒】判的是能量点上限，不是计数器）
 *
 * 条件句（「若…，则…」）与门槛标记同构，都是**整条 op 发生或不发生**，所以共用
 * 这个函数。它们多出两种判据来源：
 *   src:'evolved'    → **源单位**是否已进化。判的不是玩家，所以必须传得进 selfUnit。
 *   src:'boardHas'   → 行动方自己场上有没有（超）进化后的随从。
 *
 * 形状不认识或数字缺失一律当成不成立：漏算是低估，误算会让斩杀虚高。
 * 上下文缺失（比如需要 selfUnit 却没传）同样按不成立处理，理由相同。
 */
export function gatePasses(gate, player, selfUnit = null, foe = null, ctx = null) {
  if (!gate || typeof gate !== 'object') return true; // 没有门槛就是无条件

  // 组合门槛：`all` 全部成立 / `any` 任一成立，元素是同一套 gate 形状（可再嵌套）。
  // 存在的理由只有一个——「【解放奥义】改为…」需要表达「≥10 且 <15」这种区间，
  // 单条 gate 只有下界。用 { all: [≥10, {≥15, negate}] } 写出来，判定规则不用变。
  if (Array.isArray(gate.all)) return gate.all.every((g) => gatePasses(g, player, selfUnit, foe, ctx));
  if (Array.isArray(gate.any)) return gate.any.some((g) => gatePasses(g, player, selfUnit, foe, ctx));

  const r = gateCore(gate, player, selfUnit, foe, ctx);
  // gate.negate：把结果取反，用来表达「【解放奥义】改为…」这类**互斥分支**——
  // 同一个能力在门槛不成立时走基础版、成立时走强化版，两条 op 各带一个互补的
  // gate（一条 negate、一条不 negate），结算期只有一条会落地。
  //
  // 注意这与本文件「上下文缺失一律按不成立处理」（漏算优先）的默认取向相反：
  // 取反后「缺上下文」会落到**会发动**的那一侧。所以 negate 只允许用在
  // 「两条分支必有一条生效」的互补结构上，不得当成普通的「否则」使用。
  return gate.negate === true ? !r : r;
}

function gateCore(gate, player, selfUnit, foe, ctx = null) {
  // 「若本随从为进化前 / 进化后」：判源单位。超进化也算进化后。
  if (gate.src === 'evolved') {
    if (!selfUnit) return false;
    return Boolean(selfUnit.evolved) === (gate.want !== false);
  }

  // 「若自己的战场上有(超)进化后的随从」：判行动方场面。
  // 超进化单位同样满足「进化后」——它对「有进化后的随从」条件是成立的，
  // 只是反过来不成立，所以只有 evolved:'super' 才收紧到超进化。
  if (gate.src === 'boardHas') {
    const board = Array.isArray(player?.board) ? player.board : [];
    if (gate.evolved === 'super') return board.some((u) => u?.superEvolved === true);
    return board.some((u) => Boolean(u?.evolved));
  }

  // 「若自己的主战者的生命值大于对手的主战者的生命值」：比较双方主战者，不需要数值。
  if (gate.src === 'lifeGtFoe') {
    if (!player || !foe) return false;
    return Number(player.health ?? 0) > Number(foe.health ?? 0);
  }

  // 「若自己的手牌中原始费用最大的N张卡牌的费用合计 大于 对手的手牌中原始费用最大的
  // N张卡牌的费用合计」（10502120 手持军配团扇的伟丈夫）：
  // 与 lifeGtFoe 同族（比较双方），但比较材料是**手牌正文**——side 对象只带 handCount，
  // 手牌内容在 ctx.hands 里，而 own/foe 的翻译只有 adapter 知道（core 不认
  // 'me'/'opponent'）。所以由 adapter 以 opts.handCards = { own, foe } 挂进 ctx，
  // 与 piles 走同一条通道（见 mock-game 的 handCards）。
  //
  // 拿不到双方手牌时按**不成立**处理：这是本文件默认取向（漏算优于误算）。
  // 浅模拟的合法性枚举就没有手牌投影，于是这张牌在枚举期被当成「不发动」——
  // 有意保守：宁可低估它，也不因地制宜地把它判成必然成立。
  //
  // 手牌不足 top 张时按实有张数求和（卡面「最大的N张」在张数不够时只能是全部）。
  if (gate.src === 'handTopCostSumGtFoe') {
    const hc = ctx?.handCards;
    if (!hc) return false;
    const top = Number(gate.top ?? 3);
    if (!Number.isFinite(top) || top < 1) return false;
    const topSum = (arr) => {
      const costs = (Array.isArray(arr) ? arr : [])
        .map((c) => Number(c?.originalCost ?? c?.cost ?? NaN))
        .filter((x) => Number.isFinite(x))
        .sort((a, b) => b - a);
      let sum = 0;
      for (let i = 0; i < costs.length && i < top; i += 1) sum += costs[i];
      return sum;
    };
    return topSum(hc.own) > topSum(hc.foe);
  }

  // 「若自己的战场上有原始费用为N或以上的随从」：只看自己的随从，且看**原始**费用。
  // 用当前费用替代原始费用会让减费后的 5 费随从绕过门槛——那是误算，所以单位实例
  // 必须自带 originalCost（见 mock-game 的 makeUnit）。
  if (gate.src === 'ownUnitCost') {
    const board = Array.isArray(player?.board) ? player.board : [];
    const need = Number(gate.min);
    if (!Number.isFinite(need)) return false;
    return board.some((u) => Number(u?.originalCost ?? NaN) >= need);
  }

  // 「若自己的战场上有原始费用为N或以上的**卡牌**」：与上面 ownUnitCost 的区别只在
  // 范围——那句写的是「随从」，这句写的是「卡牌」，护符也算。
  // 护符走 makeUnit 落盘（带 originalCost），所以这里能直接读；漏掉 amulets 会让
  // 「6 费护符也算数」的局面被判成条件不成立，白丢一条收益。
  if (gate.src === 'ownCardCost') {
    const need = Number(gate.min);
    if (!Number.isFinite(need)) return false;
    const zones = [player?.board, player?.amulets];
    for (const zone of zones) {
      if (!Array.isArray(zone)) continue;
      for (const u of zone) {
        if (Number(u?.originalCost ?? NaN) >= need) return true;
      }
    }
    return false;
  }

  // 「若自己的战场上的（其他）原始费用为N的卡牌的张数为M张或以上」
  // （11012110 好奇的老鼠 / 11011110 优雅看护者 / 11013110 传心搭档犬）：
  // 上面两条只判「有没有」，这一条要**数张数**，所以单开一个 src。
  //   eq          —— 原始费用必须恰为这个值（「原始费用为1的卡牌」）；
  //   min         —— 张数下界；
  //   excludeSelf —— 卡面写「**其他**…卡牌」时为 true，按 uid 剔掉源单位自己。
  // 范围是「自己的战场上的卡牌」：随从与护符都算（与 ownCardCost 同一条口径）。
  if (gate.src === 'ownCardCostCount') {
    const need = Number(gate.eq);
    const min = Number(gate.min);
    if (!Number.isFinite(need) || !Number.isFinite(min)) return false;
    const skipUid = gate.excludeSelf === true ? (selfUnit?.uid ?? null) : null;
    let n = 0;
    for (const zone of [player?.board, player?.amulets]) {
      if (!Array.isArray(zone)) continue;
      for (const u of zone) {
        if (!u) continue;
        if (skipUid !== null && u.uid === skipUid) continue;
        if (Number(u?.originalCost ?? NaN) === need) n += 1;
      }
    }
    return n >= min;
  }

  // 「若战场上有其他原始费用为N的卡牌」：「战场」不限定归属，双方随从与护符都算；
  // 「其他」排除正在结算的源单位自己（按 uid 认，不按卡名——同名卡是别的卡牌）。
  if (gate.src === 'otherCardCost') {
    const need = Number(gate.eq);
    if (!Number.isFinite(need)) return false;
    const selfUid = selfUnit?.uid ?? null;
    const zones = [
      player?.board, player?.amulets, foe?.board, foe?.amulets,
    ];
    for (const zone of zones) {
      if (!Array.isArray(zone)) continue;
      for (const u of zone) {
        if (selfUid !== null && u?.uid === selfUid) continue;
        if (Number(u?.originalCost ?? NaN) === need) return true;
      }
    }
    return false;
  }

  // 「若自己的主战者的生命值为N或以下」：只读自己主战者的当前生命值。
  if (gate.src === 'selfLifeMax') {
    const max = Number(gate.max);
    if (!Number.isFinite(max)) return false;
    return Number(player?.health ?? NaN) <= max;
  }

  // 「若自己的随从在自己的上一回合中攻击过主战者」：判**上一回合**的进攻记录。
  // 这个结论 core 算不出来（要跨回合、要真实对局的攻击结算），所以由适配器在
  // 回合切换时物化成座位上的布尔 attackedLeaderLastTurn——与 superEvolveUnlocked
  // 同一手法：core 只读，上下文缺失一律按不成立（漏算优于误算）。
  if (gate.src === 'attackedLeaderLastTurn') {
    return player?.attackedLeaderLastTurn === true;
  }

  // 「若为超进化已解禁的回合，则…」：判据是**回合数对 ruleset 的解禁回合**，
  // 而解禁回合按先后手不同（先手 7、后手 6），core 不该自己算。
  // 所以适配器每次开回合就把结论算成一个布尔挂在座位上（superEvolveUnlocked），
  // 这里只读——上下文缺失按不成立处理。
  if (gate.src === 'superEvolveUnlocked') return player?.superEvolveUnlocked === true;

  // 「若本次对战中自己使用的卡牌的原始费用包含 1 到 8 所有数值」：判费用**覆盖**。
  // 存的是位掩码（见 bumpCounters），这里只要「要求的那几位都是 1」。
  //
  // 这一支必须写在下面 min 的解析**之前**：它按 from/to 区间判定，根本没有 min，
  // 落到 min 的 Number.isFinite 检查上会被直接判成不成立——加了分支却永不发动。
  if (gate.src === 'costCoverage') {
    const from = Number(gate.from);
    const to = Number(gate.to);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) return false;
    const mask = player?.counters?.costUsed ?? 0;
    let need = 0;
    for (let c = Math.max(0, Math.trunc(from)); c <= Math.min(30, Math.trunc(to)); c += 1) {
      need |= 1 << c;
    }
    return need !== 0 && (mask & need) === need;
  }

  // 「若本回合中自己的随从没有进行过攻击」——判的是**进行过攻击**，不是
  // 「攻击过主战者」：随从互殴也算攻击过。所以不能复用 attackedLeaderThisTurn，
  // 那个标记只在本回合有人打过脸时才置位。本标记由结算层每回合清位。
  if (gate.src === 'noAttackThisTurn') return player?.attackedThisTurn !== true;

  // 「若自己的牌组中没有重复卡牌」（青锈小卒 / 锻磨保镖）：
  // 门槛只关心「是不是一张都不重复」，所以 adapter 只透出 `deckUnique` 这一位布尔，
  // 不透牌库内容——牌库的**顺序**是隐藏信息，把内容透出来等于允许决策层预知抽牌。
  // 缺这一位就判 false：认不出牌库时不假装门槛成立（漏算优于误算）。
  if (gate.src === 'deckUnique') return player?.deckUnique === true;

  // 「若自己的手牌的张数为N张或以下 / N张或以上」：上下界可能**只出现一边**，
  // 所以必须排在下面那条 min 有限性检查之前，否则单边的门槛会被一律判 false。
  if (gate.src === 'handCount') {
    const n = Array.isArray(player?.hand) ? player.hand.length : Number(player?.handCount ?? 0);
    const lo = Number(gate.min);
    const hi = Number(gate.max);
    if (!Number.isFinite(lo) && !Number.isFinite(hi)) return false;
    if (Number.isFinite(lo) && n < lo) return false;
    if (Number.isFinite(hi) && n > hi) return false;
    return true;
  }

  // 「若自己的手牌中有N张或以上费用相同的卡牌」：判的是**存在某个费用被凑够 N 张**，
  // 不是"手牌总数"。费用读卡面数字（手牌卡自带 cost），优先 originalCost。
  //
  // 两个来源：core/legality.js 的浅模拟本来就有 side.hand，直接数卡面费用；
  // adapter 的 mock 刻意不把 ctx.hands 挂到 player 上（信息卫生），只在结算时点
  // 同步一份**只有费用**的投影 handCosts。缺哪个来源就判 false —— 漏算优于误算。
  if (gate.src === 'handSameCost') {
    const need = Number(gate.min);
    if (!Number.isFinite(need) || need <= 0) return false;
    const costs = Array.isArray(player?.hand)
      ? player.hand.map((c) => Number(c?.originalCost ?? c?.cost ?? NaN))
      : (Array.isArray(player?.handCosts) ? player.handCosts.map((x) => Number(x)) : null);
    if (!costs) return false;
    const seen = new Map();
    for (const cost of costs) {
      if (!Number.isFinite(cost)) continue;   // 缺费用的卡不参与凑数
      const n = (seen.get(cost) ?? 0) + 1;
      if (n >= need) return true;
      seen.set(cost, n);
    }
    return false;
  }

  // 「若自己的战场上有『X』」：判**具名卡**在不在自己场上（随从区 + 护符区）。
  // 与 boardHas 的区别：那句问的是「有没有进化后的随从」这类性质，这句问的是
  // 某一张具体卡还在不在——纹章的发动条件常写「若战场上有『授予纹章的那张卡』」。
  // 比对用卡名：卡面给的正是卡名（含『』），而单位实例上一定有 name。
  // 必须排在上面那条 `min` 有限性检查**之前**：这条门槛没有数值，会被它一律判 false。
  if (gate.src === 'boardHasName') {
    const name = String(gate.name ?? '');
    if (!name) return false;
    const zones = [player?.board, player?.amulets];
    for (const zone of zones) {
      if (!Array.isArray(zone)) continue;
      for (const u of zone) if (u && (u.health === undefined || u.health > 0) && String(u.name ?? '') === name) return true;
    }
    return false;
  }

  // 「若本卡牌的费用不为N」（真理的肯定者 / 真理的团结者）：判的是**打出时的实际费用**，
  // 不是原始费用——减费打出的 2 费卡正好因此变成「费用不为2」。
  // 实际费用由 makeUnit 从手牌实体抄到单位上（cost）；拿不到单位就判不成立。
  // 位置在 min 判空**之前**：这条门槛比的是 value 而不是 min，落到后面会被
  // `!Number.isFinite(min)` 直接拦死成恒 false（漏算，且静默）。
  if (gate.src === 'cardCostNot') {
    const not = Number(gate.value);
    if (!Number.isFinite(not)) return false;
    const cost = Number(selfUnit?.cost ?? ctx?.card?.cost ?? NaN);
    if (!Number.isFinite(cost)) return false;
    return cost !== not;
  }

  // 「若本卡牌的费用为N」（10922310 燃尽之缘：「若本卡牌的费用为3，则…」）：
  // 判定打出时的实际费用（法术卡没有 selfUnit，回落读 ctx.card.cost）。
  if (gate.src === 'cardCostEq') {
    const want = Number(gate.value);
    if (!Number.isFinite(want)) return false;
    const cost = Number(selfUnit?.cost ?? ctx?.card?.cost ?? NaN);
    if (!Number.isFinite(cost)) return false;
    return cost === want;
  }

  // 「若本回合中自己【启动】过证据·护符」：时点标记，与 attackedThisTurn 同一套模式——
  // 由适配器在 ACTIVATE 结算成功后把「启动过的护符种族」记在座位上，回合开始复位。
  // 按**种族**记而不是按卡名：卡面判的是类型标签（证据是护符的类型），
  // 硬编码「神域的物证」会在新证据护符出现时静默失准。
  // 上下文缺失（旧快照没有该字段）一律按不成立处理：漏算优于误算。
  //
  // 位置同样必须在下面的 min 判空**之前**：这条门槛不带数值，落到后面会被
  // `!Number.isFinite(min)` 拦死成恒 false，而且没有任何报错——静默漏算。
  // （cardCostNot 当初踩的就是同一个坑，见上。）
  if (gate.src === 'activatedTribe') {
    const tribe = String(gate.tribe ?? '');
    const list = player?.activatedTribesThisTurn;
    if (!Array.isArray(list)) return false;
    return tribe ? list.includes(tribe) : list.length > 0;
  }

  const min = Number(gate.min);
  // `counter` 允许**只给 max**（「连击_2 及以下才…」）。为什么需要：潜伏者
  // 10912110 的「【连击_3】使其获得【毁灭】」原本无法表达——toHand 的 gate 是
  // 「满足才执行」，写成连击≥3 给带毁灭的妖精，就没法在连击≤2 时只给普通妖精，
  // 会变成「两条都满足 ⇒ 拿 2 张」。拆成 max:2 / min:3 两条互斥 op 才是唯一正解。
  // 其余 src 仍要求 min，行为逐位不变；现有卡库没有任何一条 counter gate 写过 max。
  if (!Number.isFinite(min) && gate.src !== 'counter') return false;

  if (gate.src === 'counter') {
    const key = String(gate.key ?? '');
    if (!key) return false;
    const n = Number(player?.counters?.[key] ?? 0);
    const hi = Number(gate.max);
    if (Number.isFinite(hi) && n > hi) return false;
    if (Number.isFinite(min) && n < min) return false;
    // 上下界都没给 ⇒ 认不出门槛，按不成立处理（与原行为一致）。
    return Number.isFinite(min) || Number.isFinite(hi);
  }
  // 【奥义_N】【解放奥义_N】：门槛基准是**本次对战的进化次数**，但会被卡牌效果写的
  // 「奥义槽」抬高（「使自己的所有手牌的奥义槽+1」）。两者在这里相加判定。
  // 为什么不把 ougiSlot 直接并进 counters.evolved：evolved 还被「若本次对战中自己的
  // 进化次数为 N 次或以上」这类条件句与【瞬念召唤】的 cond 直接读取，
  // 并进去会让那些条件一并虚高。
  if (gate.src === 'ougi') {
    const evolved = Number(player?.counters?.evolved ?? 0);
    const slot = Number(player?.counters?.ougiSlot ?? 0);
    return evolved + slot >= min;
  }
  // 【土之秘术_N】：资源不是计数器，而是**场上土之印护符的堆叠总和**。
  // 为什么不能走 counter 分支：土之印是护符自带的 stack（见 addEarthSigil），
  // 护符进出场会让它增减，另存一份 counters 镜像迟早与场面漂移。
  // 这里读的就是场面，且「关键词」由 gate 自带（来自卡库的 keywords 字段），
  // core 不认识「土之印」这个词本身。
  if (gate.src === 'earthSigil') return earthSigilTotal(player, gate.keyword) >= min;
  // 「自己的战场上的护符的张数为N张或以上」：只数**行动方自己的**护符区。
  // 与 earthSigil 分开：那句问的是土之印堆叠总和（一张护符可叠多枚），
  // 这句问的是张数（一张护符算一张），两者在同一张双土之印护符上会给出不同结果。
  // 已离场的护符（health 归零）不计入——护符占场位，死了就该腾出来。
  if (gate.src === 'ownAmuletCount') {
    const amulets = Array.isArray(player?.amulets) ? player.amulets : [];
    return amulets.filter((u) => u && (u.health === undefined || u.health > 0)).length >= min;
  }
  if (gate.src === 'maxPp') return Number(player?.maxResource ?? 0) >= min;
  // 「若双方的能量点最大值均为N或以上」（涸绝的显现·吉尔内莉莎：双方 PP 最大值为 10）：
  // 与 maxPp 的区别是要**两边都**到线。对手一方的最大值同样存在座位上，
  // 缺任何一边就判不成立（漏算，不误算）。
  if (gate.src === 'bothMaxPp') {
    if (!player || !foe) return false;
    return Number(player.maxResource ?? 0) >= min && Number(foe.maxResource ?? 0) >= min;
  }
  // 「若自己的手牌中的法术的张数为N张或以上」（烟管美玉）：数**自己手牌里的法术**。
  // 两个来源，与 handSameCost 同一手法：legality 的浅模拟有 side.hand，直接数 type；
  // adapter 结算时点同步一份只有张数的投影 handSpellCount（手牌本体仍挂在 ctx.hands）。
  // 缺哪个来源就判不成立——漏算优于误算。
  if (gate.src === 'handSpellCount') {
    let n = null;
    if (Array.isArray(player?.hand)) {
      n = player.hand.filter((c) => String(c?.type ?? '') === 'spell').length;
    } else if (Number.isFinite(Number(player?.handSpellCount))) {
      n = Number(player.handSpellCount);
    }
    if (n === null) return false;
    return n >= min;
  }
  // 「若自己的手牌中有证据·护符」（11042310 收集的显现 / 11043110 天噬抢劫犯）：
  // 数自己手牌里「某个种族标签的护符」有几张。判据只说「是哪一类」，不认识具体种族名。
  // 两个来源与 handSpellCount 同一手法：有手牌实体就直接数，否则读投影好的数字
  // （adapter 在入场曲结算时会把投影同步到座位上）。缺哪个来源就判不成立——漏算优于误算。
  if (gate.src === 'handTribeAmulet') {
    const tribe = String(gate.tribe ?? '');
    if (!tribe) return false;
    const type = String(gate.type ?? 'amulet');
    let n = null;
    if (Array.isArray(player?.hand)) {
      n = player.hand.filter(
        (c) => String(c?.type ?? '') === type && Array.isArray(c?.tribe) && c.tribe.includes(tribe),
      ).length;
    } else if (player?.handTribeAmuletCounts && typeof player.handTribeAmuletCounts === 'object') {
      n = Number(player.handTribeAmuletCounts[tribe] ?? 0);
    }
    if (n === null) return false;
    return n >= min;
  }
  // 「若X为10或以上」（恩爱的大地·坦忒拉&拉缇卡）：X 是**这张卡自己**的变量，
  // 由 projectUnit 在入场时定格到单位上（见 cardXValue），这里只读那个数。
  // 为什么不用 counter 分支：spellboost 在 ruleset 里是 to:'hand' 的计数，
  // 只落在每张手牌卡自己身上，玩家级 counters 里根本没有它——读 player 会恒为 0。
  if (gate.src === 'cardX') {
    const xv =
      selfUnit && selfUnit.x !== undefined
        ? Number(selfUnit.x) || 0
        : ctx?.card
          ? Number(cardXValue(ctx.card, player)) || 0
          : 0;
    return xv >= min;
  }
  // 「本次对战中进入战场的自己的其他『X』的张数」：计数器键按**卡名**存放。
  // 累加发生在效果结算之后（见 bumpCounters），所以正在结算的这张牌自己不计入，
  // 正好对上卡面的「其他」二字。
  if (gate.src === 'enterByName') {
    const name = String(gate.name ?? '');
    if (!name) return false;
    return Number(player?.counters?.[`enter:${name}`] ?? 0) >= min;
  }
  // 「若本随从已与卡牌【融合】」：判**源单位**的融合次数。
  // 融合是手牌上的操作（见 core/legality.js 的 FUSION 分支），次数记在手牌卡上；
  // 打出入场时把它抄成单位实例的 fusedCount（mock-game 与 legality 两处 PLAY_CARD），
  // 门槛只读场面。不让 core 为了一条条件去反查手牌：对手手牌在 project 里是 null。
  if (gate.src === 'sourceFused') {
    if (!selfUnit) return false;
    return Number(selfUnit.fusedCount ?? 0) >= min;
  }
  // 「本次对战中进入战场的自己的『X』·随从的种类为N种或以上」：数**去重后的卡名个数**，
  // 不是登场次数（同一张进两次仍算 1 种）。记录见 bumpCounters 的 UNIT_ENTER 分支
  // （player.enterLog：名字 → 种族），所以召唤/亡者召还/瞬念召唤都算，与【协作】同源。
  // 不复用 counter 分支：种类是集合大小，用 +1 计数会把同名重复进场数成多种。
  if (gate.src === 'enterTribeDistinct') {
    const log = player?.enterLog;
    if (!log || typeof log !== 'object') return false;
    const tribe = String(gate.tribe ?? '');
    let n = 0;
    for (const tribes of Object.values(log)) {
      if (!Array.isArray(tribes)) continue;
      if (tribe && !tribes.includes(tribe)) continue;
      n += 1;
    }
    return n >= min;
  }
  return false; // 未知来源：不猜
}

/**
 * 消耗型门槛的记账键（不是消耗型就返回 null）。
 *
 * 键里带 min：同一次打出里同时出现【土之秘术_1】与【土之秘术_2】是两笔款，
 * 只按来源记账会把 2 层当成 1 层付。
 */
export function consumeGateSig(gate, ruleset) {
  if (!gate || typeof gate !== 'object' || gate.consume !== true) return null;
  const min = Number(gate.min);
  if (!Number.isFinite(min) || min < 0) return null;
  const src = String(gate.src ?? '');
  if (src === 'counter') {
    const key = String(gate.key ?? '');
    return key ? `counter|${key}|${min}` : null;
  }
  if (src === 'earthSigil') {
    // 关键词优先取 gate 自带的（提取期从卡库抄来），退回归一化后的规则集声明。
    const kw = typeof gate.keyword === 'string' && gate.keyword ? gate.keyword : earthSigilKeyword(ruleset);
    return `earthSigil|${kw ?? ''}|${min}`;
  }
  return null;
}

/**
 * 门槛是否成立（**只判，不付**），供「判一次、付一次」的结算段使用。
 *
 * 与裸的 gatePasses 只差一条：消耗型门槛在本批结算里**已经付过**时，直接算成立。
 * 没有这一条，同一张牌的后半段会被前半段的扣款反噬——魔猫戏法就是这样：
 * 伤害段先为「召唤泥尘巨像」这条 op 付掉 2 层土之印，召唤段再判「场上还有≥2层」
 * 就不成立，整张牌于是只扣费、不结算。
 *
 * 注意这不是放松门槛：付过 = 这一批已经验证过门槛成立并已完成扣款，
 * 后续段只是接着用同一笔账，不能重复扣，也不能因为扣完了就当成没付。
 */
export function gateSatisfied(gate, self, selfUnit, foe, ruleset, ctx) {
  const sig = consumeGateSig(gate, ruleset);
  if (sig && ctx?.spent instanceof Set && ctx.spent.has(sig)) return true;
  return gatePasses(gate, self, selfUnit, foe, ctx);
}

/**
 * 消耗型门槛的扣款。
 *
 * 【唤灵_N】：扣自己墓地计数（ruleset.counters 里声明为 game 作用域的那个键，
 * 提取器物化成 gate.key，core 不认识「唤灵」这个词）。
 * 【土之秘术_N】：扣场上土之印护符的堆叠，扣空即离场。
 *
 * 不足时返回 false，调用方整段跳过——这是用户裁定的「整句不发动」：
 * 不能发动半句，也不能把「不够」当成「无条件」。
 *
 * 为什么住在 dynamic.js 而不是 damage.js：扣款的一方不只是伤害通道。召唤通道
 * （core/summon.js）的「【土之秘术_2】该随从和本随从进化」同样要扣土之印，
 * 若那边改调只判不扣的 gatePasses，就会变成白吃门槛——同一件事不能有两份答案。
 *
 * ctx.spent 是本批结算的记账本：同一个门槛管辖同一段里的多条 op 时只该扣一次
 * （「发动【亡者召还_2】和【亡者召还_1】」共用一个【唤灵_6】）。
 *
 * @returns {boolean} 这段门槛管辖的 op 该不该结算
 */
export function payConsumeGate(gate, self, ruleset, ctx) {
  const src = String(gate?.src ?? '');
  const min = Number(gate?.min);
  if (!Number.isFinite(min) || min < 0) return false;
  const spent = ctx?.spent instanceof Set ? ctx.spent : new Set();
  // 记账键与 gateSatisfied 共用一份：两边对不上就会出现「判过却当没付」。
  const sig = consumeGateSig(gate, ruleset);
  if (!sig) return false; // 未知消耗来源：不猜，整段不结算（漏算优于误算）
  if (spent.has(sig)) return true;

  if (src === 'counter') {
    const key = String(gate.key ?? '');
    if (!key) return false;
    if (Number(self?.counters?.[key] ?? 0) < min) return false;
    addCounter(self, key, -min);
    spent.add(sig);
    return true;
  }

  if (src === 'earthSigil') {
    // 关键词优先取 gate 自带的（提取期从卡库抄来），退回归一化后的规则集声明。
    const kw = typeof gate.keyword === 'string' && gate.keyword ? gate.keyword : earthSigilKeyword(ruleset);
    const res = consumeEarthSigil(self, min, kw);
    if (!res.ok) return false;
    spent.add(sig);
    return true;
  }

  return false; // 未知消耗来源：不猜，整段不结算（漏算优于误算）
}

/**
 * 由卡牌效果造成的进化（`ruleset.evolution.byEffect`）。
 *
 * 与主动进化（mock-game 的 EVOLVE 动作）的差别**全部来自 ruleset 声明**，不得硬编码：
 *   - cost.ep/sep = 0        → 不消耗进化点/超进化点
 *   - ignores fromTurn/perTurn/pointBalance → 不检查解禁回合，不占本回合那一次
 *   - triggersAbilities = false → **不发动**【进化时】【超进化时】（这是最容易搞错的一条：
 *     免费进化还白送一次进化时效果，会让斩杀凭空翻倍）
 *   - countsAsEvolution = true  → 仍计入【奥义_N】【解放奥义_N】的进化次数
 *
 * 返回值只表达「发生没发生」；计数器累加与事件记录交给调用方，
 * 与 bumpCounters 的职责边界保持一致（本文件从不直接改 counters 以外的状态）。
 *
 * @param {object} unit    要进化的单位（必须已在场上）
 * @param {string} [mode]  'normal'（默认）或 'super'
 * @param {object} ruleset
 * @returns {{ok: boolean, mode?: string, marks?: string[], note?: string}}
 */
export function evolveByEffect(unit, mode, ruleset) {
  const evo = ruleset?.evolution;
  const byEffect = evo?.byEffect;
  if (!unit) return { ok: false, note: 'no_unit' };
  // 规则集没声明这条路径就什么都不做——宁可漏算，也不要凭空多一次进化。
  if (!byEffect) return { ok: false, note: 'no_by_effect_spec' };

  const want = mode === 'super' ? 'super' : 'normal';
  if (!(byEffect.modes ?? []).includes(want)) return { ok: false, note: 'mode_not_in_by_effect' };
  // 已经进化过的随从不能再进化（ruleset: requiresTargetNotEvolved）。
  if (byEffect.requiresTargetNotEvolved !== false && unit.evolved) {
    return { ok: false, note: 'already_evolved' };
  }

  const spec = want === 'super' ? evo.superEvolve : evo.evolve;
  if (!spec) return { ok: false, note: 'mode_not_in_ruleset' };

  unit.attack += spec.atk ?? 0;
  unit.maxHealth += spec.life ?? 0;
  unit.health += spec.life ?? 0;
  unit.evolved = true;
  if (want === 'super') {
    unit.superEvolved = true;
    // 【超进化当回合免伤 + 免破坏】：效果超进化与手动超进化同规则。免伤收口在
    // core/damage.js 的 damageUnit，免破坏收口在 applyDestroyOp 与必杀判定。
    unit.tempGrants = SUPER_EVOLVE_IMMUNE
      ? [...(unit.tempGrants ?? []), 'immuneDamage', 'immuneDestroy']
      : (unit.tempGrants ?? []);
  }

  // ruleset 里写的是关键词名，经 grantsOf 翻成场面标记再落到单位上。
  // 【突进】是**当回合**的时限授予，走 tempGrants（到期由 revertTempBuffs 在持有者
  // 自己的回合结束时清空），不能写进永久的 grants——否则进化过的随从会永久打不了脸。
  const marks = (spec.grants ?? []).flatMap((n) => ruleset.grantsOf(n) ?? [n]);
  unit.grants = [...new Set([...unit.grants, ...marks])];
  if (marks.includes('rush') && !unit.hasAttackedThisTurn) unit.canAttack = true;

  return { ok: true, mode: want, marks };
}

export function resetTurnCounters(player, ruleset) {
  if (!player) return;
  const names = turnCounterNames(ruleset);
  if (!names || names.length === 0) return;
  player.counters ??= {};
  for (const name of names) player.counters[name] = 0;
}

/**
 * 融合材料是否合格。类别名由提取器写进 effects.fusion.material，
 * 卡牌归属取 HandCard 的 cls（职业）与 tribe（种族/类型标签）。
 *
 * 浅模拟（core/legality.js）与真对局引擎（adapter/mock-game.js）都调这一个函数：
 * 两处各写一套的话，候选里出现的融合和引擎认的融合会对不上，而且不会报错。
 *
 * ⚠️ 「字段缺失」与「字段为空」必须分开处理：
 *    - tribe 为 [] 表示这张卡**确实没有**财宝/创造物标签 → 不合格
 *    - tribe 为 undefined 表示这个 adapter 根本没提供该字段 → 放行，别把真融合藏起来
 * 一律放行会让「财宝·卡牌」用任何卡都能融；一律拒绝会让未来的 adapter 静默失效。
 */
export function fusionMaterialOk(mat, material) {
  if (!mat || !material || material === 'any') return true;
  const hasCls = typeof mat.cls === 'string' && mat.cls !== '';
  const hasTribe = Array.isArray(mat.tribe);
  const tribes = hasTribe ? mat.tribe.map(String) : [];
  const byTribe = (want) => (hasTribe ? tribes.some((t) => t.includes(want)) : true);
  switch (material) {
    // 「精灵·卡牌」指精灵**职业**的卡：花园的指引自己 tribe 为空，靠职业才判得出来。
    case 'elf':
      return hasCls ? mat.cls.includes('精灵') : true;
    case 'treasure':
      return byTribe('财宝');
    case 'creature':
      return byTribe('创造物');
    case 'machine':
      return byTribe('机械');
    case 'nature':
      return byTribe('自然');
    // 「【融合】护符」（11074110 人灭三联·兰佩吉）：材料必须是**护符**。
    // 手牌条目用 type 区分（follower/amulet/spell，见 mock-game 的 toHandCard）；
    // 字段缺失时按「放行」处理——与本函数开头 tribe 缺失的口径一致，
    // 否则未来的 adapter 少投影一个 type，就会把真融合整个静默关掉。
    case 'amulet': {
      const t = mat.type;
      if (t === 'amulet') return true;
      if (t === 'follower' || t === 'minion' || t === 'spell') return false;
      const tid = Number(mat.typeId);
      if (Number.isFinite(tid)) return tid === 2 || tid === 3;
      return true;
    }
    default:
      return true;
  }
}

/**
 * 职业名比对。卡面写「皇家护卫·随从」，卡库的 cls 是「皇家」——两者不完全同形。
 * 用前缀包含兜住这层差异：两者都是中文职业名，不会把别的职业算进来；
 * 认不出（空）时保守地不匹配，方向是漏算而不是算错。
 *
 * 浅模拟与真对局引擎共用这一份：两处各写一套，候选里认为合格的手牌在引擎里会
 * 变成不合格，而且谁都不报错。
 */
export function clsNameMatches(a, b) {
  const x = String(a ?? '').trim();
  const y = String(b ?? '').trim();
  if (!x || !y) return false;
  return x === y || x.startsWith(y) || y.startsWith(x);
}

/**
 * 「从手牌里挑 N 张召唤/复制」的候选池。
 *
 * 一张表管两件事：**谁能被选中**（op.where 过滤）与**没人指定时默认挑谁**
 * （费用降序）。浅模拟（core/legality.js，负责把「挑哪一张」枚举成决策维度）
 * 与真对局引擎（adapter/mock-game.js，负责结算）必须同源——一旦分叉，
 * 候选里出现的「选这张」在引擎里会静默变成「选那张」。
 *
 * 入参是**归一化后的手牌条目** `{ handIndex, cost, tribe, cls, follower, ... }`：
 * 两个引擎拿到的原始手牌形态不同（卡库条目 vs 手牌快照），归一化由调用方负责，
 * 本函数只做纯粹的过滤与排序。
 *
 * @param {Array<{handIndex:number,cost?:number,tribe?:string[],cls?:string,follower?:boolean}>} entries
 * @param {{maxCost?:number,minCost?:number,tribe?:string,cls?:string}} [where]
 * @returns {typeof entries} 过滤后按费用降序（稳定排序，费用相同则保持手牌顺序）
 */
/**
 * 关键词 → 场面标记（grants）。**真引擎与浅模拟必须都走这里。**
 *
 * 为什么不能只读 `card.keywords`：那个字段是**卡面文本词提取**，不区分
 * 「这张牌有关键词」和「这张牌有条件地获得关键词」。绿风细剑师(10712110)
 * 的卡面是「【入场曲】【连击_3】本随从获得【疾驰】」，keywords 里照样是
 * `["入场曲","连击","疾驰"]`。只按 keywords 投影，它在连击 0 时就被当成
 * 疾驰单位，出牌当回合直接打脸——而且两个引擎**一致地**算错（同源），
 * 回放和基准都看不出来，只有对着卡面读才能发现。
 *
 * 条件信息在 `effects.onPlay.grant[].gate` 里是完整的（`{key:'combo',min:3}`），
 * 所以：带 gate 的关键词**不进无条件清单**，改为在这里按 gate 现算。
 *
 * `player` 缺省时一律按 gate 不成立处理（漏算优于误算）：`makeUnit` 的
 * 召唤/亡者召还/瞬念召唤落点没有稳定的 player 上下文，那几条路径本来也
 * 不该给「入场曲」的授予。
 */
export function unitGrantsFor(card, ruleset, player = null) {
  // 必须用 effectsOf(card) 而不是 card?.effects：手牌卡（toHandCard）按设计不携带 effects 树，
  // 只带 cardId，必须通过登记表查出，否则所有条件/超进化授予都会静默落空。
  const eff = effectsOf(card);
  const gated = new Map();
  for (const g of eff?.onPlay?.grant ?? []) {
    const kw = g?.keyword;
    if (!kw || !g?.gate) continue;
    if ((g.to ?? 'selfUnit') !== 'selfUnit') continue;
    const key = String(kw);
    if (!gated.has(key)) gated.set(key, []);
    gated.get(key).push(g);
  }
  // 非入场曲时点（进化/超进化/攻击时/回合末/谢幕/爆能）才授予本随从的关键词，
  // 绝不能从卡面文本提取的 card.keywords 里作为无条件基础关键词提前白送
  // （例如曲千代 10914110「【超进化时】本随从获得【疾驰】」，普通进化或入场时没有疾驰）。
  const deferred = new Set();
  for (const phase of ['onEvolve', 'onSuperEvolve', 'onAttack', 'onTurnEnd', 'lastWords', 'onEnhance']) {
    for (const g of eff?.[phase]?.grant ?? []) {
      if (!g?.keyword) continue;
      if ((g.to ?? 'selfUnit') !== 'selfUnit') continue;
      deferred.add(String(g.keyword));
    }
  }
  const base = (card?.keywords ?? []).filter((k) => {
    const key = String(k);
    return !gated.has(key) && !deferred.has(key);
  });
  const out = [...new Set(base.flatMap((k) => ruleset?.grantsOf?.(k) ?? []))];
  if (player) {
    for (const [kw, list] of gated) {
      const hit = list.some(
        (g) => (g.to ?? 'selfUnit') === 'selfUnit' && gatePasses(g.gate, player),
      );
      if (hit) out.push(...(ruleset?.grantsOf?.(kw) ?? []));
    }
  }
  return [...new Set(out)];
}

export function summonHandCopyPool(entries, where) {
  const w = where ?? {};
  const out = (entries ?? []).filter((e) => {
    if (!e || e.follower !== true) return false;
    const cost = Number(e.cost ?? 0);
    if (w.maxCost != null && cost > Number(w.maxCost)) return false;
    if (w.minCost != null && cost < Number(w.minCost)) return false;
    if (w.tribe != null) {
      const tribes = Array.isArray(e.tribe) ? e.tribe : [];
      if (!tribes.includes(String(w.tribe))) return false;
    }
    if (w.cls != null && !clsNameMatches(e.cls, w.cls)) return false;
    return true;
  });
  // 费用降序：卡面的「选择」在决策层是自由的，这个顺序只决定**没指定时**挑谁。
  // 取贵的那张是保守选择（费用越高的随从通常越值得复制），且与改动前一致。
  return out.sort((x, y) => Number(y.cost ?? 0) - Number(x.cost ?? 0));
}
