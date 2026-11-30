// 线路验证器：把一条**人工指定**的动作线路在真实引擎上逐步执行，
// 打印每步是否合法、PP/combo/场面如何变化，以及走完后能否继续。
//
// 用途：验证「正确动作应该是什么」这类假设。人工线路走不通时，
// 用它定位是**规则非法**、**PP 不够**、还是**引擎没暴露该动作**。
//
// 用法：
//   node tools/train/tmp_linecheck.mjs --seed 20260202 --k 2 --turn 5 \
//     --line "PLAY|爱意天使,ACT|神域的物证,PLAY|根延潜伏者,EVOLVE|虫风花,ATK|根延潜伏者|奋厉追赶"
//
// 线路语法（逗号分隔，字段用 | 分隔）：
//   PLAY|<卡名子串>[|<第几个>]     打出
//   ACT|<护符名子串>               启动
//   EVOLVE|<随从名子串>            进化
//   ATK|<攻击者名子串>[|<第几个>]|<目标名子串 或 LEADER>
//   END                            结束回合
import { readFileSync } from 'node:fs';

import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { enumerateActions } from '../../src/core/legality.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { loadDeployModel, buildDeployOpts, pickDeployAction } from '../../src/decide/deploy.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';
import { foeThreatAtk } from '../../src/decide/clear-plan.js';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] != null ? argv[i + 1] : d;
};

const SEED = Number(arg('seed', 20260202));
const K = Number(arg('k', 2));
const TURN = Number(arg('turn', 5));
const MAIN = Number(arg('deck', 142));
const OPP = Number(arg('opp-deck', 39));
const MAXT = Number(arg('max-turns', 40));
const MAX_STEPS = Number(arg('max-steps', 4000));
const FOLLOW = Number(arg('follow', 0));   // 走完线路后再用 A4 继续该回合/后续几步
const LINE = String(arg('line', '')).split(',').map((s) => s.trim()).filter(Boolean);

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];

const cardNameOf = (id) => {
  const hit = (cards.cards ?? []).find((c) => String(c?.cardId ?? c?.id) === String(id));
  return hit?.name ?? `#${id}`;
};

const PHI_MODEL = loadDeployModel(MAIN).model;
const a4Opts = buildDeployOpts(deck, PHI_MODEL);
const pickA4 = (st) => pickDeployAction(st, ruleset, a4Opts)?.action ?? { type: 'END_TURN' };
const oppPick = (st) => {
  const w = resolvePhi(oppDeck);
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { weights: w, phi: w });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const norm = (s) => String(s ?? '').replace(/\s+/g, '');
// 卡库里的 `keywords` 是**卡面文本词提取**，不是运行时可用的能力：
// 例如根延潜伏者 `10912110` 的 keywords 写着「入场曲/连击/毁灭」，但毁灭是
// 【连击3】时给**加入手牌的妖精**挂的 handKeyword，本体并没有毁灭。
// 所以标记只能取「运行时真实授予」：场面看 grants 的增量，手牌看 keywords 相对卡库的差集。
const BASE_KW = new Map();
for (const c of cards.cards ?? []) {
  const id = String(c?.cardId ?? c?.id);
  BASE_KW.set(id, new Set(Array.isArray(c?.keywords) ? c.keywords.map(String) : []));
}
const baseKwOf = (cardId) => BASE_KW.get(String(cardId)) ?? new Set();
const MARK_KWS = ['毁灭', '突进', '疾驰', '守护', '潜行', '虹吸', '屏障'];
const marksOf = (list) => (Array.isArray(list) ? list : [])
  .filter((k) => MARK_KWS.includes(String(k))).join('/');
const boardLine = (b) => (Array.isArray(b) && b.length
  ? b.map((u) => `${u.name} ${u.attack}/${u.health}${u.evolved ? '(进)' : ''}`
    + `{${marksOf(u.grants) || '-'}}`).join('　')
  : '（空场）');
