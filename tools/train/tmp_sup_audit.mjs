// 审计：真实 rollout 决策下，「超进化」到底花在谁身上？武皇有没有拿到过点？
//
// 回答一个关键的可行性问题：`superAtkTimesBias`（超进化收益 × 攻击次数）在两套卡组上
// 都是**逐位零变化**。要么这个加分从未触发（武皇从没被超进化过），要么触发了但没改变选择。
//
// 用法：
//   node tools/train/tmp_sup_audit.mjs --deck 90 --games 40 [--reserve 1] [--bias -20] [--atk-times 30]
//
//   --deck N       卡组索引（90 = 武皇的变貌·贝尔铁佐，129 = 証拠ロイヤル）
//   --reserve 1    开启结构版保留（最后一个点只配给 attacksPerTurn>1 的随从）
//   --atk-times N  开启超进化 × 攻击次数加分
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { TUNED_VALUE, KEYWORD_VALUE } from '../../src/decide/heuristic.js';
import { resolveActionTuning } from '../../src/decide/deck-phi.js';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : d;
};
const DI = Number(arg('deck', 90));
const GAMES = Number(arg('games', 40));
const SEED0 = Number(arg('seed', 88001));
const MAX_TURNS = Number(arg('max-turns', 40));
const RESERVE = Number(arg('reserve', 0)) || 0;
const RES_BIAS = Number(arg('bias', -20)) || -20;
const ATKBIAS = Number(arg('atk-times', 0)) || 0;
const BEL = '10924120';

const { decks } = await loadDecks();
const deck = decks[DI];
if (!deck) throw new Error(`deck 缺失: ${DI}`);
const ruleset = await loadRuleset();
const cardsDb = await loadCards();
const IDX = new Map((cardsDb.cards ?? []).map((c) => [String(c.id), c]));
const nm = (id) => IDX.get(String(id))?.name ?? `#${id}`;

const opts = { weights: TUNED_VALUE, keywords: KEYWORD_VALUE, steps: 12, ...resolveActionTuning(deck) };
if (RESERVE) {
  opts.reserveSuperStructural = 1;
  opts.reserveSuperBias = RES_BIAS;
  opts.reserveSuperWhenLeft = 1;
}
if (ATKBIAS) opts.superAtkTimesBias = ATKBIAS;
const EVONORM = Number(arg('evolve-normal-bias', 0)) || 0;
if (EVONORM) opts.evolveNormalBias = EVONORM;
const MINTURN = Number(arg('min-turn', 0)) || 0;
if (MINTURN) opts.reserveSuperMinTurn = MINTURN;
// 超进化白名单：只给这些卡的超进化加分（用户规则 4：「超进化只给塞扎尔和武皇」）
const KEYCARDS = String(arg('evolve-key', '') || '').split(',').map((s) => s.trim()).filter(Boolean);
const SUPERKEYBIAS = Number(arg('super-key-bias', 0)) || 0;
if (KEYCARDS.length && SUPERKEYBIAS) {
  opts.keyCards = KEYCARDS;
  opts.superKeyBias = SUPERKEYBIAS;
}
const SUPEROTHER = Number(arg('super-other-bias', 0)) || 0;
if (KEYCARDS.length && SUPEROTHER) {
  opts.keyCards = KEYCARDS;
  opts.superOtherBias = SUPEROTHER;
}
// 抢够就收手：对手血量 ≤ floorAt 时脸伤权重 ×floorScale
const FLOORAT = Number(arg('face-floor', 0)) || 0;
const FLOORSCALE = Number(arg('face-floor-scale', 0)) || 0;
if (FLOORAT) {
  opts.weights = { ...opts.weights, faceFloorAt: FLOORAT, faceFloorScale: FLOORSCALE };
}
let floorFrames = 0;
let totalFrames = 0;

