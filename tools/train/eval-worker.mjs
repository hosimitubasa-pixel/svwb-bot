// 多核并行评测 & PhiVec 样本采集 Worker

import { parentPort, workerData } from 'node:worker_threads';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { actionKey } from '../../src/core/types.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { phiVector } from '../../src/decide/phi-vector.js';
import { createDecider, buildMulligan, buildTeContext } from './decider-factory.mjs';
import { makeTeOpts } from './te-defaults.mjs';
import { normalizeDeck } from './meta-pool.mjs';
import { rustSearchTurnEnds } from './rust-bridge.mjs';

const ruleset = await loadRuleset();
const cards = loadCards();
rememberEffects(cards);

const oppEntries = Array.isArray(workerData?.oppEntries) ? workerData.oppEntries : [];
const oppArm = String(workerData?.oppArm ?? 'heurTuned');
const oppTeNodeCap = Number(workerData?.oppTeNodeCap ?? 12000);
const maxTurns = Number(workerData?.maxTurns ?? 45);
const backend = String(workerData?.backend ?? 'rust');

const oppDecks = oppEntries.map((e) => normalizeDeck(e.deck, e.key));
const oppDeciders = oppDecks.map((d) =>
  createDecider(oppArm, { deck: d, ruleset, cards, modelPath: 'auto', teNodeCap: oppTeNodeCap, backend }),
);

const harvestOppCache = new Map();
function getHarvestOppDeciders(harvestOppArm) {
  const arm = String(harvestOppArm ?? 'r12mix');
  if (arm === oppArm) return oppDeciders;
  if (!harvestOppCache.has(arm)) {
    harvestOppCache.set(
      arm,
      oppDecks.map((d) =>
        createDecider(arm, { deck: d, ruleset, cards, modelPath: 'auto', teNodeCap: oppTeNodeCap, backend }),
      ),
    );
  }
  return harvestOppCache.get(arm);
}

function handCountsOf(st) {
  const m = new Map();
  for (const c of Array.isArray(st?.me?.hand) ? st.me.hand : []) {
    const id = String(c?.cardId ?? c?.id ?? '');
    m.set(id, (m.get(id) || 0) + 1);
  }
  return m;
}

function hasNewCardInHand(cur, prev) {
  if (!prev) return true;
  for (const [id, cnt] of cur.entries()) {
    if (cnt > (prev.get(id) || 0)) return true;
  }
  return false;
}

/** 回合内动作计划缓存包装器：避免同一回合无新抽牌时反复枚举 TurnEnds，同时确保 .reset() 可干净复原。 */
function makeCachedTeDecider(searchTurnEndsFn, r12Pick, rs) {
  let planTurn = -1;
  let planQueue = [];
  let planDeckCount = -1;
  let planHandCounts = null;
  const reset = () => {
    planTurn = -1;
    planQueue = [];
    planDeckCount = -1;
    planHandCounts = null;
  };
  const decide = (st) => {
    const acts = enumerateActions(st, rs);
    if (acts.length <= 1) {
      reset();
      return acts[0] ?? { type: 'END_TURN' };
    }
    const curTurn = Number(st?.turn ?? 0);
    const curDeckCount = Number(st?.me?.deckCount ?? -1);
    const curHandCounts = handCountsOf(st);
    if (
      planTurn === curTurn &&
      planQueue.length > 0 &&
      curDeckCount === planDeckCount &&
      !hasNewCardInHand(curHandCounts, planHandCounts)
    ) {
      const nextPlanned = planQueue.shift();
      const wantKey = actionKey(nextPlanned);
      const match = acts.find((a) => actionKey(a) === wantKey);
      if (match) {
        planDeckCount = curDeckCount;
        planHandCounts = curHandCounts;
        return match;
      }
    }
    reset();
    const r = searchTurnEndsFn(st);
    if (r.exact && Number.isInteger(r.index) && acts[r.index]) {
      planTurn = curTurn;
      planDeckCount = curDeckCount;
      planHandCounts = curHandCounts;
      planQueue = Array.isArray(r.moves) && r.moves.length > 1 ? r.moves.slice(1) : [];
      if (acts[r.index]?.type !== 'END_TURN' && planQueue.length === 0) {
        planQueue.push({ type: 'END_TURN' });
      }
      return acts[r.index];
    }
    return r12Pick(st);
  };
  decide.reset = reset;
  return decide;
}

let cachedMyKey = '';
let cachedMyDecider = null;

