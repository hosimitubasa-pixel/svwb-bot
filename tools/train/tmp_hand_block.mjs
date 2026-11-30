/**
 * 手牌堵塞归因：败局里「手上 5 张牌打不出去」到底卡在哪一环。
 *
 * 背景（logs/tmp_loss_diag5/6.txt）：败局终局我方 hand=5、PP=4.13、土片充足
 * （94.9% 的回合 ≥1 张土印），所以**不是没燃料**。但「打不出去」有三种完全不同的
 * 原因，对应三种完全不同的修法：
 *   ① 费用堵  cost > 当前 PP        → 该攒费 / 该降费（明越花增幅减费）
 *   ② 场地堵  随从或护符、但 5 格已满 → 该少铺护符（场地锁死）
 *   ③ 目标堵  费用够、场地够，但 enumerateActions 里没有这张牌的合法变体
 *              （需要目标却没合法目标 / 卡面条件不满足 / 模式门控挡住）
 * 上一轮我把「场地锁死」当成主因去加 `crowdPenalty`，16 seeds 实测 84.34 → 81.79
 * （−2.55pp，否决）。这个探针就是来验证那个假设到底占多少份额的。
 *
 * 口径与 bench 的 r12mix1 完全一致（phi 表 + learned mix λ=1 + steps 12 + waste40），
 * 对手默认 heur 镜像（= bench 默认），这样数字才能和 84.34% 对照。
 *
 * 用法：node tools/train/tmp_hand_block.mjs --games 24 --seeds 20260101,20260102
 */
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';

const argv = process.argv.slice(2);
const num = (k, d) => (argv.includes(k) ? Number(argv[argv.indexOf(k) + 1]) : d);
const str = (k, d) => (argv.includes(k) ? String(argv[argv.indexOf(k) + 1]) : d);
const GAMES = num('--games', 24);
const MAX_TURNS = num('--max-turns', 40);
const SEEDS = str('--seeds', '20260101').split(',').map((s) => Number(s.trim())).filter(Number.isFinite);
const OPP_DECK_INDEX = num('--opp-deck', -1);

const ruleset = await loadRuleset();
const cards = loadCards();
rememberEffects(cards);
const deckLib = loadDecks();
const deck = deckLib.decks[63];
const w = resolvePhi(deck);
const KEY_CARDS = resolvePhiKeyCards(deck);
const leafOpts = { weights: w, keywords: KEYWORD_VALUE };

const endTurnName = (() => {
  for (const [k, v] of Object.entries(ruleset.raw?.actionTypes ?? {})) {
    if (!k.startsWith('_') && v?.alwaysLegal) return k;
  }
  return 'END_TURN';
})();

// 场地：随从与护符共享 5 格（真实规则，不是两个独立区）。
const CAP = Number(ruleset.boardMax ?? ruleset.raw?.board?.max ?? 5) || 5;
const CHIMERA = '11034120';
const cardById = new Map(cards.cards.map((c) => [String(c.id), c]));
const typeOf = (h) => {
  const c = cardById.get(String(h?.cardId));
  return (c ? ruleset.typeById?.get(c.typeId) : null) ?? h?.type ?? '?';
};

const leafFn = (st) => {
  const v = learnedPhiValue(st, { weights: w, keyCards: KEY_CARDS });
  if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
  return positionValue(st, leafOpts) + v;
};
const myOpts = {
  weights: w,
  keywords: KEYWORD_VALUE,
  valueFn: leafFn,
  steps: 12,
  wastePenalty: 40,
  endTurnNoApply: deck?.phiEndTurnNoApply === true,
};
const myDecider = (state, rs) => {
  const { actions, scores } = scoreCandidatesRollout(state, rs, myOpts);
  return actions[argmaxIndex(scores)] ?? { type: endTurnName };
};
const foeDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: endTurnName };
};

const foePool = OPP_DECK_INDEX >= 0 ? [deckLib.decks[OPP_DECK_INDEX]] : [deck];

