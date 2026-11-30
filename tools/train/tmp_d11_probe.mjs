// deck 11 组合妖（进化妖）机制探针。
//
// 目的：在花几十分钟采集 pairwise 数据之前，先回答一个问题——
//   「现有 heuristic 到底会不会玩这套牌？」
// 这套牌的制胜链是：
//   T4 操量的安纳提玛·达斯特迪兹（4 费 3/3）→ **进化**取得纹章
//   → 纹章【吟唱_3】自己的回合结束时【连击_3】使**牌组中所有随从 +1/+1**
//   → 抽到被加过身材的疾驰怪（绿风细剑师 / 烟管的罪人 / 离合有终）打脸。
//
// 所以探针量四件事：
//   1. 达斯特迪兹的打出率、进化率（纹章是整条链的入口，不进化=不会玩）
//   2. 我方回合结束时的【连击】分布（纹章门槛是 3，凑不到就白拿）
//   3. 手牌里有没有出现过身材高于卡面的卡（= 牌库 buff 真的落地了）
//   4. 胜负与回合数
//
// 用法：node tools/train/tmp_d11_probe.mjs [--games 30] [--deck 11]
//        [--opp-deck 64] [--max-turns 40] [--trace 1] [--trace-gid 0]
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { positionValue, KEYWORD_VALUE, VALUE } from '../../src/decide/heuristic.js';
import { learnedPhiValue, loadPhiModel, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : d;
};
const GAMES = Number(arg('games', 30));
const DI = Number(arg('deck', 11));
const OPP_DI = Number(arg('opp-deck', 64));
const MAX_TURNS = Number(arg('max-turns', 40));
const TRACE = arg('trace', '') === '1';
const TRACE_GID = Number(arg('trace-gid', 0));
// 我方决策臂：heur = 部署里的单步启发式基线；mix1 = A4 十二步 + Φ+λV 叶子（训好的 V 表）。
const ARM = String(arg('arm', 'heur')).trim();
const PHI_MODEL_PATH = String(arg('phi-model', 'E:/dswork/cardbot/data/phi-learned-d11-pw.json')).trim();
const MIX_LAMBDA = Number(arg('mix-lambda', 1));
// 纹章计价（Φ 的新增静态项）。0 = 逐位等于原启发式基线。
const EMBLEM_W = Number(arg('emblem-weight', 0)) || 0;

const ID = {
  dastur: 10714110, // 操量的安纳提玛·达斯特迪兹 4 费 3/3，进化给纹章
  dashA: 10712110,  // 绿风细剑师 2 费 2/2【连击_3】得疾驰
  dashB: 10914110,  // 烟管的罪人·曲千代 3 费 2/2 超进化后得疾驰
  dashC: 10814110,  // 离合有终·赛德斯&梅希亚 7 费 4/6 自带疾驰
};
const DASH_IDS = new Set([ID.dashA, ID.dashB, ID.dashC]);

const { decks } = await loadDecks();
const deck = decks[DI];
const oppDeck = decks[OPP_DI];
if (!deck || !oppDeck) throw new Error(`deck 缺失: ${DI}/${OPP_DI}`);
const ruleset = await loadRuleset();
const cardsDb = await loadCards();

// 卡面基础身材：用来判定「手牌里这张是不是被纹章喂过」。
const cardList = cardsDb.cards ?? cardsDb.list ?? cardsDb;
const baseStat = new Map();
for (const c of (Array.isArray(cardList) ? cardList : Object.values(cardList))) {
  if (c?.name) baseStat.set(c.name, { atk: Number(c.atk ?? 0), life: Number(c.life ?? 0) });
}

