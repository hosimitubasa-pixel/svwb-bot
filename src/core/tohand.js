// 「加入手牌」操作落地。
//
// 与 core/summon.js 同级的分工：effects.js 只回答「要往手里放什么」，本文件负责
// 真的把这张卡放进 hand 数组、以及处理手牌上限。
//
// 设计前提与召唤完全一致：目标卡的**费用/类型/身材/关键词在构建期**由
// tools/wb/extract-effects.js 内联进 effects，所以这里不查卡库。同一条约束
// 让两个结算点——adapter/mock-game.js（真对局）与 core/legality.js（候选摘要
// 用的浅模拟）——可以各自独立工作。
//
// 为什么值得单独实现：抽卡只能记张数（牌库顺序被 project 隐藏），而「加入手牌」
// 是具名卡，决策层能真的看见「这张 1 费 1/1 突进下回合能打出去」。精灵的『妖精』、
// 梦魇的『蝙蝠』、复仇者的各种核心都靠这条线，缺了它整个检索体系在评分里等于不存在。
//
// 已知偏差：手牌满（上限见 ruleset.hand.max）时多出来的卡直接丢弃。真实规则也是
// 弃掉而不进墓地计数，但不触发【谢幕曲】这一点没有建模——引擎本来就没有谢幕曲。

import { clsNameMatches, gatePasses, gateSatisfied } from './dynamic.js';
// 卡面身份（职业 / 种族）：检索进来的牌在构建期不查卡库，身份从这里补，
// 否则「玛纳利亚·法术费用-1」这类限定降费会静默漏算（见 effects.js 的 CARD_META 注释）。
import { cardMetaOf } from './effects.js';

/** 提取器的卡库词表 → 引擎 HandCard 词表。手牌类型判定全都认 'follower'。 */
const ENGINE_TYPE = Object.freeze({ minion: 'follower', spell: 'spell', amulet: 'amulet' });

/**
 * 「挑几张」的确定性/可复现抽签。
 *
 * 有 opts.rng（adapter 的 ctx.rng）时做一次 Fisher-Yates 再取前 want 张，同 seed 同结果；
 * 没有 rng 时（浅模拟、或某条结算路径没把 rng 接进来）退化成「按手牌顺序取前 want 张」。
 * 退化是**漏算方向**的偏差：效果仍然发生，只是挑的人固定，不会凭空多改一张牌。
 */
function pickSome(list, want, rng) {
  const arr = list.slice();
  const rand = typeof rng === 'function' ? rng : null;
  if (!rand) return arr.slice(0, want);
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.min(i, Math.floor(rand() * (i + 1)));
    const t = arr[i];
    arr[i] = arr[j];
    arr[j] = t;
  }
  return arr.slice(0, want);
}

/**
 * 手牌变身（「使自己的手牌中的…变身为『X』」）就地替换一个条目。
 *
 * 三个决定：
 * 1. **位置不变**（`hand[i] = 新卡`），手牌张数不变——变身不是「弃一张再拿一张」，
 *    张数变化会让后续的手牌上限与索引全部错位。
 * 2. **费用比较看当前费用**（`cost`），不看 `originalCost`：卡面写「费用为 2 或以下的
 *    卡牌」，规则按已被减费后的当前费用算。
 * 3. **costZero 只改 `cost`，保留 `originalCost`**（莱奥「回合结束前费用变为 0」）。
 *    引擎没有回合级费用还原，所以这条会一直生效——偏差方向是「多算一张能打的牌」，
 *    已在 docs/text-gaps-notes.md 记明。
 */
/**
 * 「变身为某一方牌组中的随机1张…的复制」的抽签。
 *
 * 牌库元素是**卡库卡**（带 id/typeId/atk/life 的那一族），不是手牌条目，所以这里
 * 顺手做一次形态转换，对齐 transformOne 需要的字段。抽签走 opts.rng（同 seed 同结果）；
 * 没有 rng 时取第一张——退化是「挑的人固定」，不是「不变身」。
 *
 * 没有 opts.piles（浅模拟）时返回 null，调用方跳过整条效果。
 */
function pickFromDeck(opts, sideKey) {
  const piles = opts.piles;
  if (!piles || typeof piles !== 'object') return null;
  const src = sideKey === 'foe' ? piles.foe : piles.own;
  if (!Array.isArray(src) || src.length === 0) return null;
  const raw = typeof opts.rng === 'function' ? Number(opts.rng()) : 0;
  const frac = Number.isFinite(raw) ? Math.min(0.999999, Math.max(0, raw)) : 0;
  const pick = src[Math.floor(frac * src.length)];
  if (!pick) return null;
  // 类型要回卡库词（minion/spell/amulet），因为调用方还要过 ENGINE_TYPE 一次。
  // 牌库元素可能来自牌库改写（费用减半等），cost 用当下的值，originalCost 另存。
  return {
    cardId: String(pick.id ?? pick.cardId ?? pick.name),
    name: String(pick.name),
    type: pick.type,
    cost: Number(pick.cost) || 0,
    attack: Number(pick.atk ?? pick.attack) || 0,
    health: Number(pick.life ?? pick.health) || 0,
    keywords: Array.isArray(pick.keywords) ? pick.keywords.slice() : [],
    cls: pick.cls ?? '',
    tribe: [].concat(pick.tribe ?? []),
  };
}