/** 一帧的诊断：每张手牌为什么打不出。 */
function classify(st) {
  const hand = Array.isArray(st?.me?.hand) ? st.me.hand : [];
  const pp = Math.max(0, Number(st?.me?.resource) || 0);
  const field = (st?.me?.board?.length ?? 0) + (st?.me?.amulets?.length ?? 0);
  const acts = enumerateActions(st, ruleset);
  const playable = new Set();
  for (const a of acts) if (a?.type === 'PLAY_CARD' && Number.isFinite(a.handIndex)) playable.add(a.handIndex);
  const row = {
    n: hand.length, ok: 0, cost: 0, field: 0, other: 0,
    chimeraStuck: 0, chimeraInHand: 0, chimeraCost: 0, chimeraField: 0, playedIdx: playable.size,
    pp, fieldUsed: field, cap: CAP,
  };
  for (let i = 0; i < hand.length; i += 1) {
    const h = hand[i];
    const cost = Number(h?.cost) || 0;
    const t = typeOf(h);
    const isChimera = String(h?.cardId) === CHIMERA;
    if (isChimera) row.chimeraInHand += 1;
    if (playable.has(i)) { row.ok += 1; continue; }
    let why;
    if (cost > pp) why = 'cost';
    // 场地判据只在「这张牌本身要落场」时成立；法术不占格。
    else if ((t === 'follower' || t === 'amulet') && field >= CAP) why = 'field';
    else why = 'other';
    row[why] += 1;
    if (isChimera) {
      row.chimeraStuck += 1;
      if (why === 'cost') row.chimeraCost += 1;
      else if (why === 'field') row.chimeraField += 1;
    }
  }
  row.items = hand.map((h, i) => `${Number(h?.cost) || 0}${playable.has(i) ? '*' : ''}:${h?.name ?? '?'}`);
  return row;
}

const acc = {
  win: { frames: 0, n: 0, ok: 0, cost: 0, field: 0, other: 0, chimeraInHand: 0, chimeraStuck: 0, sat: 0 },
  loss: { frames: 0, n: 0, ok: 0, cost: 0, field: 0, other: 0, chimeraInHand: 0, chimeraStuck: 0, sat: 0 },
};
// 按回合分层：满载率 19.4%(败) vs 4.0%(胜) 这个原始对比有混杂——胜局往往 t12-15
// 就结束了，根本没走到「护符铺到 5 张」的阶段。只有把同一 turn 的胜局与败局并排看，
// 才知道满载是**败因**还是**败局拖长的副产物**。
const byTurn = new Map();
const hit = (key, t, f) => {
  const k = `${key}#${t}`;
  const e = byTurn.get(k) ?? { frames: 0, n: 0, ok: 0, field: 0, cost: 0, sat: 0 };
  e.frames += 1; e.n += f.n; e.ok += f.ok; e.field += f.field; e.cost += f.cost;
  if (f.fieldUsed >= CAP) e.sat += 1;
  byTurn.set(k, e);
};
const samples = [];
const bucket = { win: 0, loss: 0, draw: 0 };

async function runGame(seed, seat, foeDeck) {
  const ad = createMockAdapter({
    ruleset, cards, decks: [deck, foeDeck], seed, mySeat: seat, maxTurns: MAX_TURNS, opponentDecider: foeDecider,
  });
  const frames = [];
  const seenTurn = new Set();
  let guard = 0;
  while (!ad.isOver() && guard < 600) {
    guard += 1;
    const st = await ad.readState();
    const t = Number(st?.turn) || 0;
    // 只取每回合的**第一帧**（回合开始、还没出牌），否则同一回合会被 A4 的逐步
    // 重算重复统计，且越靠后帧天然「能打的都打完了」，把原因分布整体推向 other。
    if (!seenTurn.has(t)) {
      seenTurn.add(t);
      frames.push({ turn: t, ...classify(st) });
    }
    const a = myDecider(st, ruleset);
    if (!a) break;
    const r = await ad.doAction(a);
    if (!r?.ok) break;
  }
  const fin = await ad.readState();
  const myHp = Number(fin?.me?.health) || 0;
  const oppHp = Number(fin?.opponent?.health) || 0;
  return { myHp, oppHp, frames };
}