// 我方决策器。--arm heur 就是部署基线（单步启发式 argmax）；
// --arm mix1 换成 A4 的十二步前瞻 + 训好的 V 表当叶值（Φ + λV），与 bench 的 r12mix1 同口径。
const myDecider = (() => {
  if (ARM === 'mix1') {
    const W = resolvePhi(deck);
    const KC = resolvePhiKeyCards(deck);
    const model = loadPhiModel(PHI_MODEL_PATH);
    process.stdout.write(`  [arm] mix1  V表=${PHI_MODEL_PATH}  lambda=${MIX_LAMBDA}\n`);
    const leafW = EMBLEM_W !== 0 ? { ...W, emblemWeight: EMBLEM_W } : W;
    const leafOpts = { weights: leafW, keywords: KEYWORD_VALUE };
    const opts = { weights: leafW, keywords: KEYWORD_VALUE, steps: 12 };
    opts.valueFn = (s) => {
      const v = learnedPhiValue(s, { weights: W, keyCards: KC }, model);
      // 终局硬夹是绝对信号，不能被 λ 稀释：照抄 bench L658 的处理。
      if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
      return positionValue(s, leafOpts) + MIX_LAMBDA * v;
    };
    return (st, rs) => {
      const { actions, scores } = scoreCandidatesRollout(st, rs, opts);
      if (!actions || !actions.length) return { type: 'END_TURN' };
      return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
    };
  }
  process.stdout.write(`  [arm] ${ARM}（单步启发式）  emblemWeight=${EMBLEM_W}\n`);
  const hOpts = EMBLEM_W !== 0 ? { weights: { ...VALUE, emblemWeight: EMBLEM_W } } : undefined;
  return (st, rs) => {
    const { actions, scores } = scoreCandidates(st, rs, 'heuristic', hOpts);
    if (!actions || !actions.length) return { type: 'END_TURN' };
    return actions[argmaxIndex(scores)];
  };
})();

const rows = [];
const turns = [];
const printedTurns = new Set();

