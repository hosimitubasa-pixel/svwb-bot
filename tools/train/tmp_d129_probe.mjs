// deck 129 証拠ロイヤル(gamewith) 机制探针。
//
// 目的：在动 Φ / 采数据之前，先回答「现有启发式会不会玩这套牌」。
// 这套牌的赢法有三条腿，分别要量化：
//
//   A) 【协作_N】门槛：吉尔达利娅(20) / 巴妮&巴隆(20) 的收益要 collab>=20 才兑现，
//      无音的包围(10) 要给 2 张铁甲骑士。collab 是 player.counters.collab（game 域只增不减）。
//      ⇒ 量：打出这两张关键牌**当时**的 collab、以及终局 collab 分布。
//
//   B) 【证据】护符（90001210 神域的物证，token amulet）：1 費【启动】抽 1 并使证据 -1。
//      场上有几张证据 = 启动几次的燃料，也是 4 张 swap 卡的触发开关
//      （「自己【启动】证据·护符时，本随从的攻击力与生命值交换，本随从+1/+0」）。
//      ⇒ 量：场上证据数峰值、启动发生过多少回合、'神域的物证' 从未铺出来过的局数。
//
//   C) 手牌 swap 后的攻击力：设计师 1/4→5/1（入场曲 X=攻击力 ⇒ 5 点解场）、
//      表里侦探 5/6→7/5、好事家 5/1→2/5、卖报人 2/1→2/2。
//      swap 只在「启动证据护符」那一刻发生，所以**打出的顺序**决定这套牌的上限。
//      ⇒ 量：4 张 swap 卡各自的打出次数与打出时攻击力（是否真的被 swap 过）。
//
// 用法：node tools/train/tmp_d129_probe.mjs [--games 20] [--deck 129] [--opp-deck 94]
//        [--max-turns 40] [--arm heur|r12] [--trace 1 --trace-gid 0]
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { VALUE, KEYWORD_VALUE } from '../../src/decide/heuristic.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : d;
};
const GAMES = Number(arg('games', 20));
const DI = Number(arg('deck', 129));
const OPP_DI = Number(arg('opp-deck', 94));
const MAX_TURNS = Number(arg('max-turns', 40));
const ARM = String(arg('arm', 'heur')).trim();
const STEPS = Number(arg('steps', 12));
const TRACE = arg('trace', '') === '1';
const TRACE_GID = Number(arg('trace-gid', 0));
const WASTE = Number(arg('waste-penalty', 0)) || 0;

const EVID = '90001210'; // 神域的物证（token amulet, 【证据】）
const ID = {
  ideal: '11003210',   // 理想郷（证据护符，1 費启动抽 1）
  sword: '10021110',   // 须臾剑士
  surround: '10722310',// 无音的包围（【协作_10】2 张铁甲骑士）
  qa: '11023310',      // 诺·莱芙的问答（召唤证据护符）
  idmeta: '10624120',  // 古旧天剑·伊德梅塔
  news: '11021110',    // 纯真卖报人（swap）
  daily: '10823310',   // 相伴相随的日常（2 費模式）
  design: '11022110',  // 俏皮设计师（swap；入场曲 X=自身攻击力）
  gilda: '10724110',   // 统音的安纳提玛·吉尔达利娅（【协作_20】）
  bunny: '10824110',   // 天命的子弹·巴妮＆巴隆（【协作_20】4 点脸伤）
  swordKing: '10624110',// 惨烈的剑王·罗德诺艾尔四世
  hobby: '11023110',   // 安逸爱好家（swap）
  cezar: '10724120',   // 宽严的音帅·塞扎尔
  detective: '11024110',// 表里侦探·诺·莱芙（swap）
  belte: '10924120',   // 武皇的变貌·贝尔铁佐（终端）
};
const SWAP_IDS = new Set([ID.news, ID.design, ID.hobby, ID.detective]);
const NAME_OF = Object.fromEntries(Object.entries(ID).map(([k, v]) => [v, k]));

const { decks } = await loadDecks();
const deck = decks[DI];
const oppDeck = decks[OPP_DI];
if (!deck || !oppDeck) throw new Error(`deck 缺失: ${DI}/${OPP_DI}`);
const ruleset = await loadRuleset();
const cardsDb = await loadCards();

const W = resolvePhi(deck);
const baseW = WASTE !== 0 ? { ...W, wastePenalty: WASTE } : W;
const decider = (() => {
  if (ARM === 'r12') {
    const opts = { weights: baseW, keywords: KEYWORD_VALUE, steps: STEPS };
    process.stdout.write(`  [arm] r12 steps=${STEPS}\n`);
    return (st, rs) => {
      const { actions, scores } = scoreCandidatesRollout(st, rs, opts);
      if (!actions || !actions.length) return { type: 'END_TURN' };
      return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
    };
  }
  process.stdout.write(`  [arm] ${ARM}（单步启发式）\n`);
  return (st, rs) => {
    const { actions, scores } = scoreCandidates(st, rs, 'heuristic');
    if (!actions || !actions.length) return { type: 'END_TURN' };
    return actions[argmaxIndex(scores)];
  };
})();

