// 【进化目标质量 + 对手回血画像】：决定「这一次进化该花在谁身上」。
//
// 用户口径（2026-02 新增，第 ⑨ 项）：
//   「进化尽量交给有进化、超进化效果、疾驰的随从。如果对手回血多，疾驰随从就不优先进化。
//    之后会添加更多卡组，根据对手出卡判断是否有回血。」
//
// 为什么需要新判据：`te-leaf.js` 原有的 ⑦（`evolveWasteW`）只判「这一次进化有没有换来
// 留下来的东西」，判据是「已进化 + 带持续时点效果」。它有两个盲区：
//   · `onEvolve` / `onSuperEvolve` 是**触发式**效果，结算完就没了，`hasPersistentEffect`
//     看不见 ⇒ 进化「虫风花·魅禄」（自身 2/2、进化时再发动一次入场曲）在 ⑦ 眼里等于白扔；
//   · 它完全不区分目标质量，进化 1/1 白板和进化 3/3 安纳提玛（换纹章）罚分一样。
// 实测 deck 142 的构成把这两个盲区放得很大：40 张里 9 张带 `onEvolve`、5 张带
// `onSuperEvolve`、9 张带疾驰，剩下 17 张是白板随从 / 法术 —— 进错目标的代价是真实的。
//
// ⚠ 判据只认 `effects.onEvolve` / `effects.onSuperEvolve`，**不认 `card.evoKeywords`**：
// `evoKeywords` 是文本采集标记，语义不是「自己进化后获得」。最典型的反例是
// `枝叶大姐大`（`evoKeywords=['进化时','突进']`），它的突进是【进化时】**给自己战场上
// 另一个随从**的，本体依旧 1/3 无疾驰；拿 `evoKeywords` 判会把它误抬成疾驰单位。
import { effectsOf } from '../core/effects.js';

const CHARGE = '疾驰';
const RUSH = '突进';

const kwsOf = (u) => (Array.isArray(u?.keywords) ? u.keywords : []);

export const EVOLVE_TARGET_DEFAULTS = Object.freeze({
  evoEffectW: 2, // 带【进化时】效果的加成（用户点名要优先）
  superEffectW: 2, // 带【超进化时】效果的加成（同上）
  chargeW: 1, // 疾驰：进化后能立刻打脸换血
  rushW: 0.5, // 突进：只能换随从，价值低于疾驰
  foeHealPivot: 2, // 对手回血强度达到这个阈值就算「回血多」
});

/**
 * 合并参数。**必须忽略 undefined**：调用方把一整排 `cfg.xxx` 原样透传进来时，
 * 没配的项是 `undefined`，直接展开会把默认值覆盖成 `undefined`（`??` 兜不住，
 * 因为 `{...d, x: undefined}` 的属性值是 `undefined` 而不是缺失）。te-leaf 的
 * `mergeThreat` 踩过同一个坑。
 */