const oppPick = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic');
  if (!actions?.length) return { type: 'END_TURN' };
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const supEvents = [];      // { turn, name, per, atk, sepBefore }
const normalEvents = [];   // 普通进化 { turn, name, per }
const belFrames = [];      // { turn, sep, left, per }
const belPlayTurn = [];    // 武皇首次上场回合
const sepTrace = [];       // 每局结束时记录「点数都花在哪回合」
const wlFrames = [];       // 白名单单位的在场帧
let wlReady = 0;           // 在场且未进化（可接超进化）
let wlReadySep = 0;
let wlReadySepUnlocked = 0;        // 可接超进化且 sepRemaining>0
const wins = { win: 0, lose: 0, draw: 0 };
let gamesWithBel = 0;
let superTotal = 0;
let normalTotal = 0;
let normalBel = 0;

for (let gid = 0; gid < GAMES; gid += 1) {
  const seed = SEED0 + gid * 7919;
  const ad = createMockAdapter({
    ruleset, cards: cardsDb, decks: [deck, deck], seed,
    gameId: `sup-${gid}`, maxTurns: MAX_TURNS, mySeat: gid % 2 === 0 ? 'first' : 'second',
    opponentDecider: oppPick,
  });
  let st = await ad.readState();
  let guard = 0;
  let sawBelThisGame = false;
  let curSup = 0;
  while (!ad.isOver() && guard++ < 90) {
    for (let i = 0; i < 240; i += 1) {
      const board = st?.me?.board ?? [];
      const bi = board.findIndex((u) => String(u?.cardId) === BEL);
      // 白名单（鹿王/曲千代）到底有没有机会接 SEP？三档计数分开：
      //   onBoard 在场帧 · ready 在场且未进化（可接点）· readySep 可接点且还有 SEP 点。
      if (KEYCARDS.length) {
        for (const u of board) {
          if (!KEYCARDS.includes(String(u?.cardId))) continue;
          const ready = !u?.evolved && !u?.superEvolved;
          const sep = Number(st.me?.sepRemaining ?? -1);
          wlFrames.push({ name: nm(u?.cardId), turn: Number(st.turn) || 0, ready, sep });
          if (ready) wlReady = (wlReady ?? 0) + 1;
          if (ready && sep > 0) wlReadySep = (wlReadySep ?? 0) + 1;
          if (ready && sep > 0 && st?.me?.superEvolveUnlocked === true) wlReadySepUnlocked = (wlReadySepUnlocked ?? 0) + 1;
        }
      }
      if (bi >= 0) {
        if (!sawBelThisGame) { sawBelThisGame = true; belPlayTurn.push(Number(st.turn) || 0); }
        belFrames.push({
          turn: Number(st.turn) || 0,
          sep: Number(st.me?.sepRemaining ?? -1),
          left: Number(board[bi]?.attacksLeft ?? -1),
          per: Number(board[bi]?.attacksPerTurn ?? -1),
        });
      }
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, opts);
      if (!actions?.length) break;
      totalFrames += 1;
      if (FLOORAT > 0) {
        const oh = Number(st?.opponent?.health ?? st?.opp?.health ?? 20) || 0;
        if (oh > 0 && oh <= FLOORAT) floorFrames += 1;
      }
      const a = actions[argmaxIndex(scores)];
      if (!a || a.type === 'END_TURN') break;
      // 记录超进化事件（消费前的 sepRemaining）
      if (a.type === 'EVOLVE' && String(a.mode ?? '') === 'super') {
        const ai = Number(a.attackerIndex ?? a.index ?? 0) || 0;
        const bu = board[ai];
        // 「优先鹿王/曲千代」是否真的**可执行**：那一刻场上有没有白名单单位能接 SEP。
        // 若白名单压根不在场，赛德斯拿点就是必然结果，不属于规则没落实。
        const wlAvail = KEYCARDS.length
          ? board.filter((u) => KEYCARDS.includes(String(u?.cardId)) && !u?.evolved && !u?.superEvolved).map((u) => nm(u?.cardId))
          : [];
        supEvents.push({
          turn: Number(st.turn) || 0,
          name: nm(bu?.cardId ?? ''),
          cid: String(bu?.cardId ?? ''),
          per: Math.max(1, Number(bu?.attacksPerTurn ?? 1) || 1),
          atk: Number(bu?.atk ?? bu?.attack ?? 0) || 0,
          sepBefore: Number(st.me?.sepRemaining ?? -1),
          oppHp: Number(st?.opponent?.health ?? 20) || 0,
          wlAvail: wlAvail.join('/'),
        });
        curSup += 1;
        superTotal += 1;
      }
      // 记录普通进化事件（与超进化分资源：走 evoRemaining）
      if (a.type === 'EVOLVE' && String(a.mode ?? '') !== 'super') {
        const ai2 = Number(a.attackerIndex ?? a.index ?? 0) || 0;
        const bu2 = board[ai2];
        normalEvents.push({
          turn: Number(st.turn) || 0,
          name: nm(bu2?.cardId ?? ''),
          cid: String(bu2?.cardId ?? ''),
          per: Math.max(1, Number(bu2?.attacksPerTurn ?? 1) || 1),
        });
        normalTotal += 1;
        if (String(bu2?.cardId ?? '') === BEL) normalBel += 1;
      }
      const r = await ad.doAction(a);
      if (!r?.ok) { await ad.doAction({ type: 'END_TURN' }); break; }
      st = await ad.readState();
      if (ad.isOver()) break;
    }
    if (ad.isOver()) break;
    const r = await ad.doAction({ type: 'END_TURN' });
    if (!r?.ok) break;
    st = await ad.readState();
  }
  if (sawBelThisGame) gamesWithBel += 1;
  sepTrace.push(curSup);
  const fin = await ad.readState().catch(() => null);
  const foe = fin?.opponent?.health ?? 1;
  const mine = fin?.me?.health ?? 1;
  if (foe <= 0) wins.win += 1; else if (mine <= 0) wins.lose += 1; else wins.draw += 1;
}