const comboOf = (s) => Number(s?.counters?.combo ?? 0) || 0;
// 手牌：只标「卡库没有、运行时被追加」的词（handKeyword 走 draw.js/tohand.js 追加到 keywords）。
const kwMark = (c) => {
  const own = Array.isArray(c?.keywords) ? c.keywords.map(String) : [];
  const extra = own.filter((k) => !baseKwOf(c?.cardId ?? c?.id).has(k) && MARK_KWS.includes(k));
  return extra.length ? `(${extra.join('/')})` : '';
};
const handLine = (h) => (Array.isArray(h) && h.length
  ? h.map((c, i) => `[${i}]${c.name}(${c.cost})${kwMark(c)}`).join('　')
  : '（空）');
const amuletLine = (a) => (Array.isArray(a) && a.length
  ? a.map((x, i) => `[${i}]${x.name}${x.hasActivatedThisTurn ? '(已启动)' : ''}`).join('　')
  : '（无）');

const describe = (st, act) => {
  if (!act) return '（无动作）';
  const side = st.activePlayer === 'me' ? 'me' : 'op';
  const nm = (s, i) => (s === 'me' ? st?.me?.board : st?.opponent?.board)?.[Number(i)]?.name ?? `#${i}`;
  switch (act.type) {
    case 'END_TURN': return '结束回合';
    case 'PLAY_CARD': {
      const n = st.activePlayer === 'me'
        ? (st?.me?.hand?.[Number(act.handIndex)]?.name ?? `#${act.handIndex}`)
        : cardNameOf(act.cardId);
      let s = `打出「${n}」`;
      if (act.playMode) s += `（${act.playMode}）`;
      if (Number.isFinite(Number(act.targetIndex))) s += ` → ${nm(side === 'me' ? 'opponent' : 'me', act.targetIndex)}`;
      return s;
    }
    case 'ATTACK':
      return act.targetKind === 'LEADER'
        ? `「${nm(side, act.attackerIndex)}」攻击主战者`
        : `「${nm(side, act.attackerIndex)}」攻击「${nm(side === 'me' ? 'opponent' : 'me', act.targetIndex)}」`;
    case 'EVOLVE': return `${act.mode === 'super' ? '超进化' : '进化'}「${nm(side, act.attackerIndex)}」`;
    case 'ACTIVATE': {
      const am = st?.[side === 'me' ? 'me' : 'opponent']?.amulets?.[Number(act.amuletIndex)]?.name;
      return `启动护符「${am ?? `#${act.amuletIndex}`}」`;
    }
    case 'FUSION': return `融合「${st?.me?.hand?.[Number(act.handIndex)]?.name ?? `#${act.handIndex}`}」`;
    default: return String(act.type);
  }
};

// ---- DSL → 候选下标 ----
const parseTok = (tok) => {
  const f = tok.split('|').map((s) => s.trim());
  const kind = String(f[0] ?? '').toUpperCase();
  if (kind === 'END') return { kind: 'END' };
  if (kind === 'ATK') {
    const nth = /^\d+$/.test(f[2] ?? '') ? Number(f[2]) : 1;
    const target = /^\d+$/.test(f[2] ?? '') ? f[3] : f[2];
    return { kind: 'ATK', a: f[1] ?? '', target: target ?? '', nth };
  }
  if (kind === 'EVOLVE') {
    // EVOLVE|<随从名子串>[|<modeIndex>|super]：进化时重放入场曲的【模式】卡（虫风花）要能选分支；
    // 第三段写 super 表示要走**超进化**（EP/SEP 不同池子，同一随从两种都可能有候选）。
    const f2 = String(f[2] ?? '');
    return {
      kind,
      a: f[1] ?? '',
      super: f2.toLowerCase() === 'super',
      modeIndex: /^\d+$/.test(f2) ? Number(f2) : null,
    };
  }
  return { kind, a: f[1] ?? '', nth: Number(f[2]) || 1 };
};

