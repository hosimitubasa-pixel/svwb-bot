// 纹章区（emblem zone）状态机。
//
// 规则要点（均来自用户裁定 + 官方 FAQ，见 docs/effects-coverage.md）：
//   1. 纹章**不占场地格**，跟随时从/护符的 5 格上限无关；
//   2. 纹章区自己的上限也是 5；
//   3. 纹章不一定有倒计数 —— countdown === null 表示**永久**纹章，永不递减；
//   4. 同名纹章不会获得第二个（官方 FAQ 三处一致），即默认 IGNORE 叠加；
//   5. 倒计数在自己回合结束时递减，归零即被破坏 —— 破坏时照常结算【谢幕曲】。
//
// 本文件只管**状态机**（获得/递增/摘除）。效果结算不在这里做：
// 纹章实例自带 effects 字段，effectsOf() 会优先取它，于是【谢幕曲】能直接复用
// resolveLastWords / simLastWords 那条唯一路径，两个引擎不会写出两套语义。

/** 叠加策略。同名纹章再次获得时的行为。 */
export const STACKING = Object.freeze({
  ALLOW: 'allow', // 允许并存第二个（目前无卡如此）
  REPLACE: 'replace', // 替换旧的那个（重置倒计数）
  IGNORE: 'ignore', // 不获得第二个（官方 FAQ 的默认行为）
});

/** 纹章区上限的兜底值。规则集没显式给时用它。 */
const DEFAULT_EMBLEM_MAX = 5;

/**
 * 从一个纹章定义生成运行时实例。
 *
 * effects 直接从定义上搬过来 —— 这里的浅拷贝是有意的：定义是只读数据，
 * 实例不能在结算期改写它。countdown 必须复制值，不能引用定义里的字段。
 */
export function makeEmblem(def, opts = {}) {
  if (!def) return null;
  return {
    name: def.name,
    // cardType 用来把纹章和随从/护符区分开：
    // 收尸路径据此跳过「破坏计数」和「进墓地」，只走【谢幕曲】。
    cardType: 'emblem',
    countdown: def.countdown ?? null, // null = 永久
    body: def.body ?? '',
    effects: def.effects,
    stacking: def.stacking ?? opts.stacking ?? STACKING.IGNORE,
    grantCardId: opts.grantCardId ?? (def.grants ?? [])[0]?.cardId ?? null,
  };
}

/** 永久纹章：没有倒计数，永不递减。 */
export function isPermanent(e) {
  return e == null || e.countdown == null;
}

/**
 * 纹章提供的**静态规则**词表。
 *
 * 「自己的随从的【入场曲】不会发动」这类句子没有触发时点、也没有单次结算，
 * 它改的是**别处**的结算规则。所以既不能写成某个 phase 的监听器，也不能塞进
 * 伤害 op —— 只能由结算方在结算前主动查询。词表留在这里，是为了让同一句话在
 * 两个引擎里只有一种拼写。
 */
export const STATIC_RULES = Object.freeze({
  suppressOnPlay: '自己的随从的【入场曲】不会发动',
  suppressEnhance: '自己的随从的【爆能强化】不会发动',
});

/**
 * 某一方当前生效的静态规则集合。
 *
 * 纹章的 effects 在 build 时就已经展开成声明式数据，这里只读不推。
 */
export function emblemStatics(side) {
  const out = new Set();
  for (const e of side?.emblems ?? []) {
    const list = e?.effects?.statics ?? e?.statics ?? [];
    for (const k of Array.isArray(list) ? list : []) out.add(k);
  }
  return out;
}

/** 单条静态规则是否生效。 */
export function hasEmblemStatic(side, key) {
  return emblemStatics(side).has(key);
}

/**
 * 获得一个纹章。
 *
 * 返回 { gained, reason, emblem }：
 *   gained=false 时 reason 说明为什么没获得（'exists' / 'full' / 'no_def'），
 *   调用方据此决定是否记事件 —— 纹章没获得也是一种需要可观测的事实。
 */
export function gainEmblem(player, def, ruleset, opts = {}) {
  if (!def) return { gained: false, reason: 'no_def', emblem: null };
  const cap = Number(ruleset?.emblemMax) || DEFAULT_EMBLEM_MAX;
  if (!Array.isArray(player.emblems)) player.emblems = [];

  const stacking = def.stacking ?? opts.stacking ?? STACKING.IGNORE;
  const exist = player.emblems.find((e) => e.name === def.name);

  if (exist) {
    if (stacking === STACKING.IGNORE) return { gained: false, reason: 'exists', emblem: exist };
    if (stacking === STACKING.REPLACE) {
      // 替换 = 把倒计数重置回定义值。永久纹章替换后依旧是永久。
      exist.countdown = def.countdown ?? null;
      exist.effects = def.effects ?? exist.effects;
      return { gained: true, reason: 'replaced', emblem: exist };
    }
    // ALLOW 落到下面的常规路径，与容量上限一起判
  }

  if (player.emblems.length >= cap) {
    // 满了就进不来。不做「挤掉最旧的」——卡面没有这条规则，
    // 自作主张的淘汰会让倒计数长的那张凭空消失。
    return { gained: false, reason: 'full', emblem: null };
  }

  const made = makeEmblem(def, { ...opts, stacking });
  player.emblems.push(made);
  return { gained: true, reason: 'new', emblem: made };
}

/**
 * 按名字把纹章破坏掉（移出纹章区）。
 *
 * 与 tickEmblems 的「倒计数归零」是两件事：那是被动到期，这是效果主动破坏
 * （「破坏自己的『纹章：X』」）。两边的差异不止入口——到期不触发任何效果，
 * 而主动破坏在真实规则里是一次「破坏」，需要可观测，所以这里返回被移除的数组，
 * 由调用方决定要不要记事件。找不到同名纹章时是空操作（卡面写「若有则」时正好）。
 */
export function removeEmblem(player, name) {
  if (!player || !Array.isArray(player.emblems) || player.emblems.length === 0) return [];
  const hit = player.emblems.filter((e) => e && e.name === name);
  if (hit.length === 0) return [];
  player.emblems = player.emblems.filter((e) => !e || e.name !== name);
  return hit;
}

/**
 * 回合末递减所有带倒计数的纹章，并把归零的摘除。
 *
 * 返回被破坏的纹章数组 —— 调用方负责把它们喂给同一条【谢幕曲】路径
 * （settleDeaths / simLastWords），本函数不结算任何效果。
 *
 * 只在**纹章拥有者自己的**回合结束时调用。对手回合不递减。
 */
export function tickEmblems(player) {
  if (!Array.isArray(player.emblems) || player.emblems.length === 0) return [];

  const expired = [];
  const keep = [];
  for (const e of player.emblems) {
    if (isPermanent(e)) {
      keep.push(e);
      continue;
    }
    const next = (Number(e.countdown) || 0) - 1;
    if (next <= 0) {
      e.countdown = 0;
      expired.push(e);
    } else {
      e.countdown = next;
      keep.push(e);
    }
  }
  player.emblems = keep;
  return expired;
}
