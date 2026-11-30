// deck 64「愚者增幅」制胜链条度量：统计每局离「6 张愚者（3 本体 + 3 复活）→ 上限 10
// → 655(5) + 超进化明月花(5) = 10 斩杀」还差多远，以及第二条线「655 刷 20 增幅」的进展。
// 用法：node tools/train/tmp_d64_chain.mjs [--games 8] [--deck 64] [--opp-deck 10]
//        [--max-turns 30] [--dump-hand-keys 1]
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { weightsOf } from '../../src/decide/heuristic.js';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : d;
};
const GAMES = Number(arg('games', 8));
const DI = Number(arg('deck', 64));
const OI = Number(arg('opp-deck', 10));
const MAX_TURNS = Number(arg('max-turns', 30));
const DUMP_HAND_KEYS = arg('dump-hand-keys', '') === '1';
const PROBE_WILL = arg('probe-will', '') === '1';
const PROBE_LIMIT = Number(arg('probe-limit', 12));
// 强制探针（lesson 58 的 forced-choice）：只要候选里有【亡者召还_2】(m1) 就无条件选它，
// 用来把「复活路线本身值多少」和「评分器没给它分」两件事分开。
const FORCE_M1 = arg('force-will-m1', '') === '1';
// 上限损失权重覆盖（0 = 保持现状）。用来量出 m1 要多少权重才能压过 m0。
const MAXHP_W = arg('maxhp-weight', '');
const MAXHP_OVR = MAXHP_W === '' ? null : Number(MAXHP_W);
const HEUR_OPTS = MAXHP_OVR === null
  ? undefined
  : { weights: { ...weightsOf({}), oppMaxHpWeight: MAXHP_OVR } };

// 本卡组的关键 id（见 data/decks 第 64 套牌表）。
const ID = {
  fool: 10534110,        // 漫步的《愚者》·琳库露 1 费 1/1，入场曲削对手上限
  will: 10803310,        // 传承的意志 2 费【模式】m0 随机3伤 / m1 亡者召还_2 / m2 全场+1/+0
  t656: 10834110,        // 恩爱的大地·坦忒拉&拉缇卡 6 费 5/5 疾驰，X≥10 苍奏之四 / X≥20 宏大的回归
  moon: 10534120,        // 明越花·阿罗，进化 → 壮丽大神隼 4/4 疾驰
};

const ruleset = await loadRuleset();
const cardsDb = loadCards();
const decks = loadDecks().decks;
const deck = decks[DI];
const oppDeck = decks[OI];

const heurDecider = (st, rs) => {
  const { actions, scores } = scoreCandidates(st, rs, 'heuristic', HEUR_OPTS);
  if (!actions || !actions.length) return null;
  return actions[argmaxIndex(scores)];
};

