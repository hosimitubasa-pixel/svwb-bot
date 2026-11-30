// 拉拉土专项对局统计：拉拉安瑟姆出牌回合分布、甜美存在连拍、奇美拉出手、胜率。
// 用法：node tools/train/lala_trace.mjs --deck 153 --opp-deck 129 --games 64 --seed 20272800 [--no-model]
// 双方都走各自卡组的 A7（teProfileForDeck + 各自 V 表），8 核并发。
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const isWorker = process.argv.includes('--worker');
const LALA = 10734110;
const SWEET = 10733110;
const MASTER = 10734120;
const GOV = 10533110;
const CHIM = 11034120;
const cidOf = (c) => Number(c?.cardId ?? c?.id ?? 0);

if (isWorker) {
  process.env.CARDBOT_EVO_TRANSFORM_TARGET = process.env.CARDBOT_EVO_TRANSFORM_TARGET ?? '1';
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
  const { resolveDeployModelPath } = await import('file:///E:/dswork/cardbot/src/decide/deploy.js');
  const { makeMulligan } = await import('file:///E:/dswork/cardbot/src/decide/mulligan.js');

  const ruleset = await loadRuleset();
  const cards = loadCards();
  const deckLib = loadDecks();

  function makeDec(dk, useModel, overrideModel = null, overrideLam = null) {
    const weights = resolvePhi(dk);
    const keyCards = resolvePhiKeyCards(dk);
    const lam = overrideLam !== null
      ? overrideLam
      : (Number.isFinite(Number(dk.phiMixLambda)) ? Number(dk.phiMixLambda) : 0);
    const mp = useModel && lam > 0
      ? (overrideModel || resolveDeployModelPath(deckLib.decks.indexOf(dk)))
      : null;
    const model = mp ? loadPhiModel(mp) : null;
    const leafOpts = { weights, keywords: KEYWORD_VALUE };
    const base = model
      ? (st) => {
          const v = learnedPhiValue(st, { weights, keyCards }, model);
          if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
          return positionValue(st, leafOpts) + lam * v;
        }
      : (st) => positionValue(st, leafOpts);
    const prof = teProfileForDeck(dk);
    const leaf = makeTeLeaf(base, prof);
    const opts = makeTeOpts((st, path) => leaf.valueFn(st, path), { nodeCap: 3000, perFirstCap: 150 });
    return (st) => {
      const acts = enumerateActions(st, ruleset);
      if (!acts.length) return { type: 'END_TURN' };
      leaf.refresh(st);
      const res = enumerateTurnEnds(st, ruleset, opts);
      return res.moves?.[0] ?? acts.find((a) => a.type === 'END_TURN') ?? acts[0];
    };
  }

  process.on('message', async (job) => {
    const { deckIdx, oppIdx, games, seedBase, seatOffset, useModel, mullPreset, modelPath, lamOverride } = job;
    const myDeck = deckLib.decks[deckIdx];
    const oppDeck = deckLib.decks[oppIdx];
    const myDec = makeDec(myDeck, useModel, modelPath ?? null, lamOverride ?? null);
    const oppDec = makeDec(oppDeck, true);
    const mull = mullPreset ? makeMulligan(mullPreset) : null;
    const records = [];
    for (let i = 0; i < games; i++) {
      const mySeat = (i + seatOffset) % 2 === 0 ? 'first' : 'second';
      const ad = createMockAdapter({
        ruleset, cards, decks: [myDeck, oppDeck], seed: seedBase + i, mySeat,
        opponentDecider: (st) => oppDec(st),
        mulligan: mull,
      });
      const lalaPlays = []; // {t, pp}
      const sweetByTurn = {};
      const masterPlays = [];
      const govPlays = [];
      const chimPlays = [];
      let lalaHandTurn = null;
      let lalaAffordTurn = null;
      const trace = [];
      let curT = 0;
      let cur = null;
      let lalaFace = 0;
      let lalaTrade = 0;
      let lalaSeenBoardMax = 0;
      for (let s = 0; s < 800 && !ad.isOver(); s++) {
        const st = await ad.readState();
        const t = Number(st.turn) || 1;
        if (t > 20) break;
        const hand = st.me.hand ?? [];
        if (lalaHandTurn === null && hand.some((c) => cidOf(c) === LALA)) lalaHandTurn = t;
        const act = myDec(st);
        if (t !== curT) {
          curT = t;
          cur = {
            t,
            pp: `${st.me.resource}/${st.me.maxResource}+${st.me.extraPp?.available ? 1 : 0}`,
            sig: (st.me.amulets ?? []).reduce((a, x) => a + (Number(x.stack) || 0), 0),
            emb: (st.me.emblems ?? []).filter((e) => !e.expired).map((e) => e.name).join('|'),
            board: (st.me.board ?? []).map((u) => `${u.name}${u.attack}/${u.health}${u.canAttack === false ? '(不可攻)' : ''}${u.evolved ? 'E' : ''}`).join(','),
            hand: hand.map((c) => `${c.name}(${c.cost})`).join(','),
            foe: (st.opponent.board ?? []).map((u) => `${u.attack}/${u.health}`).join(' '),
            hp: `${st.me.health}-${st.opponent.health}`,
            acts: [],
          };
          trace.push(cur);
        }
        if (cur) {
          if (act.type === 'PLAY_CARD') cur.acts.push(`P:${hand[act.handIndex]?.name}`);
          else if (act.type === 'ATTACK') {
            const u = st.me.board?.[act.attackerIndex ?? act.from];
            const face = act.target === 'leader' || act.target?.type === 'leader' || act.targetIndex == null || act.targetIndex < 0;
            cur.acts.push(`ATK:${u?.name}${u?.attack}${face ? '→脸' : '→怪'}`);
            if (cidOf(u) === LALA) { if (face) lalaFace += Number(u.attack) || 0; else lalaTrade++; }
          } else cur.acts.push(act.type + (act.type === 'EVOLVE' ? (act.mode ?? '') : ''));
        }
        if (act.type === 'PLAY_CARD' || act.type === 'PLAY') {
          const c = hand[act.handIndex];
          const cid = cidOf(c);
          const pp = Number(st.me.resource ?? 0) + (st.me.extraPp?.available && !st.me.extraPp?.usedThisTurn ? 1 : 0);
          if (cid === LALA) lalaPlays.push({ t, pp, cost: c.cost });
          if (cid === SWEET) sweetByTurn[t] = (sweetByTurn[t] ?? 0) + 1;
          if (cid === MASTER) masterPlays.push({ t, cost: c.cost });
          if (cid === GOV) govPlays.push({ t, cost: c.cost });
          if (cid === CHIM) chimPlays.push({ t, cost: c.cost });
        }
        await ad.doAction(act);
      }
      const r = ad.isOver() ? ad.result() : { winner: 'draw' };
      records.push({ seed: seedBase + i, seat: mySeat, win: r.winner === 'me', draw: r.winner === 'draw', lalaPlays, sweetByTurn, masterPlays, govPlays, chimPlays, lalaHandTurn, endTurn: r.turns?.me ?? null, trace, lalaFace, lalaTrade });
    }
    process.send({ records });
    process.exit(0);
  });
} else {
  const argv = process.argv.slice(2);
  const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d; };
  const DECK = Number(arg('deck', 153));
  const OPPS = String(arg('opp-deck', '129')).split(',').map(Number);
  const GAMES = Number(arg('games', 64));
  const SEED = Number(arg('seed', 20272800));
  const MULL = String(arg('mulligan', '')).trim() || null;
  const MODEL_PATH = String(arg('model', '')).trim() || null;
  const LAM_RAW = arg('lambda', '');
  const LAM_OVERRIDE = LAM_RAW === '' ? null : Number(LAM_RAW);
  const useModel = !argv.includes('--no-model');
  const selfFile = fileURLToPath(import.meta.url);
  const t0 = Date.now();
  const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '0.0%');
  const all = [];
  for (const OPP of OPPS) {
    const W = Math.min(8, GAMES);
    const jobs = [];
    let off = 0;
    for (let w = 0; w < W; w++) {
      const cnt = Math.floor(GAMES / W) + (w < GAMES % W ? 1 : 0);
      jobs.push({ deckIdx: DECK, oppIdx: OPP, games: cnt, seedBase: SEED + off, seatOffset: off, useModel, mullPreset: MULL, modelPath: MODEL_PATH, lamOverride: LAM_OVERRIDE });
      off += cnt;
    }
    const recs = [];
    await Promise.all(jobs.map((job) => new Promise((res, rej) => {
      const ch = fork(selfFile, ['--worker'], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'] });
      ch.on('message', (m) => { recs.push(...m.records); res(); });
      ch.on('error', rej);
      ch.send(job);
    })));
    const wins = recs.filter((r) => r.win).length;
    console.log(`vs[${OPP}] ${wins}/${recs.length} (${pct(wins, recs.length)})  先手 ${recs.filter((r) => r.seat === 'first' && r.win).length}/${recs.filter((r) => r.seat === 'first').length}  后手 ${recs.filter((r) => r.seat === 'second' && r.win).length}/${recs.filter((r) => r.seat === 'second').length}`);
    all.push(...recs);
  }
  console.log(`拉拉攻击统计: 打脸总伤 ${all.reduce((a, r) => a + r.lalaFace, 0)}  拉拉攻击随从次数 ${all.reduce((a, r) => a + r.lalaTrade, 0)}`);
  if (argv.includes('--show')) {
    const seat = arg('show-seat', 'first');
    const pick = all.filter((r) => r.seat === seat && r.lalaPlays.length).slice(0, Number(arg('show-n', 2)));
    for (const r of pick) {
      console.log(`\n>>> seed ${r.seed} ${r.seat} win=${r.win} 拉拉首出 T${r.lalaPlays[0].t}`);
      for (const x of r.trace.slice(0, 14)) console.log(`  T${x.t} pp=${x.pp} 印=${x.sig} 纹章=[${x.emb}] 血${x.hp} 敌[${x.foe}]\n     场: ${x.board}\n     手: ${x.hand}\n     动: ${x.acts.join(' > ')}`);
    }
  }
  console.log(`=== deck ${DECK} vs ${OPPS.join(',')}  ${all.length}局 ${((Date.now() - t0) / 1000).toFixed(0)}s  总胜率 ${pct(all.filter((r) => r.win).length, all.length)} ===`);
  for (const seat of ['first', 'second']) {
    const sub = all.filter((r) => r.seat === seat);
    const hist = {};
    let noLala = 0;
    for (const r of sub) {
      if (!r.lalaPlays.length) { noLala++; continue; }
      const t = r.lalaPlays[0].t;
      hist[t] = (hist[t] ?? 0) + 1;
    }
    const winBy = {};
    for (const r of sub) { if (!r.lalaPlays.length) continue; const t = r.lalaPlays[0].t; (winBy[t] ??= [0, 0]); winBy[t][1]++; if (r.win) winBy[t][0]++; }
    const multi2 = sub.filter((r) => r.lalaPlays.length >= 2).length;
    const multi3 = sub.filter((r) => r.lalaPlays.length >= 3).length;
    console.log(`\n[${seat === 'first' ? '先手' : '后手'}] n=${sub.length} 胜率 ${pct(sub.filter((r) => r.win).length, sub.length)}  未打出拉拉=${noLala}  拉拉≥2张=${multi2}  拉拉3连=${multi3}`);
    console.log('  首次打拉拉回合: ' + Object.keys(hist).sort((a, b) => a - b).map((t) => `T${t}:${hist[t]}(胜${winBy[t][0]}/${winBy[t][1]})`).join('  '));
    const handHist = {};
    for (const r of sub) if (r.lalaHandTurn != null) handHist[r.lalaHandTurn] = (handHist[r.lalaHandTurn] ?? 0) + 1;
    console.log('  首次拉拉在手回合: ' + Object.keys(handHist).sort((a, b) => a - b).map((t) => `T${t}:${handHist[t]}`).join('  '));
    const gaps = sub.filter((r) => r.lalaPlays.length && r.lalaHandTurn != null).map((r) => r.lalaPlays[0].t - r.lalaHandTurn);
    console.log(`  在手→打出 平均延迟: ${gaps.length ? (gaps.reduce((a, b) => a + b, 0) / gaps.length).toFixed(2) : '-'} 回合`);
    // 甜美存在：拉拉出后同回合/后续回合连拍
    let chain2 = 0, afterLalaSweet = 0, sweetTot = 0, lalaGames = 0, lalaThenSweetSameTurn = 0;
    for (const r of sub) {
      for (const k of Object.keys(r.sweetByTurn)) { sweetTot += r.sweetByTurn[k]; if (r.sweetByTurn[k] >= 2) chain2++; }
      if (r.lalaPlays.length) {
        lalaGames++;
        const lt = r.lalaPlays[0].t;
        if ((r.sweetByTurn[lt] ?? 0) >= 1) lalaThenSweetSameTurn++;
        for (const k of Object.keys(r.sweetByTurn)) if (Number(k) > lt) afterLalaSweet += r.sweetByTurn[k];
      }
    }
    console.log(`  甜美存在: 总打出 ${sweetTot}  单回合连拍≥2 的回合数 ${chain2}  拉拉当回合同时拍甜美 ${lalaThenSweetSameTurn}/${lalaGames}  拉拉后续回合甜美 ${afterLalaSweet}`);
    const chimN = sub.reduce((a, r) => a + r.chimPlays.length, 0);
    const mastN = sub.reduce((a, r) => a + (r.masterPlays?.length ?? 0), 0);
    const govN = sub.reduce((a, r) => a + (r.govPlays?.length ?? 0), 0);
    console.log(`  可爱杰作打出 ${mastN} 张 (${(mastN / sub.length).toFixed(2)}/局)  元素支配者 ${govN} 张 (${(govN / sub.length).toFixed(2)}/局)  奇美拉 ${chimN} 张 (${(chimN / sub.length).toFixed(2)}/局)`);
  }
}
