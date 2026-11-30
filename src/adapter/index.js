// 适配器注册与选择。
//
// 适配器契约（唯一的引擎接入点，详见 docs/architecture.md 第 5 节）：
//
//   {
//     name: string,
//     readState(): Promise<GameState>,       // 采集当前状态，隐藏信息必须屏蔽
//     doAction(action): Promise<{ok, note?}>, // 执行一个 Action，返回是否成功
//   }
//
// 纪律：
//   1. 引擎的实体 ID / 枚举值不得穿透到 core 以外的模块
//   2. 对手手牌内容、牌库顺序、以及任何对手未公开的牌，必须在适配器内屏蔽，不得读取
//   3. 动作执行失败必须如实返回 ok:false，不得静默吞掉

import { mockAdapter } from './mock.js';

const registry = new Map([['mock', mockAdapter]]);

/** 注册一个适配器（真实引擎接入时调用）。 */
export function registerAdapter(name, adapter) {
  registry.set(name, adapter);
}

export function createAdapter(name = 'mock') {
  const a = registry.get(name);
  if (!a) {
    throw new Error(`未知适配器: ${name}。已注册: ${[...registry.keys()].join(', ')}`);
  }
  return a;
}

/** 断言状态没有泄漏隐藏信息——每次采集后调用，防止适配器越界。 */
export function assertNoHiddenInfo(state) {
  const errs = [];
  if (state.opponent.hand !== null && state.opponent.hand !== undefined) {
    errs.push('对手手牌内容泄漏：opponent.hand 必须为 null');
  }
  if (state.opponent.handCount == null) {
    errs.push('对手手牌数量缺失：opponent.handCount 必填');
  }
  if (errs.length) throw new Error(`隐藏信息泄漏: ${errs.join('; ')}`);
  return state;
}
