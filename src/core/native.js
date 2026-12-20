import { initEngine, evalPhiBatch, applyActionBatch, checkAction, decideAction, rankCandidates } from '../../native/cardbot-core/index.mjs';

/** 确保进程级 Rust ENGINE 单例已初始化（幂等，避免覆盖已加载模型）。 */
export function ensureRustEngineReady() {
  try {
    evalPhiBatch('{"items":[]}');
    return true;
  } catch {
    const res = JSON.parse(
      initEngine(
        JSON.stringify({
          cardsPath: 'data/cards/sv-cards.json',
          emblemsPath: 'data/emblems.json',
          rulesetPath: 'data/rulesets/svwb.json',
        }),
      ),
    );
    return Boolean(res?.ok);
  }
}

export function validateAction(state, action) {
  ensureRustEngineReady();
  return JSON.parse(checkAction(JSON.stringify({ state, action })));
}

export function nativeDecider(decider) {
  ensureRustEngineReady();
  return (state) => JSON.parse(decideAction(JSON.stringify({ state, decider })));
}

export function nativeCandidates(state, limit) {
  ensureRustEngineReady();
  return JSON.parse(rankCandidates(JSON.stringify({ state, limit })));
}

export function simulateAction(state, action) {
  ensureRustEngineReady();
  const request = JSON.stringify({ items: [{ state, action }] });
  return JSON.parse(applyActionBatch(request)).results[0].state;
}