function getMyDecider(myDeck, { meArm, modelPath, lambdaOverride, disableArchetypePhi, teNodeCap, deckKey }) {
  const key = `${backend}|${deckKey}|${meArm}|${modelPath ?? 'auto'}|${lambdaOverride ?? 'def'}|${disableArchetypePhi ? 1 : 0}|${teNodeCap}`;
  if (key !== cachedMyKey || !cachedMyDecider) {
    cachedMyDecider = createDecider(meArm, {
      deck: myDeck,
      ruleset,
      cards,
      modelPath: modelPath ?? 'auto',
      lambdaOverride: lambdaOverride ?? null,
      disableArchetypePhi: Boolean(disableArchetypePhi),
      teNodeCap,
      backend,
    });
    cachedMyKey = key;
  }
  return cachedMyDecider;
}

let cachedRosterKey = '';
let cachedRosterDecks = [];
const cachedRosterDeciders = new Map();

function ensureRoster(rosterKey, rosterDecks) {
  if (rosterKey !== cachedRosterKey) {
    cachedRosterKey = rosterKey;
    cachedRosterDecks = rosterDecks.map((d, idx) => normalizeDeck(d, `slot-${idx}`));
    cachedRosterDeciders.clear();
  }
}

function getRosterDecider(idx, armName, teNodeCap, modelPath = 'auto') {
  const key = `${backend}|${idx}|${armName}|${teNodeCap}|${modelPath}`;
  if (!cachedRosterDeciders.has(key)) {
    cachedRosterDeciders.set(
      key,
      createDecider(armName, {
        deck: cachedRosterDecks[idx],
        ruleset,
        cards,
        modelPath,
        teNodeCap,
        backend,
      }),
    );
  }
  return cachedRosterDeciders.get(key);
}

async function runSingleMatch({
  myDeck,
  oppDeck,
  myDecider,
  oppDecider,
  seed,
  seat,
  mulligan,
  collectCards = true,
  harvestOpts = null,
}) {
  const ad = createMockAdapter({
    ruleset,
    cards,
    decks: [myDeck, oppDeck],
    seed,
    mySeat: seat,
    maxTurns,
    opponentDecider: oppDecider,
    mulligan,
  });

  const openingIds = collectCards ? new Set() : null;
  const drawnIds = collectCards ? new Set() : null;
  const playedIds = collectCards ? new Set() : null;
  const harvestFrames = harvestOpts ? [] : null;
  let myTurns = 0;
  let playedT12 = false;
  let playedT13 = false;
  let myRejects = 0;
  let myErrors = 0;

  while (!ad.isOver()) {
    myTurns += 1;
    for (let step = 0; step < 30 && !ad.isOver(); step += 1) {
      const st = await ad.readState();
      if (collectCards) {
        const hand = Array.isArray(st?.me?.hand) ? st.me.hand : [];
        for (const hc of hand) {
          const cid = String(hc?.cardId ?? hc?.id ?? '');
          if (!cid) continue;
          if (myTurns === 1 && step === 0) openingIds.add(cid);
          drawnIds.add(cid);
        }
      }

      let act;
      try {
        act = myDecider(st, ruleset);
      } catch {
        myErrors += 1;
        act = { type: 'END_TURN' };
      }
      if (!act) act = { type: 'END_TURN' };

      if (harvestFrames && act.type === 'END_TURN') {
        const vec = phiVector(st, harvestOpts);
        const leafPhi = positionValue(st, { weights: harvestOpts.weights, keywords: KEYWORD_VALUE });
        harvestFrames.push({
          vec: Array.from(vec),
          dpid: myTurns * 2 + (seat === 'second' ? 1 : 0),
          leafPhi,
        });
      }

      const r = await ad.doAction(act);
      if (!r.ok) {
        myRejects += 1;
        await ad.doAction({ type: 'END_TURN' });
        break;
      }
      if (act.type === 'PLAY_CARD') {
        if (collectCards) {
          const cid = String(act.cardId ?? '');
          if (cid) playedIds.add(cid);
        }
        if (myTurns <= 2) playedT12 = true;
        if (myTurns <= 3) playedT13 = true;
      }
      if (act.type === 'END_TURN') break;
    }
    if (myTurns >= maxTurns + 2) break;
  }

  const res = ad.result() ?? { winner: 'draw', turns: { me: myTurns }, health: { me: 0, opponent: 0 }, rejects: 0, deciderErrors: 0 };
  const meTurnsDone = Number(res.turns?.me ?? myTurns);
  const hpDiff = Number(res.health?.me ?? 0) - Number(res.health?.opponent ?? 0);

  return {
    winner: res.winner ?? 'draw',
    turns: meTurnsDone,
    meHp: Number(res.health?.me ?? 0),
    oppHp: Number(res.health?.opponent ?? 0),
    hpDiff,
    rejects: Number(res.rejects ?? 0) + myRejects,
    deciderErrors: Number(res.deciderErrors ?? 0) + myErrors,
    brickT12: meTurnsDone >= 2 && !playedT12,
    brickT13: meTurnsDone >= 3 && !playedT13,
    openingIds: collectCards ? [...openingIds] : [],
    drawnIds: collectCards ? [...drawnIds] : [],
    playedIds: collectCards ? [...playedIds] : [],
    harvestFrames,
  };
}