const findIdx = (cur, acts, sp) => {
  const hit = [];
  for (const [i, a] of acts.entries()) {
    if (sp.kind === 'PLAY' && a.type === 'PLAY_CARD') {
      const n = norm(cur?.me?.hand?.[Number(a.handIndex)]?.name);
      if (n.includes(norm(sp.a))) hit.push(i);
    } else if (sp.kind === 'ACT' && a.type === 'ACTIVATE') {
      const n = norm(cur?.me?.amulets?.[Number(a.amuletIndex)]?.name);
      if (n.includes(norm(sp.a))) hit.push(i);
    } else if (sp.kind === 'EVOLVE' && a.type === 'EVOLVE') {
      const n = norm(cur?.me?.board?.[Number(a.attackerIndex)]?.name);
      if (!n.includes(norm(sp.a))) continue;
      // 超进化 / 普通进化是两支不同的候选（池子不同），按 sp.super 严格区分。
      if (sp.super ? a.mode !== 'super' : a.mode === 'super') continue;
      // 指定了 modeIndex 就只认那支；没指定时优先无 modeIndex 的旧形状，再退回第一支。
      if (sp.modeIndex != null) {
        if (Number(a.modeIndex) === sp.modeIndex) hit.push(i);
      } else if (a.modeIndex === undefined) hit.push(i);
    } else if (sp.kind === 'ATK' && a.type === 'ATTACK') {
      const an = norm(cur?.me?.board?.[Number(a.attackerIndex)]?.name);
      if (!an.includes(norm(sp.a))) continue;
      if (String(sp.target).toUpperCase() === 'LEADER') {
        if (a.targetKind === 'LEADER') hit.push(i);
      } else {
        const tn = norm(cur?.opponent?.board?.[Number(a.targetIndex)]?.name);
        if (a.targetKind !== 'LEADER' && tn.includes(norm(sp.target))) hit.push(i);
      }
    }
  }
  return hit.length ? (hit[sp.nth - 1] ?? hit[0]) : -1;
};

const mkEnv = (seed) => new VectorEnv({
  ruleset, cards, deckPool: [deck, oppDeck], cardIdx,
  numEnvs: 1, seed, maxTurns: MAXT,
  deckMode: 'vsPool', seatMode: 'alternate',
  opponentDecider: oppPick,
});

const env = mkEnv(SEED);
await env.observe();
const targetEp = K + 1;
let epNow = 0;
let probe = null;

outer:
while (epNow < targetEp) {
  for (let n = 0; n < MAX_STEPS; n += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) { await env.observe(); continue; }
    if (epNow + 1 === targetEp && Number(st.turn) === TURN && st.activePlayer === 'me') {
      probe = st;
      break outer;
    }
    const picked = st.activePlayer === 'me' ? pickA4(st) : oppPick(st);
    let ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (ai < 0) ai = acts.findIndex((x) => x?.type === 'END_TURN');
    if (ai < 0) ai = acts.length - 1;
    const sres = await env.step([ai]);
    const over = sres?.termReason?.[0] ?? null;
    await env.observe();
    if (over) { epNow += 1; break; }
    if (n === MAX_STEPS - 1) epNow += 1;
  }
}
if (!probe) {
  console.error(`没找到 seed ${SEED} 局#${K} 的 T${TURN} 我方回合起点`);
  process.exit(1);
}

console.log(`\n=== seed ${SEED} 局#${K}　T${TURN} 起点（前进阶段用 A4）===`);
console.log(`我方 HP ${probe.me?.health}　PP ${probe.me?.resource}/${probe.me?.maxResource}`
  + `　EP ${probe.me?.epRemaining} SEP ${probe.me?.sepRemaining}　combo ${comboOf(probe.me)}`);
