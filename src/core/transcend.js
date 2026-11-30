// 【瞬念召唤】：卡面写「在牌组中发动。自己的回合开始时，若…则【瞬念召唤】本卡牌」。
//
// 语义按用户裁定简化成一句话——**条件满足就直接把这牌从牌组召唤到场上**：
// 不付费用、不占手牌、不发动【入场曲】。剩下的收尾（返回手牌、被瞬念召唤时的
// 纹章授予）都由卡面上的 onTranscend 段描述，与这里无关。
//
// 这一层只做**判定**：什么时候能拉、拉哪张。真正的召唤与结算留在 adapter 里，
// 因为那需要 makeUnit / applyDamageOps，属于 core 管不到的地盘。
// 这样 core/legality 与 adapter/mock-game 两个引擎用的是同一套判定，不会各判各的。

import { effectsOf } from './effects.js';
import { gatePasses } from './dynamic.js';

/** 瞬念召唤的两个时点。卡面只可能出现这两种写法。 */
export const TRANSCEND_TIMINGS = ['ownTurnStart', 'ownTurnEnd'];

/**
 * 取这张卡的瞬念召唤声明。没有就返回 null（绝大多数卡都是 null）。
 * @param {object|string} cardOrId
 * @returns {{from?:string, timing:string, cond?:object, returnToHand?:boolean}|null}
 */
export function transcendSpec(cardOrId) {
  const t = effectsOf(cardOrId)?.transcend;
  return t && typeof t === 'object' ? t : null;
}

/**
 * 这张卡此刻能不能被瞬念召唤。
 * 缺 cond 视为无条件——但提取器只在抓到条件时才写 transcend，
 * 所以「无条件」只会出现在卡面确实没写条件的牌上。
 * @param {object|string} cardOrId
 * @param {object} player   发起方的玩家状态（gate 判 counter 需要它）
 * @param {string} timing   'ownTurnStart' | 'ownTurnEnd'
 */
export function transcendReady(cardOrId, player, timing) {
  const t = transcendSpec(cardOrId);
  if (!t) return false;
  if (t.timing !== timing) return false;
  if (t.cond && !gatePasses(t.cond, player)) return false;
  return true;
}

/**
 * 在牌组里找第一张能瞬念召唤的牌。
 * @param {object[]} pile   牌组（顺序有意义：多张可拉时先拉最上面那张）
 * @param {object} player
 * @param {string} timing
 * @returns {{index:number, card:object}|null}
 */
export function pickTranscend(pile, player, timing) {
  if (!Array.isArray(pile)) return null;
  for (let i = 0; i < pile.length; i += 1) {
    if (transcendReady(pile[i], player, timing)) return { index: i, card: pile[i] };
  }
  return null;
}