parentPort.on('message', async (msg) => {
  if (!msg || msg.cmd === 'shutdown') {
    process.exit(0);
  }
  const { batchId } = msg;
  try {
    if (msg.cmd === 'run') {
      const { deck, meArm, modelPath, lambdaOverride, disableArchetypePhi, teNodeCap, mulliganMode, deckKey, tasks } = msg;
      const myDeck = normalizeDeck(deck, deckKey || deck?.id || 'candidate');
      const myDecider = getMyDecider(myDeck, {
        meArm,
        modelPath,
        lambdaOverride,
        disableArchetypePhi,
        teNodeCap,
        deckKey,
      });
      const mulligan = buildMulligan(mulliganMode, myDeck);
      const results = [];
      for (const t of tasks) {
        const out = await runSingleMatch({
          myDeck,
          oppDeck: oppDecks[t.oppIndex],
          myDecider,
          oppDecider: oppDeciders[t.oppIndex],
          seed: t.seed,
          seat: t.seat,
          mulligan,
          collectCards: true,
        });
        results.push({
          gameIdx: t.gameIdx,
          oppIndex: t.oppIndex,
          oppId: t.oppId,
          seat: t.seat,
          ...out,
        });
      }
      parentPort.postMessage({ batchId, ok: true, results });
      return;
    }

    if (msg.cmd === 'harvest') {
      const {
        deck,
        meArm = 'te',
        modelPath,
        lambdaOverride,
        disableArchetypePhi,
        teNodeCap,
        mulliganMode,
        forks = 4,
        topK = 4,
        minCand = 3,
        forkNodeCap = 1500,
        forkPerFirstCap = 200,
        forkA7Turns = 2,
        harvestOppArm = 'r12mix',
        tasks,
      } = msg;
      const myDeck = normalizeDeck(deck, msg.deckKey || deck?.id || 'harvest');
      const ctx = buildTeContext({
        deck: myDeck,
        ruleset,
        cards,
        modelPath: modelPath ?? 'auto',
        lambdaOverride: lambdaOverride ?? null,
        disableArchetypePhi: Boolean(disableArchetypePhi),
        teNodeCap,
        perFirstCap: 600,
        backend,
      });

      const makeSearchFn = (teOpts) => (backend === 'rust'
        ? (st) => rustSearchTurnEnds(st, ctx.rustPayloads, teOpts)
        : (st) => {
            ctx.teLeaf.refresh(st);
            return enumerateTurnEnds(st, ruleset, teOpts);
          });

      const useR12Only = meArm === 'r12mix';
      const mainDecider = useR12Only
        ? Object.assign((st) => ctx.r12Pick(st), { reset: () => {} })
        : makeCachedTeDecider(makeSearchFn(ctx.teOpts), ctx.r12Pick, ruleset);

      const forkTeOpts = makeTeOpts(ctx.teLeaf.valueFn, {
        nodeCap: forkNodeCap,
        perFirstCap: forkPerFirstCap,
      });
      const rawForkA7 = makeCachedTeDecider(makeSearchFn(forkTeOpts), ctx.r12Pick, ruleset);
      let forkStartTurn = -1;
      const forkDecider = (st) => {
        if (useR12Only) return ctx.r12Pick(st);
        const curTurn = Number(st?.turn ?? 0);
        if (forkStartTurn < 0) forkStartTurn = curTurn;
        if (forkA7Turns > 0 && curTurn >= forkStartTurn + forkA7Turns) {
          return ctx.r12Pick(st);
        }
        return rawForkA7(st);
      };
      forkDecider.reset = () => {
        forkStartTurn = -1;
        rawForkA7.reset();
      };

      const mulligan = buildMulligan(mulliganMode, myDeck);
      const harvestOppDeciders = getHarvestOppDeciders(harvestOppArm);
      const samples = [];
      let rejects = 0;
      let deciderErrors = 0;
      let wins = 0;
      let losses = 0;
      let draws = 0;
      let validGroups = 0;
      let noInfoGroups = 0;
      let replayFails = 0;

      const MAX_STEPS = 400;

      for (const t of tasks) {
        const oppDeck = oppDecks[t.oppIndex];
        const harvestOppDecider = harvestOppDeciders[t.oppIndex];
        const makeAdapter = () => createMockAdapter({
          ruleset,
          cards,
          decks: [myDeck, oppDeck],
          seed: t.seed,
          mySeat: t.seat,
          maxTurns,
          opponentDecider: harvestOppDecider,
          mulligan,
        });

        // Pass 1：主对局跑至终局，记录我方每一步动作序列 trace[]
        const trace = [];
        const candCounts = [];
        const ad = makeAdapter();
        mainDecider.reset();
        for (let s = 0; s < MAX_STEPS && !ad.isOver(); s += 1) {
          const st = await ad.readState();
          const acts = enumerateActions(st, ruleset);
          candCounts.push(acts.length);
          let act;
          try {
            act = mainDecider(st);
          } catch {
            deciderErrors += 1;
            act = { type: 'END_TURN' };
          }
          if (!act) act = { type: 'END_TURN' };
          trace.push(act);
          const r = await ad.doAction(act);
          if (!r.ok) {
            rejects += 1;
            await ad.doAction({ type: 'END_TURN' });
            break;
          }
        }
        const mainRes = ad.result();
        rejects += Number(mainRes?.rejects ?? 0);
        deciderErrors += Number(mainRes?.deciderErrors ?? 0);
        if (mainRes?.winner === 'me') wins += 1;
        else if (mainRes?.winner === 'opponent') losses += 1;
        else draws += 1;

        if (trace.length === 0) continue;

        // 均匀挑选最多 forks 个候选数 >= minCand 的关键决策点
        const eligible = [];
        for (let k = 0; k < candCounts.length; k += 1) {
          if (candCounts[k] >= minCand) eligible.push(k);
        }
        if (eligible.length === 0) continue;

        const picks = [];
        const want = Math.min(forks, eligible.length);
        for (let i = 0; i < want; i += 1) {
          const pos = Math.min(eligible.length - 1, Math.floor(((i + 1) / (want + 1)) * eligible.length));
          const k = eligible[pos];
          if (!picks.includes(k)) picks.push(k);
        }

        // Pass 2：对每个选定决策点做同局同种子反事实分叉
        for (let dpLocalIdx = 0; dpLocalIdx < picks.length; dpLocalIdx += 1) {
          const k = picks[dpLocalIdx];
          const pad = makeAdapter();
          let prefixOk = true;
          for (let i = 0; i < k; i += 1) {
            const pr = await pad.doAction(trace[i]);
            if (!pr.ok) {
              prefixOk = false;
              break;
            }
          }
          if (!prefixOk || pad.isOver()) {
            replayFails += 1;
            continue;
          }
          const st = await pad.readState();
          const acts = enumerateActions(st, ruleset);
          if (acts.length < 2) continue;

          let r;
          const items = [];
          if (backend === 'rust') {
            r = rustSearchTurnEnds(st, ctx.rustPayloads, ctx.teOpts, { perFirst: 1 });
            if (!Array.isArray(r.perFirst) || r.perFirst.length < 2) continue;
            for (const entry of r.perFirst) {
              const idx = entry?.firstIndex;
              if (!Number.isInteger(idx) || idx < 0 || idx >= acts.length) continue;
              items.push({ idx, action: acts[idx], v: Number(entry.v ?? -Infinity), moves: entry.moves, endSt: null });
            }
          } else {
            ctx.teLeaf.refresh(st);
            r = enumerateTurnEnds(st, ruleset, { ...ctx.teOpts, perFirst: 1 });
            const pf = r.perFirst;
            if (!(pf instanceof Map) || pf.size < 2) continue;
            for (const [idx, entry] of pf.entries()) {
              if (!Number.isInteger(idx) || idx < 0 || idx >= acts.length || !entry?.st) continue;
              items.push({ idx, action: acts[idx], v: Number(entry.v ?? -Infinity), moves: entry.moves, endSt: entry.st });
            }
          }
          items.sort((a, b) => b.v - a.v);

          const picked = [];
          const seenIdx = new Set();
          const addItem = (it) => {
            if (!it || seenIdx.has(it.idx)) return;
            seenIdx.add(it.idx);
            picked.push(it);
          };
          if (Number.isInteger(r.index)) addItem(items.find((x) => x.idx === r.index));
          for (const it of items) {
            if (picked.length >= topK) break;
            addItem(it);
          }
          const endIt = items.find((x) => x.action?.type === 'END_TURN');
          if (endIt) addItem(endIt);
          if (picked.length < 2) continue;

          const group = [];
          for (const item of picked) {
            let endSt = item.endSt;
            if (!endSt) {
              endSt = st;
              if (Array.isArray(item.moves) && item.moves.length > 0) {
                for (const mv of item.moves) {
                  endSt = applyActionLocally(endSt, mv, ruleset);
                  if (mv?.type === 'END_TURN' || endSt.winner) break;
                }
              } else if (item.action?.type !== 'END_TURN') {
                endSt = applyActionLocally(endSt, item.action, ruleset);
              }
            }
            const vec = Array.from(phiVector(endSt, ctx.harvestOpts));
            const leafPhi = positionValue(endSt, { weights: ctx.harvestOpts.weights, keywords: KEYWORD_VALUE });

            const fad = makeAdapter();
            let fok = true;
            for (let i = 0; i < k; i += 1) {
              const pr = await fad.doAction(trace[i]);
              if (!pr.ok) {
                fok = false;
                break;
              }
            }
            if (!fok) {
              replayFails += 1;
              continue;
            }
            const ar = await fad.doAction(item.action);
            if (!ar.ok) {
              rejects += 1;
              continue;
            }
            forkDecider.reset();
            for (let s = 0; s < MAX_STEPS && !fad.isOver(); s += 1) {
              const fst = await fad.readState();
              let fact;
              try {
                fact = forkDecider(fst);
              } catch {
                deciderErrors += 1;
                fact = { type: 'END_TURN' };
              }
              if (!fact) fact = { type: 'END_TURN' };
              const fr = await fad.doAction(fact);
              if (!fr.ok) {
                rejects += 1;
                break;
              }
            }
            const fres = fad.result();
            if (fres?.winner !== 'me' && fres?.winner !== 'opponent') continue;
            const fy = fres.winner === 'me' ? 1 : 0;
            const hpDiff = Number(fres.health?.me ?? 0) - Number(fres.health?.opponent ?? 0);
            group.push({ vec, leafPhi, y: fy, hpDiff });
          }

          if (group.length < 2) continue;
          const keys = new Set(group.map((g) => `${g.y}|${g.hpDiff}`));
          if (keys.size < 2) {
            noInfoGroups += 1;
            continue;
          }

          const dpid = t.gameIdx * 100 + dpLocalIdx;
          validGroups += 1;
          for (const g of group) {
            samples.push({
              vec: g.vec,
              y: g.y,
              dpid,
              gid: t.gameIdx,
              leafPhi: g.leafPhi,
              hpDiff: g.hpDiff,
            });
          }
        }
      }

      parentPort.postMessage({
        batchId,
        ok: true,
        results: { samples, rejects, deciderErrors, wins, losses, draws, validGroups, noInfoGroups, replayFails },
      });
      return;
    }

    if (msg.cmd === 'pairBatch') {
      const { rosterKey, rosterDecks, meArm, oppArm: pairOppArm, teNodeCap, oppTeNodeCap: pairOppCap, tasks } = msg;
      ensureRoster(rosterKey, rosterDecks);
      const results = [];
      for (const t of tasks) {
        const aDecider = getRosterDecider(t.aIdx, meArm, teNodeCap);
        const bDecider = getRosterDecider(t.bIdx, pairOppArm, pairOppCap);
        const out = await runSingleMatch({
          myDeck: cachedRosterDecks[t.aIdx],
          oppDeck: cachedRosterDecks[t.bIdx],
          myDecider: aDecider,
          oppDecider: bDecider,
          seed: t.seed,
          seat: t.seat,
          mulligan: null,
          collectCards: false,
        });
        results.push({
          matchIdx: t.matchIdx,
          aIdx: t.aIdx,
          bIdx: t.bIdx,
          seat: t.seat,
          ...out,
        });
      }
      parentPort.postMessage({ batchId, ok: true, results });
    }
  } catch (err) {
    parentPort.postMessage({
      batchId,
      ok: false,
      error: err?.stack ?? err?.message ?? String(err),
    });
  }
});
