// 离线假局面。无引擎也能开发和测试整条决策链路。
//
// 场景取自二代真实数据（数据源 data/cards/sv-cards.json），与 docs/state-format.md 第 2 节对照：
//   我方 龙（先攻）T5 vs 对手 梦魇，对手已亮出 3 张签名卡，卡组推断有真实目标。
//   T5 先攻恰好是「进化开放、超进化未开放」的边界，用来覆盖 EVOLVE 的门槛判定。
//
// 纪律：对手 hand 必须为 null；对手 resource 是隐藏信息，填推断值。

import { cloneState } from '../core/types.js';

/** @returns {import('../core/types.js').GameState} */
export function createMockState() {
  return {
    gameId: 'mock-svwb-001',
    turn: 5,
    activePlayer: 'me',
    mySeat: 'first',

    me: {
      name: '我',
      heroClass: '龙',
      health: 16,
      resource: 5,
      maxResource: 5,
      deckCount: 25,
      handCount: 4,
      hand: [
        {
          cardId: '10141120', name: '海沟大剑龙', cost: 5, type: 'follower',
          attack: 4, health: 6, keywords: ['入场曲', '觉醒', '疾驰'],
          text: '【入场曲】…【觉醒】获得疾驰。',
        },
        {
          cardId: '10042310', name: '龙之启示', cost: 3, type: 'spell',
          keywords: [], text: '增加自身的 PP 上限。',
        },
        {
          cardId: '10041110', name: '烈焰火蜥蜴', cost: 2, type: 'follower',
          attack: 2, health: 2, keywords: ['入场曲'], text: '【入场曲】…',
        },
        {
          cardId: '10142120', name: '御风者·叶花', cost: 3, type: 'follower',
          attack: 2, health: 1, keywords: ['入场曲', '觉醒', '威慑', '疾驰'],
          text: '【觉醒】获得疾驰。',
        },
      ],
      board: [
        {
          uid: 'm-wyrm', cardId: '10241120', name: '飞跃的银白幼龙',
          attack: 1, health: 1, maxHealth: 1,
          canAttack: true, hasAttackedThisTurn: false,
          grants: ['rush'], keywords: ['入场曲', '觉醒', '突进'], evolved: false,
        },
        {
          uid: 'm-slayer', cardId: '10141130', name: '初出茅庐的屠龙者',
          attack: 2, health: 2, maxHealth: 2,
          canAttack: true, hasAttackedThisTurn: false,
          grants: [], keywords: ['入场曲'], evolved: false,
        },
      ],
      fatigue: 0,
      epRemaining: 2,
      sepRemaining: 2,
      evolvedThisTurn: false,
    },

    opponent: {
      name: '对手',
      heroClass: '梦魇',
      health: 18,
      resource: 5, // 推断值，非引擎真值（隐藏信息）
      maxResource: 5,
      deckCount: 24,
      handCount: 5,
      hand: null, // ← 隐藏信息，必须为 null（见 docs/state-format.md 第 1 节）
      board: [
        {
          uid: 'o-yuna', cardId: '10152130', name: '怪奇探索者·尤娜',
          attack: 3, health: 5, maxHealth: 5,
          canAttack: true, hasAttackedThisTurn: true,
          grants: ['guard'], keywords: ['守护', '谢幕曲'], evolved: false,
        },
        {
          uid: 'o-devil', cardId: '10051120', name: '黑夜鬼人',
          attack: 4, health: 3, maxHealth: 3,
          canAttack: true, hasAttackedThisTurn: true,
          grants: [], keywords: ['入场曲'], evolved: false,
        },
      ],
      fatigue: 0,
      epRemaining: 2,
      sepRemaining: 2,
    },

    events: [
      { kind: 'PLAY_CARD', by: 'opponent', card: '恶毒的小木乃伊' },
      { kind: 'PLAY_CARD', by: 'opponent', card: '怪奇探索者·尤娜' },
      { kind: 'PLAY_CARD', by: 'opponent', card: '黑夜鬼人' },
    ],

    // 对手累计打出的卡名，供卡组推断使用。取自「梦魇-02 伽罗塔德 对 泽特」的签名卡。
    playedByOpponent: ['强袭的特攻队长', '诚实的诅咒师·丝姬', '恶毒的小木乃伊'],
  };
}

/** 适配器接口：mock 实现。 */
export const mockAdapter = {
  name: 'mock',
  async readState() {
    return cloneState(createMockState());
  },
  async doAction(action) {
    return { ok: true, action, note: 'mock 不做真实执行' };
  },
};
