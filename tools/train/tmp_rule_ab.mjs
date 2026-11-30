// deck129 三条动作层规则的 A/B 探针：只统计「决策是否真的变了」，不出胜率。
//
// 用法：
//   node tools/train/tmp_rule_ab.mjs [--games 12] [--seed 88001] [--steps 12]
//
// 口径：同一局面下用两套 opts 各打一次分 ——
//   BASE = r12tuned 原样（weights=resolvePhi(deck), steps 12）
//   RULE = BASE + 三条规则（启动分档 + 虹吸形态 + 超进化留贝尔铁佐）
// 对局按 RULE 真实推进（我方），同时记录 BASE 会选什么，输出分歧率与分类明细。
// 胜率对比不在这里做（走 bench.mjs 的 720 局口径）。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE } from '../../src/decide/heuristic.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : d;
};
const GAMES = Number(arg('games', 12));
const DI = Number(arg('deck', 129));
const MAX_TURNS = Number(arg('max-turns', 40));
const STEPS = Number(arg('steps', 12));
const SEED0 = Number(arg('seed', 88001));

const DETECTIVE = '11024110'; // 表里侦探·诺·莱芙
const BELTEZO = '10924120'; // 武皇的变貌·贝尔铁佐

const { decks } = await loadDecks();
const deck = decks[DI];
if (!deck) throw new Error(`deck 缺失: ${DI}`);
const ruleset = await loadRuleset();
const cardsDb = await loadCards();
const nm = (id) => cardsDb.byId(String(id))?.name ?? `#${id}`;
const W = resolvePhi(deck);

const BASE = { weights: W, keywords: KEYWORD_VALUE, steps: STEPS };
const RULE = {
  ...BASE,
  activateBias: -10, activateHotBias: 18, activateHotCards: [DETECTIVE],
  siphonBias: 6, siphonCards: [DETECTIVE],
  reserveSuperBias: -20, reserveSuperCards: [BELTEZO],
  reserveSuperWhenLeft: 1,
};

const pick = (st, opts) => {
  const { actions, scores } = scoreCandidatesRollout(st, ruleset, opts);
  if (!actions?.length) return { type: 'END_TURN' };
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const oppPick = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic');
  if (!actions?.length) return { type: 'END_TURN' };
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const sig = (a) => {
  const t = String(a?.type ?? '?');
  if (t === 'PLAY_CARD') return `出牌 ${nm(a.cardId)}`;
  if (t === 'ACTIVATE') return `启动 ${nm(a.cardId)}`;
  if (t === 'EVOLVE') return `进化(${a.mode ?? 'normal'}) ${nm(a.cardId ?? '')}`;
  if (t === 'ATTACK') return `攻击 ${a.targetKind === 'LEADER' ? '主战者' : '随从'}`;
  return t;
};

const stat = {
  decisions: 0, diverge: 0, pairs: new Map(),
  actBase: 0, actRule: 0, actWithDet: 0, actNoDet: 0,
  detPlayed: { siphon: 0, haste: 0 },
  detBase: { siphon: 0, haste: 0 },
  superTargets: new Map(),
};

for (let gid = 0; gid < GAMES; gid += 1) {
  const seed = SEED0 + gid * 7919;
  const ad = createMockAdapter({
    ruleset, cards: cardsDb, decks: [deck, deck], seed,
    gameId: `ruleab-${gid}`, maxTurns: MAX_TURNS,
    mySeat: gid % 2 === 0 ? 'first' : 'second',
    opponentDecider: (st) => oppPick(st),
  });
  let st = await ad.readState();
  let guard = 0;
  while (!ad.isOver() && guard++ < 60) {
    for (let i = 0; i < 200; i += 1) {
      const rb = pick(st, BASE);
      const rr = pick(st, RULE);
      stat.decisions += 1;
      const hand = Array.isArray(st?.me?.hand) ? st.me.hand : [];
      const hasDet = hand.some((c) => String(c?.cardId ?? '') === DETECTIVE);
      if (rb.type === 'ACTIVATE') stat.actBase += 1;
      if (rr.type === 'ACTIVATE') {
        stat.actRule += 1;
        if (hasDet) stat.actWithDet += 1; else stat.actNoDet += 1;
      }
      if (sig(rb) !== sig(rr)) {
        stat.diverge += 1;
        const k = `${sig(rb)} → ${sig(rr)}`;
        stat.pairs.set(k, (stat.pairs.get(k) ?? 0) + 1);
      }
      // 表里侦探打出时的形态（按打出前的手牌身材判），两套策略各记一份
      for (const [tag, act] of [['rule', rr], ['base', rb]]) {
        if (act.type !== 'PLAY_CARD' || String(act.cardId ?? '') !== DETECTIVE) continue;
        const hc = hand[Number(act.handIndex)] ?? null;
        const a = Number(hc?.attack ?? 0);
        const l = Number(hc?.health ?? 0);
        if (a > 0 && l > 0) {
          if (a < l) stat[tag === 'rule' ? 'detPlayed' : 'detBase'].siphon += 1;
          else if (a > l) stat[tag === 'rule' ? 'detPlayed' : 'detBase'].haste += 1;
        }
      }
      // 超进化目标
      if (rr.type === 'EVOLVE' && String(rr.mode ?? '') === 'super') {
        const bi = Number(rr.attackerIndex ?? rr.index ?? 0) || 0;
        const bu = Array.isArray(st?.me?.board) ? st.me.board[bi] : null;
        const cid = String(bu?.cardId ?? '');
        const key = cid === BELTEZO ? '贝尔铁佐' : (cid ? nm(cid) : '?');
        stat.superTargets.set(key, (stat.superTargets.get(key) ?? 0) + 1);
      }
      if (rr.type === 'END_TURN') break;
      const r = await ad.doAction(rr);
      if (!r?.ok) break;
      st = await ad.readState();
      if (ad.isOver()) break;
    }
    if (ad.isOver()) break;
    const r = await ad.doAction({ type: 'END_TURN' });
    if (!r?.ok) break;
    st = await ad.readState();
  }
}

const pct = (a, b) => (b ? ((a / b) * 100).toFixed(2) : '0.00');
console.log(`决策点 ${stat.decisions}　分歧 ${stat.diverge} (${pct(stat.diverge, stat.decisions)}%)`);
console.log(`ACTIVATE 次数：BASE ${stat.actBase} / RULE ${stat.actRule}`);
console.log(`  RULE 启动时手牌有表里侦探 ${stat.actWithDet}　无 ${stat.actNoDet}`);
console.log(`表里侦探打出形态：BASE 虹吸 ${stat.detBase.siphon} / 疾驰 ${stat.detBase.haste}　RULE 虹吸 ${stat.detPlayed.siphon} / 疾驰 ${stat.detPlayed.haste}`);
const st4 = [...stat.superTargets.entries()].sort((a, b) => b[1] - a[1]);
console.log(`超进化目标（RULE）：${st4.length ? st4.map(([k, v]) => `${k}×${v}`).join('　') : '无'}`);
const top = [...stat.pairs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
console.log('分歧明细（前 12）：');
for (const [k, v] of top) console.log(`  ${k}  ×${v}`);