const amuletsOf = (st) => (Array.isArray(st?.me?.amulets) ? st.me.amulets : []);
const evidOf = (st) => amuletsOf(st).filter((a) => String(a?.cardId ?? '') === EVID).length;
const collabOf = (st) => Number(st?.me?.counters?.collab ?? 0) || 0;

const rows = [];
for (let gid = 0; gid < GAMES; gid += 1) {
  const ad = createMockAdapter({
    ruleset,
    cards: cardsDb,
    decks: [deck, oppDeck],
    seed: 88001 + gid * 7919,
    gameId: `d129p-${gid}`,
    maxTurns: MAX_TURNS,
    mySeat: gid % 2 === 0 ? 'first' : 'second',
    opponentDecider: decider,
  });
  const rec = {
    gid,
    seat: gid % 2 === 0 ? '先' : '后',
    evidMax: 0,
    evidTurns: 0,        // 我方回合开始时场上有证据的回合数
    evidNever: true,
    activatePlays: 0,
    collabEnd: {},       // 我方可行动回合开始时的 collab
    collabMax: 0,
    play: {},            // cardId -> 次数
    swapPlay: {},        // swap 卡 -> 次数
    swapAtk: {},         // swap 卡 -> [打出时攻击力]
    swapAtkMax: 0,
    gildaCollab: [],
    bunnyCollab: [],
    surroundCollab: [],
    beltePlay: 0,
    belteEvo: 0,
    belteAttack: 0,
    turns: 0,
    result: '?',
    myHp: null,
    oppHp: null,
  };
  let stop = 'steps';
  for (let step = 0; step < 2000; step += 1) {
    if (ad.isOver()) { stop = 'isOver'; break; }
    const st = await ad.readState();
    const t = Number(st?.turn ?? 0);
    const isMine = st?.activePlayer === 'me';
    rec.turns = Math.max(rec.turns, t);
    if (isMine) {
      const ev = evidOf(st);
      if (ev > 0) { rec.evidTurns += 1; rec.evidNever = false; }
      if (ev > rec.evidMax) rec.evidMax = ev;
      const cb = collabOf(st);
      rec.collabEnd[t] = Math.max(rec.collabEnd[t] ?? 0, cb);
      if (cb > rec.collabMax) rec.collabMax = cb;
    }
    const pick = isMine ? decider(st, ruleset) : null;
    const cands = [];
    if (pick) cands.push(pick);
    {
      const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic');
      if (actions?.length) {
        const order = actions.map((a, i) => ({ a, s: Number.isFinite(scores[i]) ? scores[i] : -1e9 }))
          .sort((x, y) => y.s - x.s).map((o) => o.a);
        for (const a of order) if (!cands.includes(a)) cands.push(a);
      }
    }
    if (!cands.length) { stop = 'noCand'; break; }
    let picked = null;
    for (const c of cands) {
      const r = await ad.doAction(c);
      if (r?.ok) { picked = c; break; }
    }
    if (!picked) { stop = 'allFail'; break; }

    if (isMine) {
      const cb = collabOf(st);
      const cid = String(picked?.cardId ?? '');
      if (picked?.type === 'ACTIVATE') rec.activatePlays += 1;
      if (cid && NAME_OF[cid]) rec.play[cid] = (rec.play[cid] ?? 0) + 1;
      if (cid && SWAP_IDS.has(cid)) {
        rec.swapPlay[cid] = (rec.swapPlay[cid] ?? 0) + 1;
        // 打出前这张牌在手牌里的面板攻击力（swap 的成果就是它）
        const inHand = (st?.me?.hand ?? []).find((c) => String(c?.cardId ?? '') === cid);
        const atk = Number(inHand?.attack ?? inHand?.atk ?? NaN);
        if (Number.isFinite(atk)) {
          (rec.swapAtk[cid] ??= []).push(atk);
          if (atk > rec.swapAtkMax) rec.swapAtkMax = atk;
        }
      }
      if (cid === ID.gilda) rec.gildaCollab.push(cb);
      if (cid === ID.bunny) rec.bunnyCollab.push(cb);
      if (cid === ID.surround) rec.surroundCollab.push(cb);
      if (cid === ID.belte) rec.beltePlay += 1;
      if (picked?.type === 'EVOLVE' || picked?.type === 'SUPER_EVOLVE') {
        const bi = Number(picked?.unitIndex ?? picked?.targetIndex ?? picked?.attackerIndex ?? -1);
        const u = (st?.me?.board ?? [])[bi];
        if (String(u?.cardId ?? '') === ID.belte) rec.belteEvo += 1;
      }
      if (picked?.type === 'ATTACK') {
        const ai = Number(picked?.attackerIndex ?? -1);
        const u = (st?.me?.board ?? [])[ai];
        if (String(u?.cardId ?? '') === ID.belte) rec.belteAttack += 1;
      }
      if (TRACE && gid === TRACE_GID) {
        console.log(`  T${t} ${picked.type}${cid ? ' ' + (NAME_OF[cid] ?? cid) : ''}`
          + `${picked.mode ? ' mode=' + picked.mode : ''} collab=${cb} evid=${evidOf(st)}`);
      }
    }
  }
  const st = await ad.readState().catch(() => null);
  rec.myHp = Number(st?.me?.health ?? 0);
  rec.oppHp = Number(st?.opponent?.health ?? 0);
  rec.result = rec.oppHp <= 0 ? '胜' : rec.myHp <= 0 ? '负' : '未终';
  rec.stop = stop;
  rows.push(rec);
}