function transformOne(hand, index, op, type) {
  const into = op.into;
  const cost = op.costZero === true ? 0 : Number(into.cost) || 0;
  // 身份缺失时优先取卡库登记（into 来自卡库时不带 tribe/cls）。
  const meta = cardMetaOf(into.cardId ?? into.name);
  const card = {
    cardId: String(into.cardId ?? into.name),
    name: into.name,
    cost,
    // 原始费用跟着目标卡走：费用被减到 0 的卡，「原始费用」依然是 4，
    // 后续「原始费用 N 或以上」的门槛要读到 4 而不是 0。
    originalCost: Number(into.cost) || 0,
    type,
    attack: Number(into.attack) || 0,
    health: Number(into.health) || 0,
    // 变身后的卡没有卡面文本：文本只用于日志/提示，不参与结算（与 toHand 同口径）。
    text: '',
    keywords: Array.isArray(into.keywords) ? into.keywords.slice() : [],
    cls: typeof into.cls === 'string' && into.cls ? into.cls : (meta?.cls ?? ''),
    tribe: Array.isArray(into.tribe) ? into.tribe.slice() : [].concat(meta?.tribe ?? []),
  };
  hand[index] = card;
  return card;
}

/** where 过滤：maxCost / minCost / type / tribe / cls。任一不满足即淘汰。 */
function matchWhere(card, where, typeWanted) {
  if (!card) return false;
  const cost = Number(card.cost);
  if (where.maxCost != null && !(Number.isFinite(cost) && cost <= where.maxCost)) return false;
  if (where.minCost != null && !(Number.isFinite(cost) && cost >= where.minCost)) return false;
  if (typeWanted && card.type !== typeWanted) return false;
  if (where.tribe != null) {
    const tribes = Array.isArray(card.tribe) ? card.tribe : [];
    if (!tribes.includes(String(where.tribe))) return false;
  }
  if (where.cls != null && !clsNameMatches(card.cls, where.cls)) return false;
  return true;
}

/**
 * @param {Array<object>} hand  手牌数组（就地追加/替换）。两个结算点的持有位置不同：
 *        adapter/mock-game.js 用 ctx.hands[side]，core/legality.js 用 me.hand，
 *        所以这里只收数组本身，不假装知道 side 对象长什么样。
 * @param {Array<object>} ops   expandEffects 的输出
 * @param {object} ruleset      提供 hand.max（缺省 9，取自 data/rulesets/svwb.json）
 * @param {object} [opts]      门槛判据来源 `{ self, selfUnit, foe }`。
 *        条件句（「若自己的战场上有原始费用为N或以上的随从，则…」）与门槛标记一样是
 *        **整条 op 发生或不发生**，必须在这里判。漏传上下文时 gatePasses 一律按不成立
 *        处理，于是带条件的检索会整个跳过——方向上是漏算，不会白送一张牌。
 *        变身额外用 `{ rng, chosenHandIndex, transformed }`：rng 给「随机 N 张」，
 *        chosenHandIndex 是决策层指定的手牌索引，transformed 是本通道的落地收集器
 *        （事件层要能看出「手牌被变身了」，而不是凭空多/少一张牌）。
 * @returns {Array<object>} 实际进手牌的卡（变身不计入：张数没变）
 */
