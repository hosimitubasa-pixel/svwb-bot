// 连击门槛查表：【连击_N】这类「本回合已打出 N 张才给加值」的判定。
//
// 为什么单独一个文件：判定口径在三处要用，且**必须完全一致**，否则会出现
// 「审计说 45 次门槛牌，叶值却只认出 42 次」这种对不上的账。
//   1. `src/decide/te-leaf.js` ⑧ 门槛兑现项（A7 的牌序依据）
//   2. `tools/train/tmp_comboover.mjs` 审计工具
//   3. `tools/train/tmp_cheapammo.mjs` 减费通道审计
//
// ---- 语义（别写错，历史上错过两次）----
//
// `src/core/legality.js` 的 `bumpCounters(me,'PLAY_CARD',...)` 在**建单位之前**执行，
// 且注释写明「打出第 N 张时，自己看到的就是 N —— 本卡算进自己的连击」。
// 所以：
//   · 决策时刻的 `me.counters.combo` = 本回合**在它之前**已打出的张数（记 `comboNow`）
//   · 这张牌自己看到的连击 = `comboNow + 1`（记 `comboHere`）
//   · need >= 3 的牌，落在本回合**第 3 张**就触发
// 判定必须写 `comboHere >= need`。早期版本写成 `comboNow >= need`，系统性少算 1 张，
// 把 A4 的 4 次真触发全记成未触发。
//
// ---- 两类「假门槛」必须排除 ----
//   · `countSpec: { counter:'combo' }` —— 例如 `10513310 优雅的虫风花`「抽 combo 张」，
//     这是**读**连击当数量，不是门槛；
//   · `counter: [{ name:'combo', amount:1 }]` —— 例如 `10714110 操量的安纳提玛`，
//     这是**加**连击，不是门槛。
// 真门槛的形状只有一种：`gate: { src:'counter', key:'combo', min:N }`，
// 且卡面同时带【连击_N】关键词。
//
// ---- 一个特例，别当成门槛加值 ----
// `10913310 绯岸橙醉` 的 gate 也长成 min:3，但它在 `handActive.onTurnEnd` 里，
// 作用是**给自己永久减 1 费**（`cost.delta:-1`，可累积），属于「连击高了手上牌变便宜」，
// 不是「这张牌吃连击加值」。本模块按同一判据会把它识别为门槛牌（need 3），
// 消费方若要区分，用下方 `comboGateKind()` 的返回值。

/** 真门槛的形状判据（递归扫 effects，命中就取 max）。 */
function scanNeed(card) {
  let need = null;
  const kvs = Array.isArray(card?.keywordValues) ? card.keywordValues : [];
  for (const kv of kvs) {
    const m = String(kv).match(/^连击_(\d+)$/);
    if (m) need = Math.max(need ?? 0, Number(m[1]));
  }
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) {
      for (const v of o) walk(v);
      return;
    }
    const g = o.gate;
    if (g && g.src === 'counter' && g.key === 'combo' && typeof g.min === 'number') {
      need = Math.max(need ?? 0, g.min);
    }
    for (const v of Object.values(o)) walk(v);
  };
  walk(card?.effects);
  return need;
}

/**
 * 造一个 `cardId -> need|null` 的查表函数（带缓存）。
 *
 * `cards` 的形状在项目里有三种历史遗留，全部吃下（`loadCards()` 在部分工具下返回的是
 * **分组对象**而不是扁平数组，模块级 `CARDS` 常量甚至可能为空）：
 *   1. 扁平数组
 *   2. `Map<id, card>`
 *   3. `{ group: card[] }` 分组对象
 *
 * 默认排除「只在手牌被动减费、上场不吃连击加值」的牌（如 `10913310 绯岸橙醉`，
 * `comboGateKind === 'discount'`），避免上场时误领 `comboGateW` 和抽牌豁免。
 * 传 `{ excludeDiscount: false }` 可还原旧口径。
 *
 * @param {any} cards 卡表
 * @param {{ excludeDiscount?: boolean }} [opts]
 * @returns {(cardId:any) => (number|null)}
 */
