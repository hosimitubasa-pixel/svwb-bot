/**
 * 场上面标记 → 规则层面的「状态」。
 *
 * 为什么要单独一个文件：同一份状态必须被两个引擎问出同一个答案。
 * `adapter/mock-game.js`（真结算）与 `core/legality.js`（浅模拟）各自持有一份
 * `hasGrant`，但状态的**语义**（比如三个标记怎么合成一个攻击限制档位）
 * 不该抄两遍——抄两遍就会出现「浅模拟允许、真结算拒绝」这种最难查的分歧。
 *
 * 纪律与全局一致：这里只认场面标记（marks），不认关键词字面。
 * 「无法攻击随从」这类字面 → 标记的翻译发生在 ruleset（`data/rulesets/svwb.json`
 * 的 keywords.legality），再由授予动作把标记贴到单位上。
 */

import { effectsOf } from './effects.js';

/**
 * 【超进化当回合免伤 + 免破坏】的全局开关。
 *
 * 规则：超进化过的随从在**自己这个回合内**不会受到伤害，也不会被破坏
 * （效果破坏、必杀/【毁灭】一并无效），下个对手回合恢复正常。实现是「超进化时往
 * tempGrants 贴 immuneDamage + immuneDestroy，由 revertTempBuffs 在自己回合结束时
 * 整组回收」；判定分别收口在 core/damage.js 的 damageUnit（伤害）与 applyDestroyOp
 * （破坏）、以及两个引擎各自的必杀结算点。
 *
 * `SVWB_NO_SUPER_IMMUNE=1` 退回旧行为（超进化随从当回合会挨伤害、会被解掉），
 * 用于 A/B 量化这条规则的影响——与 `SVBW_NO_EVOLVE_MODES` 同一套口径：
 * **默认开启，开关只为对照实验存在**。
 */
export const SUPER_EVOLVE_IMMUNE = process.env.SVWB_NO_SUPER_IMMUNE !== '1';

/**
 * 【超进化攻击破坏 1 伤】的全局开关。
 *
 * 规则：超进化过的随从**攻击敌方随从并将其破坏**时，给予敌方主战者 1 点伤害。
 * 判据是「这一击真的破坏了守方」——屏障全免、守方存活都不算；必杀（【毁灭】）
 * 造成的破坏同样算，因为卡面写的是「破坏时」。攻击主战者本身不额外给这 1 点。
 *
 * 收口只有两处（两个引擎各自的攻击结算）：`adapter/mock-game.js` 与
 * `core/legality.js`，都在判出 `defenderDied` 之后、把尸体摘场之前。
 *
 * `SVWB_NO_SUPER_ATK_DAMAGE=1` 退回旧行为，用于 A/B 量化这条规则的影响。
 */
export const SUPER_EVOLVE_ATTACK_DAMAGE = process.env.SVWB_NO_SUPER_ATK_DAMAGE !== '1';

/** grants 与 tempGrants 一视同仁：后者是带时限的授予，到期由 revertTempBuffs 清空。 */
const marked = (u, g) =>
  (Array.isArray(u?.grants) && u.grants.includes(g)) ||
  (Array.isArray(u?.tempGrants) && u.tempGrants.includes(g));

/**
 * 攻击限制状态的四个取值。
 *
 * 规则上这是两个独立的维（能否攻击随从 / 能否攻击主战者），四个值只是两维的
 * 全部组合。用组合而不是单值存，是因为卡面确实分开写过：
 *   - 「无法攻击随从或主战者」→ 两维都 false → NONE
 *   - 「无法攻击主战者」       → 只有 leader false → FOLLOWERS_ONLY
 *   - 「无法攻击随从」         → 只有 followers false → LEADER_ONLY
 *   - 什么都没印               → FREE
 */
export const ATTACK_POLICY = Object.freeze({
  FREE: 'free',
  FOLLOWERS_ONLY: 'followersOnly',
  LEADER_ONLY: 'leaderOnly',
  NONE: 'none',
});

/**
 * 该单位的攻击限制状态。
 *
 * `cannotAttack` 是旧口径（一次封死两维），继续被认——历史上大量数据与探针
 * 依赖它，且它恰好等于 FOLLOWERS_ONLY 之外的 NONE 那一档。等价的写法
 * 「同时贴 cannotHitFollower 与 cannotHitLeader」也落到 NONE，两者不冲突。
 *
 * @returns {{followers:boolean, leader:boolean, value:string}} followers/leader 为
 *   「能否攻击该类目标」；value 是给日志与文档看的档位名。
 */
