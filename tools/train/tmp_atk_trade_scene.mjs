// 场面交换探针：把 `earlyAtkTradeWeight` 这一项的贡献单独隔离出来看。
//
// 做法：在真实对局的 t3 state 上替换双方 board，构造指定场面；
// 对每个 ATTACK 动作分别用 w=0 / w=8 调 scoreAction，
// 两者相减 = 这一项的净贡献（其余项在两次调用里完全相同，相减即消掉）。
//
// 用户要验的三类场面：
//   1. 突进随从打不了脸 ⇒ 撞 2/2、撞 1/1 都该是**赚**（不是打平/亏）
//   2. 普通随从放弃打脸去换怪 ⇒ 按「敌方损失攻击力 − 自身攻击力」计价
//   3. 多个小怪啃一个大怪 ⇒ 逐击累加，合计应等于「总收益 − 总投入」
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { applyActionLocally } from '../../src/core/legality.js';
import { KEYWORD_VALUE, VALUE, scoreAction } from '../../src/decide/heuristic.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 130));
const OPP = Number(arg('opp-deck', 0));
const BASE = Number(arg('seed', 20307615));
const W_AT = Number(arg('w', 8));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];

const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const env = new VectorEnv({
  ruleset, cards, deckPool: [deck, oppDeck], cardIdx,
  numEnvs: 1, seed: BASE >>> 0, maxTurns: 40, deckMode: 'vsPool', opponentDecider: heurDecide,
});
await env.observe();

// ── 跑到一个「我方回合、回合数小于进化回合」的 state ──────────────
let st0 = null;
for (let guard = 0; guard < 4000; guard += 1) {
  const st = env.stateAt[0];
  const acts = env.actions[0] ?? [];
  if (!st || !acts.length) break;
  const mine = st.activePlayer === 'me';
  const evoAt = st.mySeat === 'second' ? 4 : 5;
  if (mine && st.turn >= 2 && st.turn < evoAt && Array.isArray(st.opponent?.board)) {
    st0 = st;
    break;
  }
  const want = mine
    ? scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE })
    : scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  const wa = want.actions[argmaxIndex(want.scores)];
  let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(wa));
  if (a < 0) { const e = acts.findIndex((x) => x?.type === 'END_TURN'); a = e >= 0 ? e : acts.length - 1; }
  const res = await env.step([a]);
  if (res?.termReason?.[0] != null) break;
  await env.observe();
}
if (!st0) { console.error('没找到合适的 state（t2..进化回合前）'); process.exit(1); }

console.log(`模板 state：t${st0.turn}  ${st0.mySeat}  me.board=${st0.me.board.length}  opp.board=${st0.opponent.board.length}`);
// 随从字段齐全的模板：优先用场上的，实在没有就用手牌里能当随从的卡
const tpl = st0.me.board[0] ?? st0.opponent.board[0] ?? null;
if (!tpl) { console.error('两边场上都没有随从，拿不到字段模板'); process.exit(1); }

const U = (atk, hp, grants = []) => ({ ...tpl, attack: atk, health: hp, maxHealth: hp, grants, canAttack: true });
const E = (atk, hp, grants = []) => ({ ...tpl, attack: atk, health: hp, maxHealth: hp, grants, canAttack: false });

const mk = (mine, opp) => ({
  ...st0,
  me: { ...st0.me, board: mine },
  opponent: { ...st0.opponent, board: opp },
});

const O0 = { keywords: KEYWORD_VALUE, weights: VALUE };
const OW = { keywords: KEYWORD_VALUE, weights: { ...VALUE, earlyAtkTradeWeight: W_AT } };

const scoreAt = (st, a) => {
  let nx;
  try { nx = applyActionLocally(st, a, ruleset); } catch (e) { return null; }
  return { s0: scoreAction(st, a, nx, O0), sw: scoreAction(st, a, nx, OW) };
};

const fmt = (x) => (x >= 0 ? `+${x.toFixed(2)}` : x.toFixed(2));

// ── 单步场面 ──────────────────────────────────────────────────
const scenes = [
  { name: '突进2攻 → 敌方2/2', me: [U(2, 2, ['rush'])], opp: [E(2, 2)], want: '赚（机会成本 0）' },
  { name: '突进2攻 → 敌方1/1', me: [U(2, 2, ['rush'])], opp: [E(1, 1)], want: '赚（机会成本 0）' },
  { name: '普通2攻 → 敌方2/2', me: [U(2, 2, [])], opp: [E(2, 2)], want: '平（2−2=0）' },
  { name: '普通2攻 → 敌方1/1', me: [U(2, 2, [])], opp: [E(1, 1)], want: '亏 1（1−2）' },
  { name: '普通2攻 → 敌方3/3（打不死）', me: [U(2, 2, [])], opp: [E(3, 3)], want: '亏 2（0−2）' },
  { name: '普通3攻 → 敌方1/1', me: [U(3, 1, [])], opp: [E(1, 1)], want: '亏 2（1−3）' },
  { name: '普通2攻 → 有守护的2/2', me: [U(2, 2, [])], opp: [E(2, 2, ['guard'])], want: '平（打不了脸，机会成本 0 ⇒ 该是赚 2？）' },
  { name: '疾驰2攻 → 敌方2/2', me: [U(2, 2, ['rush', 'canHitLeader'])], opp: [E(2, 2)], want: '平（能打脸，2−2=0）' },
  { name: '突进4攻 → 敌方2/2', me: [U(4, 2, ['rush'])], opp: [E(2, 2)], want: '赚 2（2−0）' },
  // 进化 = 数据层直接给 rush 标记（ruleset evolution.evolve.grants=["突进"] →
  // legality L1459-1462 翻成 rush 写进 grants），所以下面这几行等价于「进化后」。
  { name: '【进化后】4/4 → 敌方2/2', me: [U(4, 4, ['rush'])], opp: [E(2, 2)], want: '赚（同突进，机会成本 0）' },
  { name: '【进化后】4/4 → 敌方1/1', me: [U(4, 4, ['rush'])], opp: [E(1, 1)], want: '赚（同突进，机会成本 0）' },
  { name: '【超进化后】5/5 → 敌方4/4', me: [U(5, 5, ['rush'])], opp: [E(4, 4)], want: '赚（同突进，机会成本 0）' },
  { name: '【进化后+守护】4/4 → 2/2', me: [U(4, 4, ['rush'])], opp: [E(2, 2, ['guard'])], want: '赚（同突进，机会成本 0）' },
];

