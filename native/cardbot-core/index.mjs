import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const native = require('./cardbot-core.win32-x64-msvc.node');

export const {
  checkAction,
  decideAction,
  rankCandidates,
  compareEvaluations,
  ping,
  initEngine,
  loadPhiModel,
  evalPhiBatch,
  enumerateActionsBatch,
  applyActionBatch,
  inspectCardFlags,
  evalTeLeafBatch,
  searchTurnEndsBatch,
  decideTurnEnd,
  evalRolloutBatch,
  evalMatchesBatch,
  pairMatchesBatch,
  harvestCounterfactualBatch,
  simulateGameDebug,
  discoverBrilliantMovesBatch,
} = native;

export default native;