const n = rows.length;
const sum = (f) => rows.reduce((s, r) => s + f(r), 0);
const avg = (f) => sum(f) / n;
const pct = (k) => (100 * k) / n;
const hist = (arr) => {
  const m = {};
  for (const x of arr) m[x] = (m[x] ?? 0) + 1;
  return Object.entries(m).sort((a, b) => Number(a[0]) - Number(b[0])).map(([k, v]) => `${k}:${v}`).join(' ');
};

console.log(`\n=== deck ${DI} ${deck.name} vs deck ${OPP_DI} ${oppDeck.name} × ${n} 局（arm=${ARM}）===`);
console.log(`[1] 胜负：胜 ${rows.filter((r) => r.result === '胜').length} 负 ${rows.filter((r) => r.result === '负').length} 未终 ${rows.filter((r) => r.result === '未终').length}`
  + `  | 平均回合 ${avg((r) => r.turns).toFixed(1)} | stop ${JSON.stringify(rows.reduce((m, r) => { m[r.stop] = (m[r.stop] ?? 0) + 1; return m; }, {}))}`);

console.log(`\n[2] 【证据】护符 90001210（启动抽 1 的燃料 / swap 的开关）`);
console.log(`    从未铺出过证据的局: ${rows.filter((r) => r.evidNever).length} / ${n} (${pct(rows.filter((r) => r.evidNever).length).toFixed(0)}%)`);
console.log(`    我方回合有证据在场的平均回合数: ${avg((r) => r.evidTurns).toFixed(2)}`);
console.log(`    场上证据峰值分布: ${hist(rows.map((r) => r.evidMax))}`);
console.log(`    启动(ACTIVATE)次数/局: ${avg((r) => r.activatePlays).toFixed(2)}`);

console.log(`\n[3] 【协作_N】collab（game 域只增不减；门槛 10=无音的包围、20=吉尔达利娅/巴妮&巴隆）`);
console.log(`    终局 collab 峰值分布: ${hist(rows.map((r) => r.collabMax))}`);
console.log(`    达到 10 的局: ${rows.filter((r) => r.collabMax >= 10).length} / ${n}  |  达到 20 的局: ${rows.filter((r) => r.collabMax >= 20).length} / ${n}`);
const gate = (arr, name) => {
  const all = rows.flatMap((r) => r[arr]);
  if (!all.length) return console.log(`    ${name}: 从未打出`);
  const ok = all.filter((x) => x >= 20).length;
  console.log(`    ${name}: 打出 ${all.length} 次，其中 collab>=20 ${ok} 次 (${((100 * ok) / all.length).toFixed(0)}%)，样本 collab=${all.slice(0, 16).join(',')}`);
};
gate('gildaCollab', '吉尔达利娅(需20)');
gate('bunnyCollab', '巴妮&巴隆(需20)');
{
  const all = rows.flatMap((r) => r.surroundCollab);
  console.log(`    无音的包围(需10): 打出 ${all.length} 次，其中 collab>=10 ${all.filter((x) => x >= 10).length} 次`);
}

console.log(`\n[4] 手牌 swap 后的攻击力（设计师 1/4→5/1 是「X=攻击力」的解场来源）`);
for (const [k, cid] of Object.entries({ news: ID.news, design: ID.design, hobby: ID.hobby, detective: ID.detective })) {
  const arr = rows.flatMap((r) => r.swapAtk[cid] ?? []);
  const times = sum((r) => r.swapPlay[cid] ?? 0);
  const hi = arr.filter((x) => x >= 4).length;
  console.log(`    ${k}(${cid}): 打出 ${times} 次（${(times / n).toFixed(2)}/局），攻击力样本 [${arr.slice(0, 16).join(',')}]，>=4 的 ${hi}/${arr.length}`);
}
console.log(`    手牌最大攻击力（任何卡）: ${Math.max(...rows.map((r) => r.swapAtkMax), 0)}`);

console.log(`\n[5] 关键卡打出次数/局`);
const plays = Object.entries(ID).map(([k, cid]) => [k, avg((r) => r.play[cid] ?? 0)]);
for (const [k, v] of plays) console.log(`    ${k.padEnd(11)} ${v.toFixed(2)}`);
console.log(`\n[6] 终端 贝尔铁佐(10924120): 打出 ${avg((r) => r.beltePlay).toFixed(2)}/局`
  + ` 进化 ${avg((r) => r.belteEvo).toFixed(2)}  攻击 ${avg((r) => r.belteAttack).toFixed(2)}`
  + `  | 从未打出的局 ${rows.filter((r) => r.beltePlay === 0).length}/${n}`);