for (let gid = 0; gid < GAMES; gid += 1) {
  const ad = createMockAdapter({
    ruleset,
    cards: cardsDb,
    decks: [deck, oppDeck],
    seed: 66001 + gid * 6151,
    gameId: `d11p-${gid}`,
    maxTurns: MAX_TURNS,
    mySeat: gid % 2 === 0 ? 'first' : 'second',
    opponentDecider: myDecider,
  });
  const rec = {
    gid,
    seat: gid % 2 === 0 ? '先' : '后',
    dasturPlay: 0,
    dasturEvolve: 0,
    dasturSuper: 0,
    emblemSeen: 0,        // 我方回合读到时纹章在场的次数
    emblemFirstTurn: -1,
    emblemCdMin: 99,
    comboEndByTurn: {},   // 我方每回合 END_TURN 时的 combo
    handBuffedMax: 0,     // 手牌里出现过的最大「身材超出卡面」点数
    handBuffedSeen: 0,    // 看到过超身材手牌的次数（我方读状态）
    dashPlay: 0,
    dashBuffedPlay: 0,    // 打出时身材已超卡面的疾驰怪次数
    dashStat: [],
    turns: 0,
    result: '?',
    myHp: null,
    oppHp: null,
  };
  let stopReason = 'steps';
  for (let step = 0; step < 1400; step += 1) {
    if (ad.isOver()) { stopReason = 'isOver'; break; }
    const st = await ad.readState();
    const t = Number(st?.turn ?? 0);
    const isMine = st?.activePlayer === 'me';
    rec.turns = Math.max(rec.turns, t);

    if (isMine) {
      const em = Array.isArray(st?.me?.emblems) ? st.me.emblems : [];
      if (em.length) {
        rec.emblemSeen += 1;
        if (rec.emblemFirstTurn < 0) rec.emblemFirstTurn = t;
        for (const e of em) {
          const cd = Number(e?.countdown);
          if (Number.isFinite(cd) && cd < rec.emblemCdMin) rec.emblemCdMin = cd;
        }
      }
      // 手牌身材溢出：纹章把牌库随从 +1/+1 后抽上来，手牌面板会高于卡面。
      for (const c of (st?.me?.hand ?? [])) {
        const base = baseStat.get(c?.name);
        if (!base) continue;
        const dAtk = Number(c?.attack ?? 0) - base.atk;
        const dLife = Number(c?.health ?? 0) - base.life;
        const over = Math.max(dAtk, dLife);
        if (over > 0) {
          rec.handBuffedSeen += 1;
          if (over > rec.handBuffedMax) rec.handBuffedMax = over;
        }
      }
    }

    const cands = [];
    {
      const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic');
      if (isMine && ARM === 'mix1') {
        // 我方换臂：先押 mix1 选出来的那一步，失败再退回启发式排序（对手始终走启发式）。
        const pick = myDecider(st, ruleset);
        if (pick) cands.push(pick);
      }
      if (actions?.length) {
        const order = actions.map((a, i) => ({ a, s: Number.isFinite(scores[i]) ? scores[i] : -1e9 }))
          .sort((x, y) => y.s - x.s)
          .map((o) => o.a);
        for (const a of order) if (!cands.includes(a)) cands.push(a);
      }
    }
    if (!cands.length) { stopReason = 'noCand'; break; }
    let picked = null;
    for (const c of cands) {
      const r = await ad.doAction(c);
      if (r?.ok) { picked = c; break; }
    }
    if (!picked) { stopReason = 'allFail'; break; }

    const comboNow = Number(st?.me?.counters?.combo ?? 0) || 0;
    if (TRACE && gid === TRACE_GID && isMine && !printedTurns.has(t)) {
      printedTurns.add(t);
      const hand = (st?.me?.hand ?? []).map((c) => `${c.name}(${c.cost})`).join(' / ') || '(空)';
      const em = (st?.me?.emblems ?? []).map((e) => `${e.name}#${e.countdown ?? '-'}`).join(',') || '-';
      console.log(`\n--- T${t} combo=${comboNow} 纹章=${em} PP=${st?.me?.resource}/${st?.me?.maxResource}`);
      console.log(`    手牌: ${hand}`);
    }
    if (TRACE && gid === TRACE_GID && isMine) {
      console.log(`    → ${picked.type}${picked.cardId ? ' ' + picked.cardId : ''}${picked.mode ? ' ' + picked.mode : ''}${picked.attackerIndex != null ? ' @' + picked.attackerIndex : ''}`);
    }

    if (picked.type === 'PLAY_CARD') {
      const cid = Number(picked.cardId);
      if (cid === ID.dastur) rec.dasturPlay += 1;
      if (DASH_IDS.has(cid)) {
        rec.dashPlay += 1;
        // 打出那一刻手牌里的面板值（被打出前读到的 st）
        const card = (st?.me?.hand ?? [])[Number(picked.handIndex)];
        const base = baseStat.get(card?.name);
        let over = 0;
        if (base) over = Math.max(Number(card?.attack ?? 0) - base.atk, Number(card?.health ?? 0) - base.life);
        if (over > 0) rec.dashBuffedPlay += 1;
        rec.dashStat.push(`${cid === ID.dashC ? 'C' : cid === ID.dashB ? 'B' : 'A'}:${card?.attack ?? '?'}/${card?.health ?? '?'}${over > 0 ? '(+)' : ''}`);
      }
    }
    if (picked.type === 'EVOLVE') {
      const bd = Array.isArray(st?.me?.board) ? st.me.board : [];
      const u = bd[Number(picked.attackerIndex)];
      const cid = Number(u?.cardId ?? u?.id);
      if (cid === ID.dastur) {
        if (picked.mode === 'super') rec.dasturSuper += 1;
        else rec.dasturEvolve += 1;
      }
    }
    if (picked.type === 'END_TURN' && isMine) {
      rec.comboEndByTurn[t] = comboNow;
    }
  }

  const tail = await ad.readState();
  rec.myHp = Number(tail?.me?.health);
  rec.oppHp = Number(tail?.opponent?.health);
  rec.stop = stopReason;
  if (rec.myHp <= 0 && rec.oppHp <= 0) rec.result = '平';
  else if (rec.oppHp <= 0) rec.result = '胜';
  else if (rec.myHp <= 0) rec.result = '负';
  else rec.result = '未终';
  rows.push(rec);
  for (const [t, v] of Object.entries(rec.comboEndByTurn)) turns.push({ t: Number(t), v: Number(v) });

  if (TRACE && gid === TRACE_GID) {
    console.log(`\n[end] g${gid} ${rec.result} stop=${stopReason} T=${rec.turns} myHp=${rec.myHp} oppHp=${rec.oppHp} 达斯特迪兹 出${rec.dasturPlay}/进化${rec.dasturEvolve}/超${rec.dasturSuper} 纹章seen=${rec.emblemSeen}`);
  }
}

