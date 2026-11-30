// deck 129 对局日志：只输出【出牌 / 手牌 / 场面】，全部用卡名，不显示 id。
//
// 用法：
//   node tools/train/tmp_d129_log.mjs --games 1 --seed 88001 [--deck 129] [--steps 12]
// 我方 = r12 系列 rollout 决策（resolvePhi(deck) 权重），对手 = 单步启发式，双方同卡组。
//
// 注意 adapter 的控制权模型：readState() 只会看到「轮到我方」的局面，对手的整个回合
// 在 doAction({type:'END_TURN'}) 内部一次跑完。所以要看到对手出了什么牌，只能用
// opponentDecider 钩子把它的每一手记下来（钩子拿到的是 viewer='opponent' 的投影，
// 那份投影里 me 就是对手自己）。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE } from '../../src/decide/heuristic.js';
import { resolvePhi, resolveActionTuning } from '../../src/decide/deck-phi.js';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : d;
};
const GAMES = Number(arg('games', 1));
const DI = Number(arg('deck', 129));
const MAX_TURNS = Number(arg('max-turns', 40));
const STEPS = Number(arg('steps', 12));
const SEED0 = Number(arg('seed', 88001));

const { decks } = await loadDecks();
const deck = decks[DI];
if (!deck) throw new Error(`deck 缺失: ${DI}`);
const ruleset = await loadRuleset();
const cardsDb = await loadCards();

// 卡库里的 id 是字符串，byId 只认原样 key，数字查不到（返回 null）。
const nm = (id) => cardsDb.byId(String(id))?.name ?? `#${id}`;
const W = resolvePhi(deck);
// 卡组自带动作层旋钮（规则 1+2），让 log 反映实际部署打法。
const TUNE = resolveActionTuning(deck);
const pad = (a, i) => (Array.isArray(a) ? a[i] : null);

const myPick = (st) => {
  const { actions, scores } = scoreCandidatesRollout(st, ruleset, {
    weights: W, keywords: KEYWORD_VALUE, steps: STEPS, ...TUNE,
  });
  if (!actions?.length) return { type: 'END_TURN' };
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const oppPick = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic');
  if (!actions?.length) return { type: 'END_TURN' };
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

function desc(a, st) {
  const act = st?.activePlayer === 'me' ? st.me : st.opponent;
  const foe = st?.activePlayer === 'me' ? st.opponent : st.me;
  const t = String(a?.type ?? '?');
  if (t === 'PLAY_CARD') return `出牌 ${nm(a.cardId)}${a.mode ? `（${a.mode}）` : ''}`;
  if (t === 'ATTACK') {
    const u = pad(act?.board, a.attackerIndex ?? -1);
    const d = Number.isInteger(a.targetIndex) ? pad(foe?.board, a.targetIndex) : null;
    return `${u ? nm(u.cardId) : '?'} 攻击 ${d ? nm(d.cardId) : '主战者'}`;
  }
  if (t === 'EVOLVE' || t === 'SUPER_EVOLVE') {
    const u = pad(act?.board, a.unitIndex ?? a.targetIndex ?? a.attackerIndex ?? -1);
    return `进化 ${u ? nm(u.cardId) : '?'}`;
  }
  if (t === 'ACTIVATE') {
    const i = a.amuletIndex ?? a.targetIndex ?? -1;
    const am = pad(act?.amulets, i) ?? pad(act?.board, i);
    return `启动 ${am ? nm(am.cardId) : '?'}`;
  }
  if (t === 'USE_EXTRA_PP') return '透支PP';
  if (t === 'END_TURN') return '结束回合';
  return t;
}

const side = (s) => {
  const us = (s?.board ?? []).filter((u) => (u?.health ?? 0) > 0)
    .map((u) => `${nm(u.cardId)} ${u.attack ?? '?'}/${u.health ?? '?'}`);
  const am = (s?.amulets ?? []).map((a) => `${nm(a.cardId)}(护符)`);
  const all = [...us, ...am];
  return all.length ? all.join(' | ') : '—';
};
const handOf = (s) => {
  const h = (s?.hand ?? []).map((c) => nm(c.cardId));
  return h.length ? `${h.length}张 ${h.join('、')}` : '—';
};

function flushMine(st, acts) {
  if (!st) return;
  console.log(`\n── T${st.turn} 我方 ──`);
  console.log(`  手牌：${handOf(st.me)}`);
  console.log(`  我方场面：${side(st.me)}`);
  console.log(`  对手场面：${side(st.opponent)}`);
  console.log(`  血量：我 ${st.me?.health ?? '?'} / 敌 ${st.opponent?.health ?? '?'}`);
  if (acts.length) console.log(`  动作：${acts.join(' → ')}`);
}

function flushOpp(acts, after) {
  if (!acts.length) return;
  console.log(`\n── T${after?.turn ?? '?'} 对手 ──`);
  console.log(`  动作：${acts.join(' → ')}`);
  console.log(`  对手场面：${side(after?.opponent)}`);
  console.log(`  我方场面：${side(after?.me)}`);
  console.log(`  血量：我 ${after?.me?.health ?? '?'} / 敌 ${after?.opponent?.health ?? '?'}`);
}

for (let gid = 0; gid < GAMES; gid += 1) {
  const seed = SEED0 + gid * 7919;
  const first = gid % 2 === 0;
  let oppActs = [];
  const ad = createMockAdapter({
    ruleset, cards: cardsDb, decks: [deck, deck], seed,
    gameId: `d129log-${gid}`, maxTurns: MAX_TURNS, mySeat: first ? 'first' : 'second',
    opponentDecider: (st) => {
      const p = oppPick(st);
      oppActs.push(desc(p, st));
      return p;
    },
  });
  console.log(`\n════════════════════════════════════════`);
  console.log(`对局 ${gid}　${deck.name ?? `deck${DI}`} 镜像　我方${first ? '先手' : '后手'}　seed ${seed}`);
  console.log(`════════════════════════════════════════`);

  let st = await ad.readState();
  let guard = 0;
  while (!ad.isOver() && guard++ < 60) {
    // ---- 我方回合：逐个动作推进，直到自己要求结束回合 ----
    const start = st;
    const acts = [];
    for (let i = 0; i < 200; i += 1) {
      const p = myPick(st);
      if (p.type === 'END_TURN') break;
      const r = await ad.doAction(p);
      if (!r?.ok) { acts.push(`[${String(p.type)} 被拒：${r?.note ?? ''}]`); break; }
      acts.push(desc(p, st));
      st = await ad.readState();
      if (ad.isOver()) break;
    }
    flushMine(start, acts);
    if (ad.isOver()) break;
    // ---- 结束回合：对手的整回合在这里内部跑完 ----
    oppActs = [];
    const r = await ad.doAction({ type: 'END_TURN' });
    if (!r?.ok) { console.log(`  [结束回合被拒：${r?.note ?? ''}]`); break; }
    st = await ad.readState();
    flushOpp(oppActs, st);
  }
  const fin = await ad.readState().catch(() => null);
  const res = (fin?.opponent?.health ?? 1) <= 0 ? '我方胜'
    : (fin?.me?.health ?? 1) <= 0 ? '我方负' : '未分胜负';
  console.log(`\n结果：${res}　（T${fin?.turn ?? '?'}，我 ${fin?.me?.health ?? '?'} / 敌 ${fin?.opponent?.health ?? '?'}）`);
}