console.log('\n=== 单步换怪 ===');
console.log('  场面                          本项贡献   w=0 总分    w=' + W_AT + ' 总分   期望');
for (const sc of scenes) {
  const st = mk(sc.me, sc.opp);
  const r = scoreAt(st, { type: 'ATTACK', attackerIndex: 0, targetKind: 'UNIT', targetIndex: 0 });
  if (!r) { console.log(`  ${sc.name.padEnd(30)} 结算失败`); continue; }
  const d = r.sw - r.s0;
  console.log(`  ${sc.name.padEnd(30)} ${fmt(d).padStart(8)}   ${fmt(r.s0).padStart(8)}   ${fmt(r.sw).padStart(9)}   ${sc.want}`);
}

// ── 打脸 vs 换怪 ─────────────────────────────────────────────
// 注意：这里对「突进/疾驰」也构造了 LEADER 动作，但真实枚举不会给突进产出 LEADER
// （legality.canHitLeader 会挡）。这一栏只用来对比**同一攻击力**下两条路的相对高低。
console.log('\n=== 打脸 vs 换怪（同一只 2/2，敌方场上放一个 2/2 当备选）===');
for (const [nm, gr] of [['普通2攻', []], ['突进2攻', ['rush']], ['疾驰2攻', ['rush', 'canHitLeader']]]) {
  const st = mk([U(2, 2, gr)], [E(2, 2)]);
  const rl = scoreAt(st, { type: 'ATTACK', attackerIndex: 0, targetKind: 'LEADER' });
  const ru = scoreAt(st, { type: 'ATTACK', attackerIndex: 0, targetKind: 'UNIT', targetIndex: 0 });
  if (!rl || !ru) { console.log(`  ${nm}: 结算失败`); continue; }
  const dl = rl.sw - rl.s0;
  const du = ru.sw - ru.s0;
  console.log(`  ${nm.padEnd(10)} 打脸 ${fmt(dl).padStart(7)}   换2/2 ${fmt(du).padStart(7)}`
    + `   ⇒ ${du > dl ? '换怪更好' : du < dl ? '打脸更好' : '打平'}`);
}

// ── 多小怪啃一个大怪 ─────────────────────────────────────────
// 每击手工构造「打之前 / 打之后」两个 state，不经过 applyActionLocally ——
// 那一版要靠上一步的返回值传下去，攻击者的 canAttack 被消耗后后续几击静默变成空操作。
const chew = (n, atk, oppAtk, oppHp, grants = []) => {
  const rows = [];
  let total = 0;
  let hp = oppHp;
  for (let i = 0; i < n && hp > 0; i += 1) {
    const before = mk([U(atk, 2, grants)], [E(oppAtk, hp)]);
    hp -= atk;
    const after = mk([U(atk, 2, grants)], hp > 0 ? [E(oppAtk, hp)] : []);
    const act = { type: 'ATTACK', attackerIndex: 0, targetKind: 'UNIT', targetIndex: 0 };
    const d = scoreAction(before, act, after, OW) - scoreAction(before, act, after, O0);
    total += d;
    rows.push(`${fmt(d)}${hp > 0 ? '' : '(打死)'}`);
  }
  return { total, rows, spent: Math.min(n, Math.ceil(oppHp / atk)) * atk };
};

console.log('\n=== 多个小怪啃一个大怪（合计 = 被消灭的攻击力 − 总投入）===');
const chews = [
  { nm: '3 个 1/1 啃 5/5', n: 3, atk: 1, oa: 5, oh: 5 },
  { nm: '5 个 1/1 啃 5/5', n: 5, atk: 1, oa: 5, oh: 5 },
  { nm: '2 个 2/2 啃 5/5', n: 2, atk: 2, oa: 5, oh: 5 },
  { nm: '3 个 2/2 啃 5/5', n: 3, atk: 2, oa: 5, oh: 5 },
  { nm: '2 个 1/1 啃 2/2', n: 2, atk: 1, oa: 2, oh: 2 },
  { nm: '3 个 1/1 啃 2/2', n: 3, atk: 1, oa: 2, oh: 2 },
  { nm: '2 个 2/2 啃 7/7', n: 2, atk: 2, oa: 7, oh: 7 },
  { nm: '4 个 2/2 啃 7/7', n: 4, atk: 2, oa: 7, oh: 7 },
  { nm: '3 个 1/1 啃 3/3（突进）', n: 3, atk: 1, oa: 3, oh: 3, gr: ['rush'] },
];
for (const c of chews) {
  const { total, rows, spent } = chew(c.n, c.atk, c.oa, c.oh, c.gr ?? []);
  const killed = rows.some((r) => r.includes('打死'));
  const gain = killed ? c.oa : 0;
  console.log(`  ${c.nm.padEnd(26)} ${rows.join(' ').padEnd(28)} 合计 ${fmt(total).padStart(8)}`
    + `   投入 ${String(spent).padStart(2)}  收益 ${String(gain).padStart(2)}  账算 ${fmt((gain - spent) * W_AT).padStart(8)}`);
}