export function attackPolicyOf(u) {
  const hard = marked(u, 'cannotAttack');
  const followers = !hard && !marked(u, 'cannotHitFollower');
  const leader = !hard && !marked(u, 'cannotHitLeader');
  let value = ATTACK_POLICY.FREE;
  if (!followers && !leader) value = ATTACK_POLICY.NONE;
  else if (!followers) value = ATTACK_POLICY.LEADER_ONLY;
  else if (!leader) value = ATTACK_POLICY.FOLLOWERS_ONLY;
  return { followers, leader, value };
}

/** 该单位是否完全不能发起攻击（两维皆封）。 */
export const cannotAttackAtAll = (u) => {
  const p = attackPolicyOf(u);
  return !p.followers && !p.leader;
};

/**
 * 「回合结束时，对自己的主战者造成N点伤害，对本随从造成M点伤害」这类**延迟时点**能力。
 *
 * 它不是关键词（不给单位任何攻击/被指定的规则），也不是立即结算的伤害，而是一条
 * 挂在单位身上、等到**持有者自己的回合结束**才兑现的债。所以它既不能写成 grants
 * 标记，也不能写成当场落血的 damage op——只能挂一份声明，由回合结束的结算方去读。
 *
 * 判据放在这里而不是写在 adapter 里：浅模拟与真结算要问出同一个答案，
 * 两边各抄一遍「这单位有没有这条债」迟早会分叉（与 attackPolicyOf 同一个理由）。
 *
 * @returns {{leader:number, unit:number}|null} 两个数值都 ≤0 时返回 null（等于没有这条债）
 */
export function turnEndHurtOf(u) {
  const h = u?.turnEndHurt;
  if (!h || typeof h !== 'object') return null;
  const leader = Number(h.leader) || 0;
  const unit = Number(h.unit) || 0;
  if (leader <= 0 && unit <= 0) return null;
  return { leader, unit };
}

/**
 * 主战者的「受到的伤害 +N」状态（10474120 唯一王者·别西卜：
 * 「使对手的主战者获得『受到的伤害+1』」）。
 *
 * 为什么放在 rules 层而不是各引擎里：这条状态要在**四个**地方生效——
 * 效果伤害（core/damage.js 的 damage op）、普通攻击打主战者（adapter 的真结算
 * 与 core/legality.js 的浅模拟各一处）、以及将来的「延迟债」。少改一处就是
 * 「真对局掉 4 血、评分以为掉 3 血」，最难查的那种分歧。
 *
 * 承载者是主战者（`side.damageUp`），不是单位上的 grants：卡面授予的对象就是主战者，
 * 而且主战者没有「失去所有能力」之外的清除通道，所以写成单调累加的数字最贴合。
 *
 * 返回值夹在 0..LEADER_DAMAGE_UP_MAX：负值在卡面里不存在（没有「受到的伤害-1」的
 * grant 通道），上界纯粹是脏数据护栏——一个失控的数字会让评分把任意一脚算成斩杀。
 */
export const LEADER_DAMAGE_UP_MAX = 20;

export function leaderDamageUpOf(side) {
  const n = Math.trunc(Number(side?.damageUp) || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(n, LEADER_DAMAGE_UP_MAX);
}

/**
 * 谢幕区状态：这张卡（或场面上的这个单位）是否拥有【谢幕曲】。
 *
 * 判据只有一条——结构化 effects 里有没有 `lastWords` 条目。刻意**不看**关键词
 * 字面数组：`keywords` 里出现「谢幕曲」只说明卡面印了这三个字，具体内容必须
 * 已经被提取器翻成结构化 ops，否则「拥有谢幕曲」的判定会与「谢幕曲会不会响」
 * 脱钩（贴了状态却不触发，或者触发了却查不到状态）。
 *
 * 场面单位通常只带 `cardId`，所以这里走 effectsOf 的登记表回查。
 */
export function hasLastWords(cardOrUnit) {
  const lw = effectsOf(cardOrUnit)?.lastWords;
  if (!lw) return false;
  // 两种形状都要认：卡库/纹章里 `lastWords` 是 **phase → ops[] 的对象**
  // （与 onPlay / onEvolve 同构，见 data/cards 的提取产物），
  // 而少数手写条目会写成直接的数组。只认数组会让 77 张带【谢幕曲】的卡
  // 全部判成「没有谢幕曲」——状态与结算脱钩，且是静默失败。
  if (Array.isArray(lw)) return lw.length > 0;
  if (typeof lw !== 'object') return false;
  return Object.values(lw).some((ops) => {
    if (Array.isArray(ops)) return ops.length > 0;
    if (ops && typeof ops === 'object') return Object.keys(ops).length > 0;
    return false;
  });
}
