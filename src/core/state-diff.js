// 通用状态差分模块（领域纯函数，不读写外部数据或适配器）。
//
// 用途：
//   1. 双引擎单步对拍（applyActionLocally vs mock-game.js）：严格比对可观测字段，
//      暴露两套单步结算循环之间的语义分叉。
//   2. 实机 Shadow Sim Diff（svwb-live.js）：温和比对核心公开字段，避免 OCR 漏读冷门词条刷屏。

const PARITY_TRACKED_GRANTS = new Set([
  'guard',
  'barrier',
  'destroy',
  'drain',
  'rush',
  'canHitLeader',
  'aura',
  'stealth',
  'ward',
  'cannotAttack',
]);

function unitTrackedGrants(u) {
  const out = new Set();
  for (const list of [u?.grants, u?.tempGrants]) {
    if (!Array.isArray(list)) continue;
    for (const g of list) {
      if (PARITY_TRACKED_GRANTS.has(g)) out.add(g);
    }
  }
  return [...out].sort();
}

function earthSigilStackSum(player) {
  const amulets = Array.isArray(player?.amulets) ? player.amulets : [];
  let sum = 0;
  for (const a of amulets) {
    const stk = Number(a?.stack);
    if (Number.isFinite(stk) && stk > 0) sum += stk;
  }
  return sum;
}

function emblemNames(player) {
  const emblems = Array.isArray(player?.emblems) ? player.emblems : [];
  return emblems
    .map((e) => (typeof e === 'string' ? e : (e?.name ?? e?.id ?? '')))
    .filter(Boolean)
    .sort();
}

function formatVal(v) {
  if (Array.isArray(v)) return `[${v.join(',')}]`;
  return String(v);
}

/**
 * 比对预测状态与实际状态的可观测公开字段。
 *
 * @param {object} pred
 * @param {object} actual
 * @param {{ mode?: 'parity' | 'live', checkHandCount?: boolean, checkDeckCount?: boolean }} [opts]
 * @returns {{ diffs: string[], details: Array<{ field: string, pred: any, actual: any }> }}
 */
export function diffTurnStates(pred, actual, opts = {}) {
  const mode = opts.mode === 'live' ? 'live' : 'parity';
  const diffs = [];
  const details = [];

  const record = (field, pVal, aVal) => {
    details.push({ field, pred: pVal, actual: aVal });
    diffs.push(`${field}: pred=${formatVal(pVal)} real=${formatVal(aVal)}`);
  };

  const checkEq = (field, pVal, aVal) => {
    if (pVal !== aVal) record(field, pVal, aVal);
  };

  const checkIfDefined = (field, pVal, aVal) => {
    if (pVal !== undefined && pVal !== null && aVal !== undefined && aVal !== null) {
      checkEq(field, pVal, aVal);
    }
  };

  // 1. 基础资源与双方主战者血量
  checkIfDefined('me.resource', pred?.me?.resource, actual?.me?.resource);
  checkIfDefined('me.health', pred?.me?.health, actual?.me?.health);
  checkIfDefined('opponent.health', pred?.opponent?.health, actual?.opponent?.health);

  // 2. 进化点与本回合进化状态
  checkIfDefined('me.epRemaining', pred?.me?.epRemaining, actual?.me?.epRemaining);
  checkIfDefined('me.sepRemaining', pred?.me?.sepRemaining, actual?.me?.sepRemaining);
  checkIfDefined('me.evolvedThisTurn', pred?.me?.evolvedThisTurn, actual?.me?.evolvedThisTurn);

  // 3. 双方随从场面
  for (const side of ['me', 'opponent']) {
    const pBoard = Array.isArray(pred?.[side]?.board) ? pred[side].board : [];
    const aBoard = Array.isArray(actual?.[side]?.board) ? actual[side].board : [];
    if (pBoard.length !== aBoard.length) {
      record(`${side}.board.length`, pBoard.length, aBoard.length);
      continue;
    }
    for (let i = 0; i < pBoard.length; i += 1) {
      const pu = pBoard[i] ?? {};
      const au = aBoard[i] ?? {};
      const prefix = `${side}.board[${i}]`;
      checkIfDefined(`${prefix}.attack`, pu.attack, au.attack);
      checkIfDefined(`${prefix}.health`, pu.health, au.health);
      if (mode === 'parity' || (au.evolved !== undefined && pu.evolved !== undefined)) {
        checkEq(`${prefix}.evolved`, Boolean(pu.evolved), Boolean(au.evolved));
      }
      if (mode === 'parity') {
        if (pu.cardId != null && au.cardId != null) {
          checkEq(`${prefix}.cardId`, String(pu.cardId), String(au.cardId));
        }
        checkEq(`${prefix}.canAttack`, Boolean(pu.canAttack), Boolean(au.canAttack));
        const pGrants = unitTrackedGrants(pu);
        const aGrants = unitTrackedGrants(au);
        if (pGrants.join(',') !== aGrants.join(',')) {
          record(`${prefix}.grants`, pGrants, aGrants);
        }
      }
    }
  }

  // 4. 双方护符与土之印堆叠总和
  for (const side of ['me', 'opponent']) {
    const pPlayer = pred?.[side];
    const aPlayer = actual?.[side];
    if (Array.isArray(pPlayer?.amulets) || Array.isArray(aPlayer?.amulets)) {
      const pLen = Array.isArray(pPlayer?.amulets) ? pPlayer.amulets.length : 0;
      const aLen = Array.isArray(aPlayer?.amulets) ? aPlayer.amulets.length : 0;
      checkEq(`${side}.amulets.length`, pLen, aLen);
      const pSigil = earthSigilStackSum(pPlayer);
      const aSigil = earthSigilStackSum(aPlayer);
      checkEq(`${side}.earthSigil`, pSigil, aSigil);
    }
  }

  // 5. 双方纹章
  for (const side of ['me', 'opponent']) {
    const pEmblems = pred?.[side]?.emblems;
    const aEmblems = actual?.[side]?.emblems;
    const bothArrays = Array.isArray(pEmblems) && Array.isArray(aEmblems);
    const anyArray = Array.isArray(pEmblems) || Array.isArray(aEmblems);
    if (bothArrays || (mode === 'parity' && anyArray)) {
      const pLen = Array.isArray(pEmblems) ? pEmblems.length : 0;
      const aLen = Array.isArray(aEmblems) ? aEmblems.length : 0;
      checkEq(`${side}.emblems.length`, pLen, aLen);
      if (mode === 'parity' && pLen === aLen) {
        const pNames = emblemNames(pred?.[side]);
        const aNames = emblemNames(actual?.[side]);
        if (pNames.join(',') !== aNames.join(',')) {
          record(`${side}.emblems`, pNames, aNames);
        }
      }
    }
  }

  // 6. 可选计数
  if (opts.checkHandCount) {
    checkIfDefined('me.handCount', pred?.me?.handCount, actual?.me?.handCount);
  }
  if (opts.checkDeckCount) {
    checkIfDefined('me.deckCount', pred?.me?.deckCount, actual?.me?.deckCount);
  }

  return { diffs, details };
}

/**
 * 提取单步执行后新产生的事件列表（防御回合切换导致的 events 重置）。
 *
 * @param {Array} prevEvents
 * @param {Array} nextEvents
 * @returns {Array}
 */
export function sliceNewEvents(prevEvents, nextEvents) {
  const prev = Array.isArray(prevEvents) ? prevEvents : [];
  const next = Array.isArray(nextEvents) ? nextEvents : [];
  if (next.length < prev.length) return next;
  return next.slice(prev.length);
}