const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
console.log('');
console.log(`卡组 ${DI} ${deck.name ?? ''}｜对局 ${GAMES}｜配置 reserve=${RESERVE ? RES_BIAS : 'off'} atkTimes=${ATKBIAS || 'off'}`);
console.log(`结果 胜 ${wins.win} / 负 ${wins.lose} / 平 ${wins.draw}  = ${(wins.win / GAMES * 100).toFixed(2)}%`);
console.log('');
console.log(`超进化总次数 ${superTotal}（${(superTotal / GAMES).toFixed(2)}/局）`);
const byName = new Map();
for (const e of supEvents) {
  const k = `${e.name}[#${e.cid}](per=${e.per},atk=${e.atk})`;
  byName.set(k, (byName.get(k) ?? 0) + 1);
}
for (const [k, v] of [...byName.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k} ×${v}`);
}
const multi = supEvents.filter((e) => e.per > 1).length;
console.log(`  ⇒ 其中 attacksPerTurn>1 的超进化 ${multi} 次`);
if (KEYCARDS.length) {
  const wl = supEvents.filter((e) => KEYCARDS.includes(e.cid));
  const nonWlWithAvail = supEvents.filter((e) => !KEYCARDS.includes(e.cid) && e.wlAvail);
  console.log(`  ⇒ 白名单拿走 ${wl.length}/${supEvents.length}（${(wl.length / Math.max(1, supEvents.length) * 100).toFixed(1)}%）`);
  console.log(`  ⇒ 非白名单且「白名单当场可选」的违规 ${nonWlWithAvail.length} 次`
    + (nonWlWithAvail.length ? `：${nonWlWithAvail.slice(0, 8).map((e) => `${e.name}@T${e.turn}←可选[${e.wlAvail}]`).join(', ')}` : ''));
  const byWl = new Map();
  for (const f of wlFrames) byWl.set(f.name, (byWl.get(f.name) ?? 0) + 1);
  console.log(`  ⇒ 白名单在场帧 ${wlFrames.length}：${[...byWl.entries()].map(([k, v]) => `${k}×${v}`).join(' ') || '（从未上场）'}`);
  console.log(`  ⇒ 其中「未进化可接点」${wlReady} 帧｜「可接点且 sep>0」${wlReadySep} 帧｜「再加上超进化已解锁」${wlReadySepUnlocked} 帧（这才是优先规则能起作用的机会数）`);
}
// 规则 6 需要知道的分布：超进化发生那一刻的对手剩余血量
const hpBuckets = new Map();
for (const e of supEvents) {
  const b = e.oppHp <= 6 ? '≤6' : e.oppHp <= 10 ? '7-10' : e.oppHp <= 14 ? '11-14' : e.oppHp <= 17 ? '15-17' : '≥18';
  hpBuckets.set(b, (hpBuckets.get(b) ?? 0) + 1);
}
const hpOrder = ['≤6', '7-10', '11-14', '15-17', '≥18'];
console.log(`  超进化时对手剩余血分布 ${hpOrder.map((k) => `${k}:${hpBuckets.get(k) ?? 0}`).join(' ')}`);
const belHp = supEvents.filter((e) => e.cid === BEL).map((e) => e.oppHp);
console.log(`  其中武皇超进化时的对手血 ${belHp.length ? belHp.join(',') : '（无）'}`);
const sepBeforeDist = new Map();
for (const e of supEvents) sepBeforeDist.set(e.sepBefore, (sepBeforeDist.get(e.sepBefore) ?? 0) + 1);
console.log(`  消费前 sepRemaining 分布 ${[...sepBeforeDist.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}:${v}`).join(' ') || '（无）'}`);
console.log('');
console.log(`普通进化总次数 ${normalTotal}（${(normalTotal / GAMES).toFixed(2)}/局）｜其中武皇普通进化 ${normalBel} 次`);
const norBy = new Map();
for (const e of normalEvents) norBy.set(e.name, (norBy.get(e.name) ?? 0) + 1);
for (const [k, v] of [...norBy.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)) {
  console.log(`  ${k} ×${v}`);
}
console.log('');
console.log(`武皇出场局 ${gamesWithBel}/${GAMES}（${(gamesWithBel / GAMES * 100).toFixed(1)}%）`);
console.log(`武皇首出回合均值 ${avg(belPlayTurn).toFixed(2)}（样本 ${belPlayTurn.length}）`);
console.log(`武皇在场帧 ${belFrames.length}`);
const framesWithSep = belFrames.filter((f) => f.sep > 0).length;
console.log(`  ⇒ 在场且「还有超进化点」的帧 ${framesWithSep}（${(framesWithSep / Math.max(1, belFrames.length) * 100).toFixed(1)}%）`);
const bsep = new Map();
for (const f of belFrames) bsep.set(f.sep, (bsep.get(f.sep) ?? 0) + 1);
console.log(`  在场帧 sepRemaining 分布 ${[...bsep.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}:${v}`).join(' ')}`);
const bturn = new Map();
for (const f of belFrames) bturn.set(f.turn, (bturn.get(f.turn) ?? 0) + 1);
console.log(`  在场帧回合分布 ${[...bturn.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => `T${k}:${v}`).join(' ')}`);
if (KEYCARDS.length && SUPERKEYBIAS) console.log(`超进化白名单 ${KEYCARDS.join(',')}（加分 ${SUPERKEYBIAS}）`);
if (FLOORAT > 0) {
  console.log(`血量地板 对手血≤${FLOORAT} 时脸伤×${FLOORSCALE}｜触发帧 ${floorFrames}/${totalFrames}（${(floorFrames / Math.max(1, totalFrames) * 100).toFixed(1)}%）`);
}