for (const seed of SEEDS) {
  for (let gi = 0; gi < GAMES; gi += 1) {
    const seat = gi % 2 === 0 ? 'first' : 'second';
    const foeDeck = foePool[gi % foePool.length];
    const gseed = (((seed >>> 0) * 7919) + gi * 104729 + 13) >>> 0;
    let r;
    try {
      r = await runGame(gseed, seat, foeDeck);
    } catch (e) {
      process.stdout.write(`  seed ${seed} game ${gi + 1}: 异常 ${e?.message ?? e}\n`);
      continue;
    }
    let key;
    if (r.myHp <= 0 && r.oppHp <= 0) key = null;
    else if (r.myHp <= 0) key = 'loss';
    else if (r.oppHp <= 0) key = 'win';
    else key = null;
    if (!key) { bucket.draw += 1; continue; }
    bucket[key] += 1;
    const a = acc[key];
    for (const f of r.frames) {
      a.frames += 1;
      a.n += f.n; a.ok += f.ok; a.cost += f.cost; a.field += f.field; a.other += f.other;
      a.chimeraInHand += f.chimeraInHand; a.chimeraStuck += f.chimeraStuck;
      a.chimeraCost = (a.chimeraCost ?? 0) + f.chimeraCost;
      a.chimeraField = (a.chimeraField ?? 0) + f.chimeraField;
      if (f.fieldUsed >= CAP) a.sat += 1;
      hit(key, f.turn, f);
    }
    if (key === 'loss' && samples.length < 12) {
      for (const f of r.frames.slice(-3)) {
        samples.push(`  败 t${f.turn} PP${f.pp} 场${f.fieldUsed}/${f.cap} 手${f.n}`
          + ` (可打${f.ok} 费堵${f.cost} 场堵${f.field} 其它${f.other}) ${f.items.join(' | ')}`);
      }
    }
    process.stdout.write(`\r  ${key} 已跑 ${bucket.win + bucket.loss} 局…`);
  }
}
process.stdout.write('\n');

const pct = (a, b) => (b > 0 ? `${((a / b) * 100).toFixed(1)}%` : '-');
const per = (a, k) => (a.frames > 0 ? (a[k] / a.frames).toFixed(2) : '-');

console.log('\n=== 手牌堵塞归因（A4 r12mix1，镜像 heur）===');
console.log(`  局数：胜 ${bucket.win} / 负 ${bucket.loss} / 未分 ${bucket.draw}  ⇒ 胜率 ${pct(bucket.win, bucket.win + bucket.loss)}`);
console.log('\n  每回合开始帧均值（我方）');
console.log('  组   帧数  手牌  可打   费堵   场堵   其它  |  满载帧占比  奇美拉在手  其中打不出');
for (const k of ['win', 'loss']) {
  const a = acc[k];
  console.log(`  ${k === 'win' ? '胜' : '负'}   ${String(a.frames).padStart(4)}  ${per(a, 'n')}  ${per(a, 'ok')}`
    + `  ${per(a, 'cost')}  ${per(a, 'field')}  ${per(a, 'other')}  |`
    + `  ${pct(a.sat, a.frames).padStart(6)}      ${per(a, 'chimeraInHand')}       ${per(a, 'chimeraStuck')}`);
}
const tot = (ks) => acc.win[ks] + acc.loss[ks];
const blocked = tot('cost') + tot('field') + tot('other');
console.log(`\n  全局「打不出」份额：费堵 ${pct(tot('cost'), blocked)} / 场堵 ${pct(tot('field'), blocked)} / 其它 ${pct(tot('other'), blocked)}`);
// 奇美拉打不出的原因拆分：无费（PP < 8）还是无格（满场）。两者的修法完全不同——
// 前者是节奏/攒费问题，后者才是场地问题。
console.log('\n  奇美拉打不出的原因拆分（全帧求和）');
for (const k of ['win', 'loss']) {
  const a = acc[k];
  const st = a.chimeraStuck || 0;
  console.log(`  ${k === 'win' ? '胜' : '负'}  在手 ${a.chimeraInHand}  打不出 ${st}`
    + `  ⇒ 无费 ${a.chimeraCost ?? 0} (${pct(a.chimeraCost ?? 0, st)})`
    + ` / 无格 ${a.chimeraField ?? 0} (${pct(a.chimeraField ?? 0, st)})`
    + ` / 其它 ${st - (a.chimeraCost ?? 0) - (a.chimeraField ?? 0)}`);
}

console.log('\n  按回合分层（同一 turn 上胜败并排 ⇒ 排除「败局拖得久」的混杂）');
console.log('  回合 |  胜:帧数 满载率 场堵 可打 手牌 |  负:帧数 满载率 场堵 可打 手牌');
for (let t = 6; t <= 22; t += 1) {
  const w = byTurn.get(`win#${t}`);
  const l = byTurn.get(`loss#${t}`);
  if (!w && !l) continue;
  const fmt = (e) => (e
    ? `${String(e.frames).padStart(4)} ${pct(e.sat, e.frames).padStart(6)} ${(e.field / e.frames).toFixed(2).padStart(5)}`
      + ` ${(e.ok / e.frames).toFixed(2).padStart(4)} ${(e.n / e.frames).toFixed(2).padStart(4)}`
    : '      -      -     -    -    -');
  console.log(`  t${String(t).padStart(2)}  | ${fmt(w)} | ${fmt(l)}`);
}
if (samples.length) {
  console.log('\n=== 败局末段帧样本 ===');
  for (const s of samples) console.log(s);
}
