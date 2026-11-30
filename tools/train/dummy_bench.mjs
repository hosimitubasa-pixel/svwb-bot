// 离线训练木桩基准测试工具（支持 8 核并发）：
//   - 对手主战者每回合自动回满至当前 maxHealth（无限回血，只认「永久削上限 + 单回合疾驰/直伤 >= 20」真斩杀）
//   - 对手场上常驻 1 只不会攻击的 8/999 无限血量木桩随从（提供送怪触发谢幕/进墓地与法术/战吼合法目标）
//   - 统计 <=10T 真实斩杀率、各回合斩杀分布、混斩方式拆解、错斩检测（手牌理论 >=20 但未打出）、未斩败因复盘
//
// 用法：
//   node tools/train/dummy_bench.mjs --deck 155 --games 100 --max-turn 10 --seed 20270800
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const isWorker = process.argv.includes('--worker');

const DUMMY_CARD_ID = '99999999';
const FOOL_ID = 10534110;
const TATRA_ID = 10834110;
const ARO_ID = 10534120;
const FALCON_ID = 90061130;
const REGRESSION_ID = 90034350; // 宏大的回归
const INHERIT_ID = 10803310;    // 传承的意志
const cidOf = (c) => Number(c?.cardId ?? c?.id ?? 0);

/** 从估值视角屏蔽不会攻击的无限血量木桩随从，避免 AI 陷入「必须硬解 999 血大怪」的假警报；物理合法性与送怪/法术目标完全保留。 */
function stripDummyForEval(st) {
  if (!st || !st.opponent || !Array.isArray(st.opponent.board)) return st;
  const hasDummy = st.opponent.board.some((u) => String(u?.cardId ?? u?.id) === DUMMY_CARD_ID);
  if (!hasDummy) return st;
  return {
    ...st,
    opponent: {
      ...st.opponent,
      board: st.opponent.board.filter((u) => String(u?.cardId ?? u?.id) !== DUMMY_CARD_ID),
    },
  };
}

/**
 * 估算我方当前回合开始时的「理论单回合最高斩杀输出（已削上限 + 本回合可新增削上限 + 可打出疾驰）」，
 * 用于识别「手里已凑齐 >=20 混斩线但 AI 错斩」的情况。
 */