export function applyToHandOps(hand, ops, ruleset, opts = {}) {
  const added = [];
  if (!Array.isArray(hand)) return added;

  const cap = Number(ruleset?.raw?.hand?.max ?? ruleset?.handMax ?? 9);

  // 与伤害/召唤通道共用的消耗型门槛记账本（opts.spent）：前半段付过即算成立。
  const gateCtx = {
    spent: opts.spent instanceof Set ? opts.spent : new Set(),
    handCards: opts.handCards ?? null,
    card: opts.card ?? null,
  };
  for (const op of ops ?? []) {
    const kind = op?.op;
    if (kind !== 'toHand' && kind !== 'transformHand') continue;

    if (
      op.gate &&
      !gateSatisfied(op.gate, opts.self ?? null, opts.selfUnit ?? null, opts.foe ?? null, ruleset, gateCtx)
    ) {
      continue;
    }

    // 「使自己的手牌中的…变身为『X』」：张数不变，只换内容。
    if (kind === 'transformHand') {
      // 「变身为对手的牌组中的随机1张卡牌的复制卡牌」（10602210）：变身的**来源**
      // 在结算期才确定，构建期只记下「抽哪一方的牌组」。牌组只存在于持有对局的
      // 那一层（adapter 的 ctx.piles），由 opts.piles 送进来；浅模拟没有牌组，
      // opts.piles 缺省时整条跳过——偏差方向是「没变身」，不会凭空造牌。
      let op2 = op;
      let into = op.into;
      if (into && into.fromDeck) {
        const drawn = pickFromDeck(opts, into.fromDeck);
        if (!drawn) continue;
        into = drawn;
        op2 = { ...op, into: drawn };
      }
      const type = ENGINE_TYPE[into?.type];
      // 目标卡类型不在引擎词表里就不变：造一张不知道能不能打出的牌会污染候选枚举。
      if (!type) continue;
      const where = op.where && typeof op.where === 'object' ? op.where : {};
      // where.type 是卡库词汇（minion/spell/amulet），比较时换到引擎词汇。
      const typeWanted = where.type != null ? ENGINE_TYPE[where.type] : null;
      if (where.type != null && !typeWanted) continue;

      const cands = [];
      hand.forEach((c, i) => {
        if (matchWhere(c, where, typeWanted)) cands.push(i);
      });
      if (cands.length === 0) continue;

      let picked;
      if (op.pick === 'all') {
        picked = cands.slice();
      } else {
        const want = Math.max(1, Math.min(Number(op.count) || 1, cands.length));
        const chosen = Number(opts.chosenHandIndex);
        if (op.pick === 'chosen' && Number.isInteger(chosen) && cands.includes(chosen)) {
          // 决策层点名的那一张必须**同时**满足筛选条件：否则成了「随手改一张」。
          picked = [chosen];
        } else {
          // 没点名 / 点名的那张不合格：退化成确定性挑选（费用升序，最便宜的先变，
          // 损失最小），不会静默什么都不做。
          const byCost = cands
            .slice()
            .sort((x, y) => (Number(hand[x]?.cost) || 0) - (Number(hand[y]?.cost) || 0) || x - y);
          picked = op.pick === 'random' ? pickSome(cands, want, opts.rng) : byCost.slice(0, want);
        }
      }

      for (const i of picked) {
        const before = hand[i];
        const card = transformOne(hand, i, op2, type);
        if (Array.isArray(opts.transformed)) {
          opts.transformed.push({
            index: i,
            from: { cardId: before?.cardId, name: before?.name, cost: before?.cost },
            to: { cardId: card.cardId, name: card.name, cost: card.cost },
          });
        }
      }
      continue;
    }

    const count = Number(op.count);
    if (!Number.isFinite(count) || count <= 0) continue;

    const type = ENGINE_TYPE[op.type];
    // 类型不在引擎词表里就不放：一张不知道能不能打出的手牌会污染候选枚举。
    if (!type) continue;

    for (let i = 0; i < count; i += 1) {
      if (hand.length >= cap) break;
      const meta = cardMetaOf(op.cardId ?? op.name);
      const card = {
        cardId: String(op.cardId ?? op.name),
        name: op.name,
        cost: Number(op.cost) || 0,
        type,
        attack: Number(op.attack) || 0,
        health: Number(op.health) || 0,
        // 检索进来的卡没有卡面描述文本：文本只用于日志/提示，不参与结算。
        text: '',
        keywords: (() => {
          const kws = Array.isArray(op.keywords) ? op.keywords.slice() : [];
          // 「将1张『X』加入手牌，【连击_3】使其获得【K】」（潜伏者 10912110）：
          // 「其」指这次新产出的那一张，所以关键词是手牌产物的属性，不是卡库的属性。
          // 落地在 core/tohand.js 的 intoHand：复制 keywords 再追加，不改卡库共享数组。
          const extra = typeof op.handKeyword === 'string' ? op.handKeyword : '';
          if (extra && !kws.includes(extra)) kws.push(extra);
          return op.loseLastWords === true ? kws.filter((k) => k !== '谢幕曲') : kws;
        })(),
        // 身份必须补：op 里通常只内联了费用/类型/身材，tribe 缺失会让
        // 「玛纳利亚·法术费用-1」这类限定降费找不到目标。
        cls: typeof op.cls === 'string' && op.cls ? op.cls : (meta?.cls ?? ''),
        tribe: Array.isArray(op.tribe) ? op.tribe.slice() : [].concat(meta?.tribe ?? []),
        ...(op.loseLastWords === true ? { noLastWords: true } : {}),
      };
      hand.push(card);
      added.push(card);
    }
  }

  return added;
}