let handKeysDumped = false;
let probeLeft = PROBE_LIMIT;
let t656DumpLeft = 6;
const rows = [];
for (let gid = 0; gid < GAMES; gid += 1) {
  const ad = createMockAdapter({
    ruleset,
    cards: cardsDb,
    decks: [deck, oppDeck],
    seed: 20260101 + gid * 7919,
    gameId: `ch-${gid}`,
    maxTurns: MAX_TURNS,
    mySeat: gid % 2 === 0 ? 'first' : 'second',
    opponentDecider: heurDecider,
  });
  const rec = {
    gid,
    seat: gid % 2 === 0 ? '先' : '后',
    fool: 0,
    foolTurns: [],
    revive: 0,          // 传承的意志 m1 次数
    willNoTarget: 0,    // 手上有意志、但墓地没有 ≤2 费目标 的次数（复活断链的根因计数）
    plays: {},          // cardId -> 打出次数（验证「解场溢出」的行动分布）
    nameOfTried: {},
    evolveById: {},     // cardId -> 被进化次数（含普通进化与超进化）
    evolveName: {},
    myBoardSum: 0,      // 我方场面随从·回合累计
    oppBoardSum: 0,     // 对手场面随从·回合累计
    foolAliveSum: 0,    // 愚者在场·回合累计（>0 说明愚者没被送掉，复活无目标）
    samples: 0,         // 采样回合数
    earlyOppHp: null,   // T1-T4 对手血量最低值（检验「前期不抢血」）
    willMode: [0, 0, 0],
    superTurn: -1,
    superOnFool: 0,
    t656Played: 0,
    t656MaxX: 0,
    oppMaxHpMin: 20,
    turns: 0,
    winner: '?',
    myHp: null,
  };
  for (let step = 0; step < 500; step += 1) {
    if (ad.isOver()) break;
    const st = await ad.readState();
    const t = Number(st?.turn ?? 0);
    rec.turns = Math.max(rec.turns, t);
    const omh = Number(st?.opponent?.maxHealth);
    if (Number.isFinite(omh)) rec.oppMaxHpMin = Math.min(rec.oppMaxHpMin, omh);
    // 「解场溢出、不留场面」与「愚者是否被送掉」两条逻辑的直接量化。
    // 愚者只有离场进墓地才给亡者召还提供目标；若它一直站场，复活链必然断。
    const myBd = Array.isArray(st?.me?.board) ? st.me.board : [];
    const opBd = Array.isArray(st?.opponent?.board) ? st.opponent.board : [];
    rec.myBoardSum += myBd.length;
    rec.oppBoardSum += opBd.length;
    rec.foolAliveSum += myBd.filter((u) => Number(u?.cardId ?? u?.id) === ID.fool).length;
    rec.samples += 1;
    // 「前期不用抢血，因为愚者减上限」：记录 T1-T4 对手血量最低值，
    // 若明显低于 20 说明 AI 在前期就把伤害丢脸上了，与打法要求不符。
    const ohp = Number(st?.opponent?.health);
    if (t <= 4 && Number.isFinite(ohp)) {
      rec.earlyOppHp = rec.earlyOppHp == null ? ohp : Math.min(rec.earlyOppHp, ohp);
    }
    if (DUMP_HAND_KEYS && !handKeysDumped) {
      const h = Array.isArray(st?.me?.hand) ? st.me.hand : [];
      console.log(`[hand 字段] 张数=${h.length} keys=${h.length ? Object.keys(h[0]).join(',') : '(空)'}`);
      for (const c of h) {
        const cid = c?.cardId ?? c?.id;
        if (Number(cid) === ID.t656) console.log(`  t656 对象=${JSON.stringify(c)}`);
      }
      handKeysDumped = true;
    }
    // 手牌里 655 的增幅累积（X）读数
    const h = Array.isArray(st?.me?.hand) ? st.me.hand : [];
    for (const c of h) {
      const cid = Number(c?.cardId ?? c?.id);
      if (cid !== ID.t656) continue;
      if (DUMP_HAND_KEYS && t656DumpLeft > 0) {
        t656DumpLeft -= 1;
        console.log(`  [t656 T${t}] counters=${JSON.stringify(c?.counters)} cost=${c?.cost}/${c?.originalCost} attack=${c?.attack} keyList=${Object.keys(c ?? {}).join(',')}`);
      }
      const xs = [
        c?.x, c?.counters?.spellboost, c?.spellboost, c?.boost,
        c?.counters?.X, c?.state?.x,
      ].map(Number).filter((n) => Number.isFinite(n));
      for (const v of xs) rec.t656MaxX = Math.max(rec.t656MaxX, v);
    }
    let picked = heurDecider(st, ruleset);
    if (!picked) break;
    // 强制探针：候选里有 m1 就选 m1，其余决策完全不变（单变量）。
    if (FORCE_M1 && Number(picked?.cardId) !== ID.will) {
      const { actions } = scoreCandidates(st, ruleset, 'heuristic', HEUR_OPTS);
      const m1 = actions.find((a) => Number(a?.cardId) === ID.will && a?.modeIndex === 1);
      if (m1) picked = m1;
    }
    // 探针：手上有传承的意志、且墓地已有 ≤2 费随从时，看 m1 到底有没有进候选列表。
    if (PROBE_WILL && probeLeft > 0) {
      const hh = Array.isArray(st?.me?.hand) ? st.me.hand : [];
      const hasWill = hh.some((c) => Number(c?.cardId ?? c?.id) === ID.will);
      const grave = Array.isArray(st?.me?.cemetery?.entries) ? st.me.cemetery.entries : [];
      const elig = grave.filter((e) => Number(e?.cost) <= 2);
      if (hasWill && elig.length === 0) rec.willNoTarget += 1;
      if (hasWill && elig.length > 0) {
        probeLeft -= 1;
        const { actions, scores, nexts } = scoreCandidates(st, ruleset, 'heuristic', HEUR_OPTS);
        const w = actions
          .map((a, i) => ({ a, s: Number(scores?.[i] ?? NaN), cap: Number(nexts?.[i]?.opponent?.maxHealth ?? NaN) }))
          .filter((r) => Number(r.a?.cardId) === ID.will);
        console.log(
          `  [探针 T${t}] 意志候选 ${w.length} 个：`
          + `${w.map((r) => `m${r.a?.modeIndex ?? '-'}=${r.s.toFixed(2)}/cap${r.cap}`).join(' ') || '(无)'}`
          + ` | 墓地≤2费=${elig.map((e) => `${e.name}(${e.cost})`).join(',')}`
          + ` | 选中=${picked?.type}/${picked?.cardId}${picked?.modeIndex !== undefined ? `:m${picked.modeIndex}` : ''}`,
        );
      }
    }
    const cid = Number(picked?.cardId);
    // 全牌打出次数：用来验证「解场溢出」这条预期到底有没有体现在行动分布上。
    if (picked?.type === 'PLAY_CARD') {
      rec.plays[cid] = (rec.plays[cid] ?? 0) + 1;
      // 打出前手牌里还留着这张牌，名字从这里取最稳（picked 上不一定有 cardName）。
      const hd = Array.isArray(st?.me?.hand) ? st.me.hand : [];
      const nm = hd.find((c) => Number(c?.cardId ?? c?.id) === cid)?.name;
      if (nm && !rec.nameOfTried[cid]) rec.nameOfTried[cid] = String(nm);
    }
    if (picked?.type === 'PLAY_CARD') {
      if (cid === ID.fool) {
        rec.fool += 1;
        rec.foolTurns.push(t);
      } else if (cid === ID.will) {
        const mi = Number.isInteger(picked?.modeIndex) ? picked.modeIndex : 0;
        if (mi >= 0 && mi < 3) rec.willMode[mi] += 1;
        if (mi === 1) rec.revive += 1;
      } else if (cid === ID.t656) {
        rec.t656Played += 1;
      }
    }
    if (picked?.type === 'EVOLVE') {
      // 进化点花在谁身上：琪可进化会让手牌玛纳利亚法术永久 -1 费，价值很高，
      // 若它从不被进化，那就是漏了一条明确的资源线。
      const bd2 = Array.isArray(st?.me?.board) ? st.me.board : [];
      const u2 = bd2[Number(picked.attackerIndex)];
      const uid2 = Number(u2?.cardId ?? u2?.id);
      if (Number.isFinite(uid2)) {
        rec.evolveById[uid2] = (rec.evolveById[uid2] ?? 0) + 1;
        if (!rec.evolveName[uid2]) rec.evolveName[uid2] = String(u2?.name ?? '');
      }
    }
    if (picked?.type === 'EVOLVE' && picked?.mode === 'super' && rec.superTurn < 0) {
      rec.superTurn = t;
      // 被超进化的随从是不是愚者
      const board = Array.isArray(st?.me?.board) ? st.me.board : [];
      const target = board[Number(picked.attackerIndex)];
      if (Number(target?.cardId ?? target?.id) === ID.fool) rec.superOnFool = 1;
    }
    const r = await ad.doAction(picked);
    if (!r?.ok) break;
  }
  const res = ad.result();
  rec.winner = res?.winner ?? '?';
  const stEnd = await ad.readState().catch(() => null);
  rec.myHp = stEnd?.me?.health ?? null;
  rec.oppHp = stEnd?.opponent?.health ?? null;
  rows.push(rec);
}

