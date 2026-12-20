import assert from 'node:assert/strict';
import { createMockState } from '../src/adapter/mock.js';
import { rememberEffects } from '../src/core/effects.js';
import { nativeCandidates, simulateAction, validateAction } from '../src/core/native.js';
import { actionKey } from '../src/core/types.js';
import { buildCandidates } from '../src/decide/heuristic.js';
import { loadCards } from '../src/knowledge/cards.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { createDecider } from '../tools/train/decider-factory.mjs';
import { compareEvaluations } from '../tools/train/parallel-eval.mjs';

const cards = loadCards();
rememberEffects(cards);
const state = createMockState();
const ruleset = await loadRuleset();
const options = { deck: loadDecks().decks[130], cards, ruleset };
const signature = ({ id, action, score }) => [id, actionKey(action), score];
for (const limit of [1, 4, 24]) {
  const ranked = nativeCandidates(state, limit);
  assert.deepEqual(ranked.map(signature), buildCandidates(state, ruleset, limit).map(signature));
  for (const { action, next } of ranked) {
    assert.equal(validateAction(state, action).ok, true);
    assert.deepEqual(simulateAction(state, action), next);
  }
}
for (const arm of ['heur', 'heurTuned', 'r12mix', 'te']) {
  const action = createDecider(arm, options)(state);
  const reference = createDecider(arm, { ...options, backend: 'js' })(state);
  assert.equal(actionKey(action), actionKey(reference), arm);
  assert.equal(validateAction(state, action).ok, true);
}
const evaluation = (winner, compositeScore) => ({
  gamesList: [{ gameIdx: 1, oppIndex: 0, winner }], compositeScore,
});
assert.deepEqual(compareEvaluations(evaluation('me', 1), evaluation('opponent', 0), [{ weight: 1 }]),
  { pairs: 1, pairedDiff: 1, pairedSe: 0, tStat: 0, compDiff: 1 });
console.log('Rust integration checks passed');
