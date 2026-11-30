// 逐回合真适配器诊断：每个回合打印资源、手牌、双方场面与本题实际选中的动作序列。
// 目的：回答「0% 对位是因为有牌不打 / 资源浪费，还是牌表本身撑不住」。
// 用法：node tools/train/tmp_d64_diag.mjs [--games 1] [--deck 64] [--opp-deck 10] [--max-turns 40]
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : d;
};
const GAMES = Number(arg('games', 1));
const DI = Number(arg('deck', 64));
const OI = Number(arg('opp-deck', 10));
const MAX_TURNS = Number(arg('max-turns', 40));
const DUMP_TURN = Number(arg('dump-turn', -1));

const ruleset = await loadRuleset();
const cardsDb = loadCards();
const decks = loadDecks().decks;
const deck = decks[DI];
const oppDeck = decks[OI];

const heurDecider = (st, rs) => {
  const { actions, scores } = scoreCandidates(st, rs, 'heuristic');
  if (!actions || !actions.length) return null;
  return actions[argmaxIndex(scores)];
};

const nameOf = (id) => {
  const c = cardsDb.byId?.[id] ?? cardsDb.byId?.[String(id)];
  return c?.name ?? String(id);
};
const handStr = (side) => {
  const h = Array.isArray(side?.hand) ? side.hand : [];
  if (!h.length) return '(空)';
  return h.map((c) => `${nameOf(c.cardId ?? c.id)}${Number.isFinite(Number(c.cost)) ? `(${c.cost})` : ''}`).join(' ');
};
const boardStr = (side) => {
  const b = Array.isArray(side?.board) ? side.board : [];
  if (!b.length) return '(空)';
  return b.map((u) => `${nameOf(u.cardId ?? u.id)} ${u.attack}/${u.health}`).join(' | ');
};
const amuletStr = (side) => {
  const a = Array.isArray(side?.amulets) ? side.amulets : [];
  if (!a.length) return '';
  return ` 护符[${a.map((x) => nameOf(x.cardId ?? x.id)).join(',')}]`;
};
const graveStr = (side) => {
  const g = side?.cemetery ?? null;
  if (!g) return '?';
  const entries = Array.isArray(g.entries) ? g.entries : [];
  const names = Array.isArray(g.names) ? g.names : [];
  const tot = Number(g.count ?? 0);
  if (!tot && !entries.length && !names.length) return '(空)';
  if (entries.length) {
    const tally = new Map();
    for (const e of entries) {
      const n = `${e.name ?? nameOf(e.cardId)}(${e.cost})`;
      tally.set(n, (tally.get(n) || 0) + 1);
    }
    return `总${tot} [${[...tally.entries()].map(([n, k]) => (k > 1 ? `${n}x${k}` : n)).join(',')}]`;
  }
  return `总${tot} [${names.join(',')}]`;
};
const actStr = (a) => {
  if (!a) return '(none)';
  if (a.type === 'END_TURN') return 'END_TURN';
  if (a.type === 'PLAY_CARD') return `PLAY ${nameOf(a.cardId)}${a.modeIndex !== undefined ? `:m${a.modeIndex}` : ''}${a.mode ? `:${a.mode}` : ''}${a.targetIndex != null ? ` ->t${a.targetIndex}` : ''}`;
  if (a.type === 'EVOLVE') return `EVOLVE#${a.attackerIndex}${a.mode ? ` ${a.mode}` : ''}`;
  if (a.type === 'ATTACK') return `ATK#${a.attackerIndex}->${a.targetType ?? ''}${a.targetIndex ?? ''}`;
  return `${a.type}${a.attackerIndex != null ? `#${a.attackerIndex}` : ''}`;
};

for (let gid = 0; gid < GAMES; gid += 1) {
  const ad = createMockAdapter({
    ruleset,
    cards: cardsDb,
    decks: [deck, oppDeck],
    seed: 20260101 + gid * 7919,
    gameId: `dg-${gid}`,
    maxTurns: MAX_TURNS,
    mySeat: gid % 2 === 0 ? 'first' : 'second',
    opponentDecider: heurDecider,
  });
  console.log(`\n===== 局${gid} (${gid % 2 === 0 ? '先手' : '后手'}) vs deck${OI} =====`);
  let lastTurn = -1;
  let turnActs = [];
  for (let step = 0; step < 400; step += 1) {
    if (ad.isOver()) break;
    const st = await ad.readState();
    const t = Number(st?.turn ?? 0);
    if (t !== lastTurn) {
      if (lastTurn >= 0) console.log(`  ⇒ [${lastTurn}] ${turnActs.join(' ; ') || '(无动作)'}`);
      turnActs = [];
      lastTurn = t;
      const me = st?.me ?? {};
      const op = st?.opponent ?? {};
      console.log(`[T${t}] 我 PP=${me.resource}/${me.maxResource} HP=${me.health}/${me.maxHealth} 手[${handStr(me)}]${amuletStr(me)}`);
      console.log(`      我场 ${boardStr(me)}`);
      console.log(`      我墓 ${graveStr(me)}`);
      console.log(`      对手 HP=${op.health}/${op.maxHealth} PP=${op.resource}/${op.maxResource} 手牌数=${op.handCount}`);
      console.log(`      对手场 ${boardStr(op)}`);
    }
    if (gid === 0 && DUMP_TURN >= 0 && t === DUMP_TURN) {
      const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic');
      const rows = actions.map((a, i) => ({ a, s: Number(scores?.[i] ?? NaN) }));
      rows.sort((x, y) => y.s - x.s);
      console.log(`  --- 候选 ${rows.length} 个（按分降序，前 20）---`);
      for (const r of rows.slice(0, 20)) console.log(`      ${r.s.toFixed(2).padStart(10)}  ${actStr(r.a)}`);
      const atks = rows.filter((r) => r.a?.type === 'ATTACK');
      console.log(`      ATTACK 候选 ${atks.length} 个，第1个完整结构=${atks.length ? JSON.stringify(atks[0].a) : '(none)'}`);
      const keys = new Set();
      for (const r of atks) for (const k of Object.keys(r.a ?? {})) keys.add(k);
      console.log(`      ATTACK 候选字段=${[...keys].join(',') || '(none)'}`);
      for (const r of atks) console.log(`         ${r.s.toFixed(2).padStart(9)}  ${JSON.stringify(r.a)}`);
      const face = rows.filter((r) => r.a?.type === 'ATTACK' && String(r.a?.targetType ?? '') === 'leader');
      console.log(`      ATK打脸候选(targetType=leader)=${face.length}`);
    }
    const picked = heurDecider(st, ruleset);
    if (!picked) break;
    turnActs.push(actStr(picked));
    const r = await ad.doAction(picked);
    if (!r?.ok) { turnActs.push(`(失败:${r?.note ?? '?'})`); break; }
  }
  if (lastTurn >= 0) console.log(`  ⇒ [${lastTurn}] ${turnActs.join(' ; ') || '(无动作)'}`);
  const stEnd = await ad.readState().catch(() => null);
  const res = ad.result();
  console.log(`结果 winner=${res?.winner ?? '?'} 我方HP=${stEnd?.me?.health} 对手HP=${stEnd?.opponent?.health}/${stEnd?.opponent?.maxHealth}`);
}