function estimateTheoreticalBurst(st) {
  const me = st?.me ?? {};
  const opp = st?.opponent ?? {};
  const hand = Array.isArray(me.hand) ? me.hand : [];
  const dropped = Math.max(0, 20 - (Number(opp.maxHealth ?? 20) || 20));
  const pp = (Number(me.resource ?? 0) || 0) + (me.extraPp?.available && !me.extraPp?.usedThisTurn ? 1 : 0);
  const canEvo = (Number(me.epRemaining ?? 0) > 0) && (Number(st.turn) >= (st.mySeat === 'second' ? 4 : 5));
  const canSevo = (Number(me.sepRemaining ?? 0) > 0) && (Number(st.turn) >= (st.mySeat === 'second' ? 6 : 7));
  const hasFoolEmblem = (me.emblems ?? []).some((e) => e && !e.expired && String(e.name ?? '').includes('琳库露'));
  const foolInCem = (me.cemetery?.roster ?? me.cemetery ?? []).some?.((x) => Number(x?.cardId ?? x?.id ?? x) === FOOL_ID) || false;

  const fools = hand.filter((c) => cidOf(c) === FOOL_ID);
  const tatras = hand.filter((c) => cidOf(c) === TATRA_ID).map((c) => Number(c.counters?.spellboost ?? 0)).sort((a, b) => b - a);
  const aros = hand.filter((c) => cidOf(c) === ARO_ID).map((c) => Math.max(0, 10 - Number(c.counters?.spellboost ?? 0))).sort((a, b) => a - b);
  const inherits = hand.filter((c) => cidOf(c) === INHERIT_ID);
  const zeroFollowers = hand.filter((c) => {
    const cid = cidOf(c);
    const sb = Number(c.counters?.spellboost ?? 0);
    if (cid === 10832110) return Math.max(0, 5 - sb) === 0;
    if (cid === 10532120) return Math.max(0, 6 - sb) === 0;
    return false;
  });
  // 场上已存活可直接踢脸的随从攻
  const boardFace = (me.board ?? []).filter((u) => u && u.health > 0 && u.canAttack !== false).reduce((s, u) => s + (Number(u.attack) || 0), 0);

  let bestTotal = dropped;
  let bestLine = 'none';

  // 线 1：纯手里琳库露 + 传承召还削上限
  {
    let remPp = pp;
    let emb = hasFoolEmblem;
    let extraDrop = 0;
    for (let k = 0; k < fools.length && remPp >= 1; k++) {
      remPp -= 1;
      if (emb) extraDrop += 2;
      else emb = true;
    }
    if (emb && (foolInCem || fools.length > 0)) {
      for (let k = 0; k < inherits.length && remPp >= 2; k++) {
        remPp -= 2;
        extraDrop += 2;
      }
    }
    if (dropped + extraDrop > bestTotal) {
      bestTotal = dropped + extraDrop;
      bestLine = `愚者连拍(+${extraDrop})`;
    }
  }

  // 线 2：20 增幅坦忒拉 + 宏大的回归(1费双打) + 进化/超进化 + 余费琳库露
  if (tatras.length > 0 && tatras[0] >= 20 && pp >= 7) {
    let remPp = pp - 7;
    const baseAtk = canSevo ? 8 : (canEvo ? 7 : 5);
    const dmg = baseAtk * 2;
    let extraDrop = 0;
    let emb = hasFoolEmblem;
    for (let k = 0; k < fools.length && remPp >= 1; k++) {
      remPp -= 1;
      if (emb) extraDrop += 2;
      else emb = true;
    }
    const tot = dropped + extraDrop + dmg;
    if (tot > bestTotal) {
      bestTotal = tot;
      bestLine = `20增幅拉缇卡双打(${dmg})+削上限(${dropped + extraDrop})`;
    }
  }

  // 线 3：坦忒拉(6费打5) + 0费明越花·阿罗进化变身(4/4疾驰打4，超进化潜在+1) + 余费琳库露
  if (tatras.length > 0 && pp >= 6) {
    // 3a: 单坦忒拉 + 进化/超进化 + 余费琳库露
    {
      let remPp = pp - 6;
      const dmg = canSevo ? 8 : (canEvo ? 7 : 5);
      let extraDrop = 0;
      let emb = hasFoolEmblem;
      for (let k = 0; k < fools.length && remPp >= 1; k++) {
        remPp -= 1;
        if (emb) extraDrop += 2;
        else emb = true;
      }
      const tot = dropped + extraDrop + dmg;
      if (tot > bestTotal) {
        bestTotal = tot;
        bestLine = `拉缇卡(${dmg})+削上限(${dropped + extraDrop})`;
      }
    }
    // 3b: 坦忒拉 + 明越花·阿罗进化/超进化点己方另一随从变4/4疾驰
    if (aros.length > 0 && (canEvo || canSevo)) {
      const aroCost = aros[0];
      const hasFodder = (me.board ?? []).some((u) => u && u.health > 0) || zeroFollowers.length > 0 || fools.length > 0;
      const fodderCost = (me.board ?? []).some((u) => u && u.health > 0) || zeroFollowers.length > 0 ? 0 : 1;
      if (hasFodder && pp >= 6 + aroCost + fodderCost) {
        let remPp = pp - 6 - aroCost - fodderCost;
        let extraDrop = 0;
        let emb = hasFoolEmblem;
        const usedFoolAsFodder = fodderCost === 1 && fools.length > 0;
        if (usedFoolAsFodder) {
          if (emb) extraDrop += 2; else emb = true;
        }
        const remFools = usedFoolAsFodder ? fools.length - 1 : fools.length;
        for (let k = 0; k < remFools && remPp >= 1; k++) {
          remPp -= 1;
          if (emb) extraDrop += 2; else emb = true;
        }
        const dmg = 5 + 4 + (canSevo ? 1 : 0); // 拉缇卡5 + 壮丽大神隼4 (+超进化撞死潜在1)
        const tot = dropped + extraDrop + dmg;
        if (tot > bestTotal) {
          bestTotal = tot;
          bestLine = `阿罗变隼(${canSevo ? '4+1' : '4'})+拉缇卡(5)+削上限(${dropped + extraDrop})`;
        }
      }
    }
  }

  return { total: bestTotal, line: bestLine, dropped };
}