const sum = (a, f) => a.reduce((x, r) => x + f(r), 0);
const n = rows.length;
const win = rows.filter((r) => r.result === '胜').length;
const lose = rows.filter((r) => r.result === '负').length;

console.log(`\n=== deck ${DI} (${deck.name}) vs deck ${OPP_DI} (${oppDeck.name})  ${n} 局 ===`);
console.log(`胜负: 胜 ${win} / 负 ${lose} / 平 ${rows.filter((r) => r.result === '平').length} / 未终 ${rows.filter((r) => r.result === '未终').length}  胜率 ${(100 * win / n).toFixed(2)}%`);
console.log(`\n[1] 达斯特迪兹（纹章入口，4 费 3/3）`);
console.log(`    平均每局打出 ${(sum(rows, (r) => r.dasturPlay) / n).toFixed(2)} 次 | 进化 ${(sum(rows, (r) => r.dasturEvolve) / n).toFixed(2)} 次 | 超进化 ${(sum(rows, (r) => r.dasturSuper) / n).toFixed(2)} 次`);
console.log(`    从未打出过它的局: ${rows.filter((r) => r.dasturPlay === 0).length} / ${n}`);
console.log(`    打出但从不进化的局: ${rows.filter((r) => r.dasturPlay > 0 && r.dasturEvolve + r.dasturSuper === 0).length} / ${n}`);
console.log(`\n[2] 纹章（吟唱_3 + 回合结束【连击_3】）`);
console.log(`    纹章出现过（含超进化给）的局: ${rows.filter((r) => r.emblemSeen > 0).length} / ${n}`);
const firstT = rows.filter((r) => r.emblemFirstTurn > 0).map((r) => r.emblemFirstTurn);
console.log(`    最早获得回合: 均值 ${firstT.length ? (firstT.reduce((a, b) => a + b, 0) / firstT.length).toFixed(2) : '-'} | 最早 ${firstT.length ? Math.min(...firstT) : '-'}`);
const endCombos = turns.map((x) => x.v);
console.log(`\n[3] 回合结束时的【连击】（门槛 3）`);
console.log(`    样本 ${endCombos.length} 个回合 | 均值 ${endCombos.length ? (endCombos.reduce((a, b) => a + b, 0) / endCombos.length).toFixed(2) : '-'}`);
console.log(`    >=3 的回合占比: ${endCombos.length ? (100 * endCombos.filter((v) => v >= 3).length / endCombos.length).toFixed(2) : '-'}%`);
const hist = new Map();
for (const v of endCombos) hist.set(v, (hist.get(v) ?? 0) + 1);
console.log(`    分布: ${[...hist.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}:${v}`).join(' ')}`);
const emBuffed = turns.filter((x) => x.v >= 3).length;
console.log(`\n[4] 牌库 buff 是否落地（手牌身材 > 卡面）`);
console.log(`    看到超身材手牌的局: ${rows.filter((r) => r.handBuffedSeen > 0).length} / ${n}`);
console.log(`    最大溢出: +${Math.max(...rows.map((r) => r.handBuffedMax), 0)}`);
console.log(`\n[5] 疾驰怪（绿风细剑师 2/2 / 曲千代 2/2 / 离合有终 7 费 4/6）`);
console.log(`    平均每局打出 ${(sum(rows, (r) => r.dashPlay) / n).toFixed(2)} 只 | 其中带身材加成打出 ${(sum(rows, (r) => r.dashBuffedPlay) / n).toFixed(2)} 只`);
console.log(`    从未打出疾驰怪的局: ${rows.filter((r) => r.dashPlay === 0).length} / ${n}`);
const statSamples = rows.flatMap((r) => r.dashStat).slice(0, 24);
console.log(`    样本身材: ${statSamples.join(' ')}`);
console.log(`\n[6] 未终局: ${rows.filter((r) => r.result === '未终').length}  | stop 原因: ${
  JSON.stringify(rows.reduce((m, r) => { m[r.stop] = (m[r.stop] ?? 0) + 1; return m; }, {}))}`);