function mergeOpts(opts) {
  const out = { ...EVOLVE_TARGET_DEFAULTS };
  for (const [k, v] of Object.entries(opts ?? {})) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'number' && !Number.isFinite(v)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * 这一只随从值不值得花进化点。返回 0 表示「白板，进它等于扔」。
 * @param {object} unit 场面单位（要带 `cardId` 或 `effects`，否则查不到卡定义）
 * @param {object} [opts] `EVOLVE_TARGET_DEFAULTS` 的覆盖项 + `foeHeal`（对手回血强度）
 */
export function evolveTargetQuality(unit, opts) {
  if (!unit) return 0;
  const p = mergeOpts(opts);
  const foeHeal = Number(p.foeHeal) || 0;
  // 对手回血多 ⇒ 疾驰「当期打脸」的收益被对手奶回来，按用户口径不再优先。
  // 注意这里只压**疾驰/突进**这两项：`曲千代`（2/2 疾驰 + 超进化时）即使疾驰被清零，
  // 仍保留超进化效果那 2 分，所以它不会掉到白板一档。
  const rushMul = foeHeal >= p.foeHealPivot ? 0 : 1;
  let q = 0;
  let fx;
  try {
    fx = effectsOf(unit);
  } catch {
    fx = undefined;
  }
  // 场面单位已带 evolved 标记时，只有真正超进化（superEvolved === true）才吃 onSuperEvolve 加成；
  // 静态卡面查询（无 evolved/superEvolved 字段）照旧计入以保诊断工具兼容。
  // 同时：若 onEvolve/onSuperEvolve 仅包含 emblemGain 且我方起点已拥有同名未过期纹章
  // （STACKING.IGNORE 不会叠加第二枚，如第二只迷歌侦探/琪可），不再重复给效果质量分。
  const existing = opts?.existingEmblems instanceof Set ? opts.existingEmblems : null;
  const phaseRedundantEmblem = (phaseObj) => {
    if (!phaseObj || !existing || existing.size === 0) return false;
    const keys = Object.keys(phaseObj).filter((k) => phaseObj[k] != null);
    if (keys.length !== 1 || keys[0] !== 'emblemGain') return false;
    const gains = Array.isArray(phaseObj.emblemGain) ? phaseObj.emblemGain : [];
    return gains.length > 0 && gains.every((g) => g?.name && existing.has(String(g.name)));
  };
  const allowSuper = unit.superEvolved === true || (unit.evolved === undefined && unit.superEvolved === undefined);
  if (fx?.onSuperEvolve && allowSuper && !phaseRedundantEmblem(fx.onSuperEvolve)) q += p.superEffectW;
  if (fx?.onEvolve && !phaseRedundantEmblem(fx.onEvolve)) q += p.evoEffectW;
  // 场面单位已带运行期 grants 时，按真实运行期标记判疾驰/突进，避免把「仅超进化时获得疾驰」
  // （如曲千代普通进化）或未达连击门槛的细剑师误按 card.keywords 里的文本词加分。
  if (Array.isArray(unit.grants)) {
    const hasGrant = (m) => unit.grants.includes(m) || (Array.isArray(unit.tempGrants) && unit.tempGrants.includes(m));
    if (hasGrant('canHitLeader')) q += p.chargeW * rushMul;
    else if (hasGrant('rush')) q += p.rushW * rushMul;
  } else {
    const kws = kwsOf(unit);
    if (kws.includes(CHARGE)) q += p.chargeW * rushMul;
    else if (kws.includes(RUSH)) q += p.rushW * rushMul;
  }
  return q;
}

/**
 * 单张卡的「主战者回血量」权重。
 *
 * ⚠ 这张表**必须**从卡面文本建，不能读 `effects.heal`：全库 982 张卡里 `effects.heal`
 * 一个都没有（effects 的键表里根本没有 `heal`），回血效果从未被提取进卡表。真正能用的
 * 只有文本；全库文本命中「回复自己的主战者/生命值」的只有 6 张，规模小到可以直接点名。
 * 引擎侧 `HEAL_TARGETS` / `expandEffects` 里 `src.heal` 的处理是**为提取器预留**的，
 * 一旦提取器开始产出 `heal` 字段，这里的文本判会自动让位（见 `leaderHealOf`）。
 *
 * 随机分支要打折：`转动的《命运之轮》·斯洛士` 的「回复自己的主战者3点生命值」是
 * 回合开始时**三选一随机**发动的一条（原文包在 `<ridx=n>` 里），把它当稳定回血会高估
 * 对手的续航。按 1/3 计。
 */
export function leaderHealWeightOf(card) {
  if (!card) return 0;
  // 提取器一旦开始产出 `effects.heal`，就用结构化字段（权威）。
  let fx;
  try {
    fx = effectsOf(card.id ?? card);
  } catch {
    fx = undefined;
  }
  const heal = Array.isArray(fx?.heal) ? fx.heal : null;
  if (heal && heal.length > 0) {
    let w = 0;
    for (const h of heal) {
      if (!h || h.to !== 'selfLeader') continue;
      const amount = Number(h.amount);
      if (Number.isFinite(amount) && amount > 0) w += 1;
    }
    return w;
  }
  const txt = String(card.text ?? card.rawSkillText ?? '');
  if (!txt) return 0;
  const m = txt.match(/回复(自己的)?(主战者|生命值)/);
  if (!m) return 0;
  const at = typeof m.index === 'number' ? m.index : 0;
  const before = txt.slice(0, at);
  const ridx = before.lastIndexOf('<ridx=');
  // 落在未闭合的 `<ridx=n>` 里 ⇒ 随机分支之一 ⇒ 只有 1/N 的几率，按 1/3 折。
  if (ridx >= 0 && !before.slice(ridx).includes('</ridx>')) return 1 / 3;
  return 1;
}

/**
 * 建「卡名 → 主战者回血权重」的表。
 *
 * 为什么用**卡名**做键：对手的信息面只有 `opponent.cemetery.names`（adapter 的
 * `cemetery.entries` 只给我方一侧，见 `mock-game.js` L3311 的 `isMe` 分支），
 * 拿不到 cardId。而卡组定义本身（`decks[].cards[]`）存的也只有 `name` 没有 `id`，
 * 两侧口径天然对齐，用名字反而是最稳的。
 */
export function makeLeaderHealNames(cards) {
  const out = new Map();
  const consider = (c) => {
    if (!c || typeof c !== 'object') return;
    const nm = String(c.name ?? '');
    if (!nm || out.has(nm)) return;
    const w = leaderHealWeightOf(c);
    if (w > 0) out.set(nm, w);
  };
  // `cards` 的形状项目里有三种历史遗留（同 `combo-gate.js` 的口径）：
  // 扁平数组 / `Map<id, card>` / `{ group: card[] }` 分组对象。`loadCards()` 在不同工具下
  // 返回的形状并不一致，只吃数组会让这张表在 bench 里静默变成空表 ⇒ ⑩ 恒不触发。
  if (cards instanceof Map) {
    for (const [, c] of cards) consider(c);
  } else if (Array.isArray(cards)) {
    for (const c of cards) consider(c);
  } else if (cards && typeof cards === 'object') {
    for (const v of Object.values(cards)) {
      if (Array.isArray(v)) for (const c of v) consider(c);
      else consider(v);
    }
  }
  return out;
}

/**
 * 从 state 估对手的回血强度。
 *
 * 只数**已经露出来**的证据：对方墓地里出现过的回血牌 + 对方场上带主战者回血效果的单位。
 * 对方手牌 / 牌库不可见（投影只给 `deckCount`），所以这是下限估计 —— 宁可低估也不假想，
 * 因为这条信号的作用是「降低疾驰的进化优先级」，高估会让 A7 在完全无回血的对手面前
 * 也不肯进化疾驰，白白让掉快攻节奏。
 *
 * @param {object} foe state 的对手侧
 * @param {Map<string,number>} healNames `makeLeaderHealNames` 的产物
 */
export function foeHealScore(foe, healNames) {
  if (!foe || !(healNames instanceof Map) || healNames.size === 0) return 0;
  let s = 0;
  const names = foe?.cemetery?.names;
  if (Array.isArray(names)) {
    for (const nm of names) {
      const w = healNames.get(String(nm));
      if (w) s += w;
    }
  }
  for (const u of Array.isArray(foe?.board) ? foe.board : []) {
    if (!u) continue;
    let fx;
    try {
      fx = effectsOf(u);
    } catch {
      fx = undefined;
    }
    const heal = Array.isArray(fx?.heal) ? fx.heal : null;
    if (!heal) continue;
    if (heal.some((h) => h && h.to === 'selfLeader')) s += 1;
  }
  return s;
}