const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(2) : '-');
const wins = rows.filter((r) => r.winner === 'me').length;

console.log(`\n===== deck ${DI} vs deck ${OI}（${GAMES} 局，真适配器，heur 双方） =====`);
console.log(`胜率 ${((wins / Math.max(1, rows.length)) * 100).toFixed(2)}%  (${wins}/${rows.length})`);
console.log(`\n局 | 座 | 愚者 | 复活m1 | 意志m0/m1/m2 | 超进化回合 | 超进化愚者 | 655 | 655最大X | 对手上限最低 | 对手残血 | 回合 | 结果`);
for (const r of rows) {
  console.log(
    `${String(r.gid).padStart(2)} | ${r.seat} | ${String(r.fool).padStart(4)} | ${String(r.revive).padStart(6)} | `
    + `${r.willMode.join('/').padStart(9)} | ${String(r.superTurn < 0 ? '-' : r.superTurn).padStart(10)} | `
    + `${String(r.superOnFool).padStart(10)} | ${String(r.t656Played).padStart(3)} | ${String(r.t656MaxX).padStart(7)} | `
    + `${String(r.oppMaxHpMin).padStart(12)} | ${String(r.oppHp ?? '-').padStart(8)} | ${String(r.turns).padStart(4)} | ${r.winner}`,
  );
}
console.log(`\n--- 均值 ---`);
console.log(`愚者打出 ${f1(avg(rows.map((r) => r.fool)))} 张/局（目标 6 = 3 本体 + 3 复活）`);
console.log(`亡者召还 m1 ${f1(avg(rows.map((r) => r.revive)))} 次/局（目标 3）`);
console.log(`传承的意志 m0/m1/m2 = ${[0, 1, 2].map((i) => f1(avg(rows.map((r) => r.willMode[i])))).join(' / ')} 次/局`);
console.log(`655 打出 ${f1(avg(rows.map((r) => r.t656Played)))} 张/局，最大 X 读数 ${Math.max(...rows.map((r) => r.t656MaxX), 0)}`);
console.log(`首次超进化 ${f1(avg(rows.filter((r) => r.superTurn >= 0).map((r) => r.superTurn)))} 回合，其中给愚者 ${rows.filter((r) => r.superOnFool).length}/${rows.length} 局`);
console.log(`对手上限最低 ${f1(avg(rows.map((r) => r.oppMaxHpMin)))}（斩杀线 10）；达到 ≤10 的局数 ${rows.filter((r) => r.oppMaxHpMin <= 10).length}/${rows.length}`);
console.log(`愚者最后一次打出回合 ${f1(avg(rows.filter((r) => r.foolTurns.length).map((r) => r.foolTurns[r.foolTurns.length - 1])))}`);
{
  const tot = rows.reduce((a, r) => a + r.samples, 0);
  const per = (k) => (tot ? rows.reduce((a, r) => a + r[k], 0) / tot : NaN);
  console.log(`场上随从(每采样回合) 我方 ${f1(per('myBoardSum'))} / 对手 ${f1(per('oppBoardSum'))}`);
  console.log(`愚者在场 ${f1(per('foolAliveSum'))} 张/采样回合（>0 表示愚者站住了,没送去墓地）`);
  const noT = rows.reduce((a, r) => a + r.willNoTarget, 0);
  console.log(`意志在手但墓地无 ≤2 费目标 ${noT} 次（复活断链根因）`);
}
console.log(`T1-T4 对手血量最低 ${f1(avg(rows.filter((r) => r.earlyOppHp != null).map((r) => r.earlyOppHp)))}（=20 表示前期完全没抢血）`);
{
  // 行动分布：解场牌到底有没有被打出。「解场溢出」这条预期只能靠这张表证伪。
  const tot = {};
  const nm = {};
  for (const r of rows) {
    for (const [k, v] of Object.entries(r.plays)) tot[k] = (tot[k] ?? 0) + v;
    for (const [k, v] of Object.entries(r.nameOfTried)) if (!nm[k]) nm[k] = v;
  }
  const n = Math.max(1, rows.length);
  const list = Object.entries(tot).sort((a, b) => b[1] - a[1]);
  console.log(`\n--- 打出分布（张/局，共 ${list.length} 种） ---`);
  for (const [k, v] of list) console.log(`  ${String((v / n).toFixed(2)).padStart(6)}  ${k} ${nm[k] ?? ''}`);
}
{
  // 进化点去向：琪可（10833110）进化会让手牌玛纳利亚法术永久 -1 费，
  // 若它一次都没被进化，说明这条资源线被完全漏掉。
  const tot = {};
  const nm = {};
  for (const r of rows) {
    for (const [k, v] of Object.entries(r.evolveById)) tot[k] = (tot[k] ?? 0) + v;
    for (const [k, v] of Object.entries(r.evolveName)) if (!nm[k]) nm[k] = v;
  }
  const n = Math.max(1, rows.length);
  const list = Object.entries(tot).sort((a, b) => b[1] - a[1]);
  console.log(`\n--- 进化点去向（次/局） ---`);
  if (!list.length) console.log('  (无)');
  for (const [k, v] of list) console.log(`  ${String((v / n).toFixed(2)).padStart(6)}  ${k} ${nm[k] ?? ''}`);
}