console.log(`我方场面：${boardLine(probe.me?.board)}`);
console.log(`我方护符：${amuletLine(probe.me?.amulets)}`);
console.log(`我方手牌：${handLine(probe.me?.hand)}`);
console.log(`敌方 HP ${probe.opponent?.health}　场面：${boardLine(probe.opponent?.board)}`
  + `（场攻 ${foeThreatAtk(probe.opponent?.board)}）`);

console.log(`\n=== 执行人工线路（${LINE.length} 步）===`);
let stepNo = 0;
for (const tok of LINE) {
  const cur = env.stateAt[0];
  const acts = env.actions[0];
  if (!cur || !Array.isArray(acts) || !acts.length) {
    console.log(`  ${stepNo + 1}. [${tok}] 局面不可决策（已终局？）`);
    break;
  }
  if (Number(cur.turn) !== TURN || cur.activePlayer !== 'me') {
    console.log(`  ${stepNo + 1}. [${tok}] 已离开我方 T${TURN}（现在 T${cur.turn} / ${cur.activePlayer}）`);
    break;
  }
  const sp = parseTok(tok);
  const idx = findIdx(cur, acts, sp);
  if (idx < 0) {
    console.log(`  ${stepNo + 1}. [${tok}] ✗ 非法/引擎没暴露。当前候选：`);
    for (const [i, a] of acts.entries()) console.log(`        [${i}] ${describe(cur, a)}`);
    break;
  }
  const act = acts[idx];
  console.log(`  ${stepNo + 1}. [${tok}] → ${describe(cur, act)}`
    + `　（PP ${cur.me?.resource} combo ${comboOf(cur.me)}）`);
  const sres = await env.step([idx]);
  const over = sres?.termReason?.[0] ?? null;
  await env.observe();
  stepNo += 1;
  if (over) {
    const a = env.stateAt[0];
    console.log(`     ⇒ 终局 ${over}（我方 ${a?.me?.health} / 敌方 ${a?.opponent?.health}）`);
    break;
  }
  const nxt = env.stateAt[0];
  if (!nxt) break;
  console.log(`        我方 HP ${nxt.me?.health}　敌方 HP ${nxt.opponent?.health}`
    + `　PP ${nxt.me?.resource}/${nxt.me?.maxResource}`
    + `　combo ${comboOf(nxt.me)}　EP ${nxt.me?.epRemaining}`);
  console.log(`        我方 ${boardLine(nxt.me?.board)}`);
  console.log(`        护符 ${amuletLine(nxt.me?.amulets)}`);
  console.log(`        手牌 ${handLine(nxt.me?.hand)}`);
  console.log(`        敌方 ${boardLine(nxt.opponent?.board)}（场攻 ${foeThreatAtk(nxt.opponent?.board)}）`);
  if (act.type === 'END_TURN') break;
}

// ---- 走完线路后，用 A4 继续，看这条线到底成不成 ----
if (FOLLOW > 0) {
  console.log(`\n=== 线路走完后，A4 接手再走 ${FOLLOW} 步 ===`);
  for (let n = 0; n < FOLLOW; n += 1) {
    const cur = env.stateAt[0];
    const acts = env.actions[0];
    if (!cur || !Array.isArray(acts) || !acts.length) break;
    const picked = cur.activePlayer === 'me' ? pickA4(cur) : oppPick(cur);
    let ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (ai < 0) ai = acts.findIndex((x) => x?.type === 'END_TURN');
    if (ai < 0) ai = acts.length - 1;
    const act = acts[ai];
    console.log(`  T${cur.turn}/${cur.activePlayer}: ${describe(cur, act)}`);
    const sres = await env.step([ai]);
    const over = sres?.termReason?.[0] ?? null;
    await env.observe();
    if (over) {
      console.log(`  ⇒ 终局 ${over}（我方 ${env.stateAt[0]?.me?.health} / 敌方 ${env.stateAt[0]?.opponent?.health}）`);
      break;
    }
    if (act.type === 'END_TURN') break;
  }
}