if (isWorker) {
  process.env.CARDBOT_EVO_TRANSFORM_TARGET = '1';
  const { loadCards } = await import('file:///E:/dswork/cardbot/src/knowledge/cards.js');
  const { loadDecks } = await import('file:///E:/dswork/cardbot/src/knowledge/decks.js');
  const { loadRuleset } = await import('file:///E:/dswork/cardbot/src/knowledge/ruleset.js');
  const { createMockAdapter } = await import('file:///E:/dswork/cardbot/src/adapter/mock-game.js');
  const { enumerateActions } = await import('file:///E:/dswork/cardbot/src/core/legality.js');
  const { enumerateTurnEnds } = await import('file:///E:/dswork/cardbot/src/decide/turn-ends.js');
  const { makeTeLeaf, makeTeOpts, teProfileForDeck } = await import('file:///E:/dswork/cardbot/tools/train/te-defaults.mjs');
  const { resolvePhi, resolvePhiKeyCards } = await import('file:///E:/dswork/cardbot/src/decide/deck-phi.js');
  const { KEYWORD_VALUE, positionValue } = await import('file:///E:/dswork/cardbot/src/decide/heuristic.js');
  const { loadPhiModel, learnedPhiValue, PHI_LEARNED_TERMINAL } = await import('file:///E:/dswork/cardbot/src/decide/phi-learned.js');
  const { makeMulligan } = await import('file:///E:/dswork/cardbot/src/decide/mulligan.js');

  const ruleset = await loadRuleset();
  const cards = loadCards();
  const deckLib = loadDecks();

  function makeDummyMyDec(dk, modelPath = null, lam = 0, nodeCap = 3000, perFirstCap = 150) {
    const weights = resolvePhi(dk);
    const keyCards = resolvePhiKeyCards(dk);
    const model = modelPath && lam > 0 ? loadPhiModel(modelPath) : null;
    const leafOpts = { weights, keywords: KEYWORD_VALUE };
    const rawBaseFn = (model && lam > 0)
      ? (st) => {
          const v = learnedPhiValue(st, { weights, keyCards }, model);
          if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
          return positionValue(st, leafOpts) + lam * v;
        }
      : (st) => positionValue(st, leafOpts);

    // 木桩模式下存在合法的法术目标（训练木桩），关掉 wasteSpellW 避免 AI 把点木桩刷增幅的 1 费暴风破/0 费魔弹当空场废牌重罚
    const prof = { ...teProfileForDeck(dk), wasteSpellW: 0 };
    const leaf = makeTeLeaf((st) => rawBaseFn(stripDummyForEval(st)), prof);
    const evalValueFn = (st, path) => leaf.valueFn(stripDummyForEval(st), path);
    const opts = makeTeOpts(evalValueFn, {
      nodeCap,
      perFirstCap,
      ...(prof.foolSevoBeforeDrawW ? { trackSevoOrder: true } : {}),
    });

    return (st) => {
      const acts = enumerateActions(st, ruleset);
      if (!acts.length) return { type: 'END_TURN' };
      leaf.refresh(stripDummyForEval(st));
      const res = enumerateTurnEnds(st, ruleset, opts);
      return res.moves?.[0] ?? acts.find((a) => a.type === 'END_TURN') ?? acts[0];
    };
  }

  function fmtAct(a, st) {
    if (!a) return 'NONE';
    if (a.type === 'END_TURN') return 'END_TURN';
    if (a.type === 'USE_EXTRA_PP' || a.type === 'EXTRA_PP') return 'EXTRA_PP';
    if (a.type === 'PLAY_CARD' || a.type === 'PLAY') {
      const c = st.me.hand?.[a.handIndex];
      const sb = c?.counters?.spellboost ?? 0;
      const modeStr = a.modeIndex != null ? `[m${a.modeIndex}]` : '';
      return `PLAY ${c?.name ?? a.cardId}(${c?.cost ?? '?'}c${sb ? `,sb${sb}` : ''})${modeStr}`;
    }
    if (a.type === 'EVOLVE') {
      const idx = a.attackerIndex ?? a.boardIndex ?? a.index;
      const u = st.me.board?.[idx];
      const isSuper = a.mode === 'super' || a.superEvolve === true;
      const tgt = a.targetIndex != null ? `->morph(${a.targetZone ?? 'foe'}:${a.targetIndex})` : '';
      return `${isSuper ? 'SEVO' : 'EVO'} ${u?.name ?? idx}${tgt}`;
    }
    if (a.type === 'ATTACK') {
      const u = st.me.board?.[a.attackerIndex ?? a.from];
      const isFace = a.target === 'leader' || a.target?.type === 'leader' || a.targetIndex == null || a.targetIndex < 0;
      return `ATK ${u?.name ?? a.attackerIndex}(${u?.attack}/${u?.health})->${isFace ? 'FACE' : 'DUMMY'}`;
    }
    if (a.type === 'ACTIVATE' || a.type === 'ACTIVATE_AMULET') {
      const am = st.me.amulets?.[a.amuletIndex ?? a.index];
      return `ACT ${am?.name ?? a.amuletIndex ?? a.index}`;
    }
    return a.type;
  }

  process.on('message', async (job) => {
    const { deckIdx, games, maxTurn, seedBase, seatOffset, mullPreset, modelPath, lam, nodeCap, perFirstCap, clearMyBoard } = job;
    const myDeck = deckLib.decks[deckIdx];
    const oppDeck = deckLib.decks[deckIdx]; // 对手永不出牌，牌库任意合法40张即可
    const mull = makeMulligan(mullPreset);
    const records = [];

    for (let i = 0; i < games; i++) {
      const mySeat = (i + seatOffset) % 2 === 0 ? 'first' : 'second';
      let ad = null;
      const oppDecider = () => {
        if (ad) {
          ad.syncTrainingDummy('opponent', { healToMax: true, attack: 8, health: 999 });
          if (clearMyBoard) ad.destroyBoard('me');
        }
        return { type: 'END_TURN' };
      };
      ad = createMockAdapter({
        ruleset, cards, decks: [myDeck, oppDeck],
        seed: seedBase + i, mySeat,
        opponentDecider: oppDecider,
        mulligan: mull,
      });
      // 开局立刻同步木桩（g.sides 使用 'opponent' 键）
      ad.syncTrainingDummy('opponent', { healToMax: true, attack: 8, health: 999 });

      const myDec = makeDummyMyDec(myDeck, modelPath, lam, nodeCap, perFirstCap);

      let washed = false, washTurn = null;
      let lethal = false, lethalTurn = null, lethalType = 'NONE';
      let lethalDropped = 0, lethalBurst = 0;
      let missedLethalTurn = null, missedLethalLine = null;
      let maxTatraSb = 0, maxAroSb = 0;
      let totalFoolsPlayed = 0, totalYoyinSuicided = 0, totalOverdraws = 0;
      let prevTurn = 0, turnStartOppHp = 20, turnStartOppMax = 20;
      let turnFaceDmg = 0;
      let turnStormDmg = 0;
      let turnUsedTatra = false, turnUsedRegression = false, turnUsedAroMorph = false;
      let wash20Count = 0;
      let prevDeck = null, prevHand = null;
      const trace = [];
      let curTrace = null;

      for (let s = 0; s < 600 && !ad.isOver(); s++) {
        // 确保每回合木桩随从始终在线
        const st = await ad.readState();
        const t = Number(st.turn) || 1;
        if (t > maxTurn) break;

        if (t !== prevTurn) {
          // 结算进入新我方回合：确保木桩主战者满血至当前上限、木桩随从满血 8/999
          ad.syncTrainingDummy('opponent', { healToMax: true, attack: 8, health: 999 });
          const fresh = await ad.readState();
          prevTurn = t;
          turnStartOppHp = Number(fresh.opponent.health ?? 20);
          turnStartOppMax = Number(fresh.opponent.maxHealth ?? 20);
          turnFaceDmg = 0;
          turnStormDmg = 0;
          turnUsedTatra = false;
          turnUsedRegression = false;
          turnUsedAroMorph = false;

          // 检测理论斩杀潜力
          const theo = estimateTheoreticalBurst(fresh);
          if (theo.total >= 20 && missedLethalTurn === null) {
            missedLethalTurn = t;
            missedLethalLine = `${theo.line} (估${theo.total})`;
          }

          if (curTrace) trace.push(curTrace);
          curTrace = {
            t,
            opp: `${fresh.opponent.health}/${fresh.opponent.maxHealth}`,
            pp: `${fresh.me.resource}/${fresh.me.maxResource}`,
            ep: `${fresh.me.epRemaining ?? 0}/${fresh.me.sepRemaining ?? 0}`,
            deck: fresh.me.deckCount,
            add: fresh.me.deckAddedCount ?? 0,
            hand: (fresh.me.hand ?? []).map((c) => `${c.name}(${c.cost}${c.counters?.spellboost ? `,sb${c.counters.spellboost}` : ''})`),
            acts: [],
          };
          // 用同步后的 fresh 重新读取
          prevDeck = Number(fresh.me.deckCount ?? 0);
          prevHand = (fresh.me.hand ?? []).length;
          continue;
        }

        const hand = st.me.hand ?? [];
        if (prevDeck !== null && prevHand !== null) {
          const drawn = Math.max(0, prevDeck - (st.me.deckCount ?? prevDeck));
          if (drawn > 0) totalOverdraws += Math.max(0, drawn - Math.max(0, 9 - prevHand));
        }
        if (Number(st.me.deckAddedCount ?? 0) >= 10 && !washed) {
          washed = true;
          washTurn = t;
        }
        for (const c of hand) {
          const cid = cidOf(c);
          const sb = Number(c.counters?.spellboost ?? 0);
          if (cid === TATRA_ID && sb > maxTatraSb) maxTatraSb = sb;
          if (cid === ARO_ID && sb > maxAroSb) maxAroSb = sb;
        }

        const hpBefore = Number(st.opponent.health ?? 20);
        const maxBefore = Number(st.opponent.maxHealth ?? 20);

        if (Number(st.me.deckAddedCount ?? 0) >= 20) wash20Count = 1;
        let actIsStormFace = false;
        const act = myDec(st);
        if (curTrace) curTrace.acts.push(fmtAct(act, st));

        if (act.type === 'PLAY_CARD' || act.type === 'PLAY') {
          const c = hand[act.handIndex];
          const cid = cidOf(c);
          if (cid === FOOL_ID) totalFoolsPlayed++;
          if (cid === TATRA_ID) turnUsedTatra = true;
          if (cid === REGRESSION_ID) turnUsedRegression = true;
        } else if (act.type === 'EVOLVE') {
          const idx = act.attackerIndex ?? act.boardIndex ?? act.index;
          const u = st.me.board?.[idx];
          if (cidOf(u) === ARO_ID && act.targetZone === 'own') turnUsedAroMorph = true;
        } else if (act.type === 'ATTACK') {
          const u = st.me.board?.[act.attackerIndex ?? act.from];
          const isFace = act.target === 'leader' || act.target?.type === 'leader' || act.targetIndex == null || act.targetIndex < 0;
          if (!isFace && cidOf(u) === 10532120) totalYoyinSuicided++;
          if (isFace && (cidOf(u) === TATRA_ID || cidOf(u) === FALCON_ID || (u?.keywords ?? []).includes('疾驰') || (u?.grants ?? []).includes('storm'))) {
            actIsStormFace = true;
          }
        }

        prevDeck = Number(st.me.deckCount ?? 0);
        prevHand = hand.length;
        await ad.doAction(act);

        const after = await ad.readState();
        const hpAfter = Number(after.opponent.health ?? 0);
        const maxAfter = Number(after.opponent.maxHealth ?? 0);
        // 计算非上限削减导致的纯打脸伤害（防止因上限削减自动扣当前血被重复计算）
        const hpIfOnlyMaxDrop = Math.min(hpBefore, maxAfter);
        const pureFaceThisAct = Math.max(0, hpIfOnlyMaxDrop - hpAfter);
        turnFaceDmg += pureFaceThisAct;
        if (actIsStormFace || act.type === 'PLAY_CARD') turnStormDmg += pureFaceThisAct;

        const droppedNow = Math.max(0, 20 - maxAfter);
        if ((hpAfter <= 0 || droppedNow + turnFaceDmg >= 20) && t <= maxTurn) {
          lethal = true;
          lethalTurn = t;
          lethalDropped = droppedNow;
          lethalBurst = turnFaceDmg;
          const isStrictStorm = droppedNow + turnStormDmg >= 20;
          if (droppedNow >= 20) lethalType = '纯削上限0杀';
          else if (turnUsedRegression) lethalType = '20增幅拉缇卡双打混斩';
          else if (turnUsedAroMorph && turnUsedTatra) lethalType = '阿罗变隼+拉缇卡混斩';
          else if (turnUsedTatra && isStrictStorm) lethalType = '拉缇卡疾驰+削上限混斩';
          else if (turnUsedAroMorph && isStrictStorm) lethalType = '阿罗变隼+削上限混斩';
          else if (isStrictStorm) lethalType = '纯疾驰/直伤+削上限混斩';
          else lethalType = '含站场随从蹭血斩(非纯疾驰)';
          if (curTrace) curTrace.end = `LETHAL! 削上限=${droppedNow} + 疾驰直伤=${turnStormDmg} (总脸伤=${turnFaceDmg})`;
          break;
        }
        if (act.type === 'END_TURN' && curTrace) {
          curTrace.end = `opp=${hpAfter}/${maxAfter} 削上限=${droppedNow} 本回合脸伤=${turnFaceDmg}`;
        }
      }

      if (curTrace) trace.push(curTrace);
      const end = await ad.readState();
      const finalDropped = Math.max(0, 20 - (Number(end.opponent.maxHealth ?? 20) || 0));
      const actuallyMissed = !lethal && missedLethalTurn !== null;

      records.push({
        seed: seedBase + i,
        seat: mySeat,
        lethal,
        lethalTurn,
        lethalType,
        lethalDropped,
        lethalBurst,
        finalDropped,
        washed,
        washTurn,
        wash20Count,
        maxTatraSb,
        maxAroSb,
        totalFoolsPlayed,
        totalYoyinSuicided,
        totalOverdraws,
        actuallyMissed,
        missedLethalTurn,
        missedLethalLine,
        trace,
      });
    }

    process.send({ records });
    process.exit(0);
  });
} else {
  const argv = process.argv.slice(2);
  const arg = (n, d) => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
  };
  const DECK_IDX = Number(arg('deck', 155));
  const GAMES = Number(arg('games', 100));
  const MAX_TURN = Number(arg('max-turn', 10));
  const SEED = Number(arg('seed', 20270800));
  const MULL = String(arg('mulligan', 'foolTatra'));
  const MODEL_PATH = String(arg('model', '')).trim() || null;
  const LAM = Number(arg('lambda', 0));
  const NODE_CAP = Number(arg('node-cap', 3000));
  const PER_FIRST_CAP = Number(arg('per-first-cap', 150));
  const CLEAR_MY_BOARD = argv.includes('--clear-my-board');

  const WORKERS = Math.min(8, Math.max(1, GAMES));
  const baseChunk = Math.floor(GAMES / WORKERS);
  const rem = GAMES % WORKERS;
  const jobs = [];
  let off = 0;
  for (let w = 0; w < WORKERS; w++) {
    const cnt = baseChunk + (w < rem ? 1 : 0);
    jobs.push({
      deckIdx: DECK_IDX, games: cnt, maxTurn: MAX_TURN,
      seedBase: SEED + off, seatOffset: off,
      mullPreset: MULL, modelPath: MODEL_PATH, lam: LAM,
      nodeCap: NODE_CAP, perFirstCap: PER_FIRST_CAP, clearMyBoard: CLEAR_MY_BOARD,
    });
    off += cnt;
  }

  const selfFile = fileURLToPath(import.meta.url);
  const t0 = Date.now();
  const all = [];
  await Promise.all(jobs.map((job) => new Promise((resolve, reject) => {
    const child = fork(selfFile, ['--worker'], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'] });
    child.on('message', (m) => { all.push(...m.records); resolve(); });
    child.on('error', reject);
    child.send(job);
  })));

  const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '0.0%');
  const avg = (arr, fn) => (arr.length ? arr.reduce((s, r) => s + fn(r), 0) / arr.length : 0);
  const kills = all.filter((r) => r.lethal);
  const fails = all.filter((r) => !r.lethal);
  const missed = fails.filter((r) => r.actuallyMissed);

  console.log(`=== [deck ${DECK_IDX}] 无限血量木桩${CLEAR_MY_BOARD ? '[严苛清我场纯手牌OTK]' : ''} <=${MAX_TURN}T 斩杀基准测试 (${GAMES}局, ${((Date.now() - t0) / 1000).toFixed(1)}s) ===`);
  console.log(`<= ${MAX_TURN}T 真实斩杀率: ${kills.length}/${GAMES} (${pct(kills.length, GAMES)}) | 其中严格纯疾驰+削上限斩: ${kills.filter((r) => r.lethalType !== '含站场随从蹭血斩(非纯疾驰)').length}/${GAMES} | 均斩杀回合: T${avg(kills, (r) => r.lethalTurn).toFixed(2)} | 双洗20张局数: ${all.filter((r) => r.wash20Count).length}/${GAMES}`);
  for (const seat of ['first', 'second']) {
    const sub = all.filter((r) => r.seat === seat);
    const sk = sub.filter((r) => r.lethal);
    console.log(`  ${seat === 'first' ? '先手' : '后手'}: ${sk.length}/${sub.length} (${pct(sk.length, sub.length)}) | 均斩杀 T${avg(sk, (r) => r.lethalTurn).toFixed(2)} | 洗10=${sub.filter((r) => r.washed).length}/${sub.length} (均T${avg(sub.filter((r) => r.washed), (r) => r.washTurn).toFixed(2)})`);
  }

  console.log('\n--- 1. 斩杀回合分布 ---');
  for (let t = 6; t <= MAX_TURN; t++) {
    const cnt = kills.filter((r) => r.lethalTurn === t).length;
    const bar = '#'.repeat(Math.round((cnt / GAMES) * 40));
    console.log(`  T${String(t).padStart(2)}: ${String(cnt).padStart(3)}/${GAMES} (${pct(cnt, GAMES).padStart(5)}) ${bar}`);
  }
  console.log(`  >${MAX_TURN}T(未斩): ${String(fails.length).padStart(3)}/${GAMES} (${pct(fails.length, GAMES).padStart(5)})`);

  console.log('\n--- 2. 斩杀方式拆解 (共 ' + kills.length + ' 场斩杀) ---');
  const byType = new Map();
  for (const r of kills) byType.set(r.lethalType, (byType.get(r.lethalType) ?? 0) + 1);
  for (const [tp, cnt] of [...byType.entries()].sort((a, b) => b[1] - a[1])) {
    const sub = kills.filter((r) => r.lethalType === tp);
    console.log(`  ${tp.padEnd(22)}: ${String(cnt).padStart(3)} (${pct(cnt, kills.length).padStart(5)}) | 均T${avg(sub, (r) => r.lethalTurn).toFixed(2)} | 均削上限=${avg(sub, (r) => r.lethalDropped).toFixed(1)} + 均疾驰=${avg(sub, (r) => r.lethalBurst).toFixed(1)}`);
  }

  console.log('\n--- 3. 关键运营效率指标 (斩杀局 vs 未斩局) ---');
  for (const [lb, sub] of [['斩杀局', kills], ['未斩局', fails]]) {
    const wsub = sub.filter((r) => r.washed);
    console.log(`  [${lb}] (n=${sub.length}) 洗10=${wsub.length}/${sub.length} (${pct(wsub.length, sub.length)}, 均T${avg(wsub, (r) => r.washTurn).toFixed(2)}) | 终局削上限=${avg(sub, (r) => r.finalDropped).toFixed(1)} | 均打愚者=${avg(sub, (r) => r.totalFoolsPlayed).toFixed(2)} | 坦忒拉最高增幅=${avg(sub, (r) => r.maxTatraSb).toFixed(1)} | 阿罗最高增幅=${avg(sub, (r) => r.maxAroSb).toFixed(1)} | 余韵送木桩=${avg(sub, (r) => r.totalYoyinSuicided).toFixed(2)} | 爆牌=${avg(sub, (r) => r.totalOverdraws).toFixed(2)}`);
  }
  console.log(`  疑似错斩局 (手牌理论>=20但未在<=${MAX_TURN}T打出): ${missed.length}/${fails.length} (${pct(missed.length, GAMES)} of total)`);

  // 展示 2 场混斩成功局 + 2 场未斩/错斩局复盘
  const showTrace = (title, r) => {
    if (!r) return;
    console.log(`\n>>> [${title}] seed=${r.seed} | ${r.seat} | lethal=${r.lethal}(T${r.lethalTurn ?? '-'} ${r.lethalType}) | 洗10=${r.washed}(T${r.washTurn ?? '-'}) | 末削上限=${r.finalDropped} | 坦最高sb=${r.maxTatraSb} | 疑似错斩=${r.actuallyMissed ? `T${r.missedLethalTurn}:${r.missedLethalLine}` : '无'}`);
    for (const tr of r.trace) {
      console.log(`  T${tr.t} [木桩${tr.opp} PP${tr.pp} EP${tr.ep} 牌库${tr.deck} 洗${tr.add}]`);
      console.log(`     手牌: ${tr.hand.join(', ')}`);
      console.log(`     动作: ${tr.acts.join(' -> ')}`);
      if (tr.end) console.log(`     结算: ${tr.end}`);
    }
  };
  const comboKill = kills.find((r) => r.lethalType !== '纯削上限0杀');
  const fastKill = kills.slice().sort((a, b) => a.lethalTurn - b.lethalTurn)[0];
  showTrace('最快斩杀样例', fastKill);
  if (comboKill && comboKill !== fastKill) showTrace('疾驰混斩样例', comboKill);
  if (missed.length) showTrace('错斩样例', missed[0]);
  const pureFail = fails.find((r) => !r.actuallyMissed);
  if (pureFail) showTrace('10T未斩样例', pureFail);
}