export function makeComboNeedOf(cards, opts = {}) {
  const excludeDiscount = opts?.excludeDiscount !== false;
  const map = new Map();
  const add = (c) => {
    if (!c || typeof c !== 'object') return;
    const id = String(c.id ?? c.cardId ?? '');
    if (id) map.set(id, c);
  };
  if (cards instanceof Map) {
    for (const [k, c] of cards) {
      if (c && typeof c === 'object') {
        const id = String(c.id ?? c.cardId ?? k ?? '');
        if (id) map.set(id, c);
      }
    }
  } else if (Array.isArray(cards)) {
    for (const c of cards) add(c);
  } else if (cards && typeof cards === 'object') {
    for (const v of Object.values(cards)) {
      if (Array.isArray(v)) for (const c of v) add(c);
      else add(v);
    }
  }
  const cache = new Map();
  return (cardId) => {
    const id = String(cardId ?? '');
    if (!id) return null;
    if (cache.has(id)) return cache.get(id);
    const card = map.get(id);
    let need = scanNeed(card);
    if (need && excludeDiscount && comboGateKind(card) === 'discount') {
      // 只在 handActive 里有 combo 门槛、onPlay 无门槛的卡（绯岸橙醉）不算上场门槛牌。
      const onPlayNeed = scanNeed({ effects: card?.effects?.onPlay });
      need = onPlayNeed || null;
    }
    cache.set(id, need);
    return need;
  };
}

/**
 * 造一个 `cardId -> number` 的「入场曲额外连击加值」查表函数（带缓存）。
 *
 * 用于 `te-leaf.js` 沿着 `path` 还原准确连击数：例如 `10714110 操量的安纳提玛·达斯特迪兹`
 * 的 `onPlay.counter = [{ name: 'combo', amount: 1 }]`，打出它本身 +1 连击之后，
 * 入场曲还会再给后续卡牌 +1 连击。不查这张表会让 `path` 里的后续连击牌少算 1 点连击。
 *
 * @param {any} cards 卡表
 * @returns {(cardId:any) => number}
 */
export function makeComboBonusOf(cards) {
  const map = new Map();
  const add = (c) => {
    if (!c || typeof c !== 'object') return;
    const id = String(c.id ?? c.cardId ?? '');
    if (id) map.set(id, c);
  };
  if (cards instanceof Map) {
    for (const [k, c] of cards) {
      if (c && typeof c === 'object') {
        const id = String(c.id ?? c.cardId ?? k ?? '');
        if (id) map.set(id, c);
      }
    }
  } else if (Array.isArray(cards)) {
    for (const c of cards) add(c);
  } else if (cards && typeof cards === 'object') {
    for (const v of Object.values(cards)) {
      if (Array.isArray(v)) for (const c of v) add(c);
      else add(v);
    }
  }
  const cache = new Map();
  return (cardId) => {
    const id = String(cardId ?? '');
    if (!id) return 0;
    if (cache.has(id)) return cache.get(id);
    const counters = map.get(id)?.effects?.onPlay?.counter;
    let bonus = 0;
    if (Array.isArray(counters)) {
      for (const item of counters) {
        if (item?.name === 'combo' && Number.isFinite(Number(item.amount))) {
          bonus += Number(item.amount);
        }
      }
    }
    cache.set(id, bonus);
    return bonus;
  };
}

/**
 * 门槛的「性质」：这张牌吃到连击是**给自己加值**还是**给自己减费**。
 *
 * 为什么要分：`绯岸橙醉` 只降费、不吃加值，把它当「加值门槛」奖励会重复计价
 * （它降费后的价值已经体现在 Φ 的牌面价值和「4 费变 3 费」的可打性上）。
 *
 * @returns {'value'|'discount'|null}
 */
export function comboGateKind(card) {
  const need = scanNeed(card);
  if (!need) return null;
  const ha = card?.effects?.handActive;
  if (ha && typeof ha === 'object') {
    // handActive 任一条带 combo 门槛 ⇒ 这是手牌被动（减费/换身材），不是上场加值。
    if (scanNeed({ effects: ha, keywordValues: card.keywordValues })) return 'discount';
  }
  return 'value';
}
