// 诊断「这个回合只能结束回合」的原因。
//
// 动机：eval_density 显示约 27% 的决策点候选数 == 1（只有 END_TURN）。在补任何机制
// 之前必须先证明瓶颈在哪——是手牌空了、PP 打不起、场上没有能动的东西，还是
// **动作空间缺类型**（有牌有钱有场面却枚举不出动作）。
//
// 最后一类才是 P0 该修的；前几类是卡组/结算保真度问题，补动作类型毫无用处。
// 所以这个脚本按「可解释的桶」归因，而不是只看候选数为 1 的比例。
//
// 用法：node test/diag_lowcand.js --n 200

import { loadDecks } from '../src/knowledge/decks.js';
import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';
import { enumerateActions } from '../src/core/legality.js';
import { buildCandidates } from '../src/decide/heuristic.js';
import { effectiveCost } from '../src/core/dynamic.js';

const argv = process.argv.slice(2);
const N = Number(argv.includes('--n') ? argv[argv.indexOf('--n') + 1] : 200);

console.warn = () => {};

const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const byClass = new Map();
for (const d of deckLib.decks) if (!byClass.has(d.class)) byClass.set(d.class, d);
const pool = [...byClass.values()];

const inc = (m, k) => m.set(k, (m.get(k) || 0) + 1);
const sum = (a) => a.reduce((x, y) => x + y, 0);
const mean = (a) => (a.length ? sum(a) / a.length : 0);

const buckets = new Map(); // 归因 → 次数（一条决策可落多个桶）
const byTurn = new Map(); // 回合段 → { 决策, 只有结束 }
const ppLeft = []; // 只能结束回合时还剩多少 PP
const handAtSolo = []; // 只能结束回合时手牌数
const unexplained = []; // 有牌有钱有场面却枚举不出动作的样本

let decisions = 0;
let solo = 0;
const rawHist = new Map(); // 原始动作数（不含 END_TURN）→ 次数

function attribute(st, nonEndRaw) {
  const hand = st.me.hand ?? [];
  const board = st.me.board ?? [];
  const foe = st.opponent.board ?? [];
  const pp = st.me.resource ?? 0;
  const out = [];

  if (hand.length === 0) out.push('手牌空');
  else {
    const cheapest = Math.min(...hand.map((c) => effectiveCost(c, st.me, ruleset)));
    if (cheapest > pp) out.push('PP 打不起任何手牌');
  }

  if (board.length === 0) out.push('自己空场');
  else if (!nonEndRaw.some((a) => a.type === 'ATTACK')) out.push('场上无可攻击者');

  if (board.length >= ruleset.boardMax) out.push('自己满场');
  if (out.length === 0) out.push('★其他：有牌有钱有场面却无动作');
  return { out, pp, hand: hand.length, board: board.length, foe: foe.length };
}

for (let gi = 0; gi < N; gi += 1) {
  const ad = createMockAdapter({
    ruleset,
    cards,
    decks: [pool[gi % pool.length], pool[(gi * 3 + 1) % pool.length]],
    seed: gi + 1,
    gameId: `diag-${gi}`,
  });

  let turns = 0;
  while (!ad.isOver() && turns < 40) {
    turns += 1;
    for (let k = 0; k < 10; k += 1) {
      if (ad.isOver()) break;
      const st = await ad.readState();
      const raw = enumerateActions(st, ruleset);
      const nonEndRaw = raw.filter((a) => a.type !== 'END_TURN');
      const cands = buildCandidates(st, ruleset);

      decisions += 1;
      inc(rawHist, Math.min(nonEndRaw.length, 8));

      if (cands.length === 1) {
        solo += 1;
        const seg = st.turn <= 4 ? 'T1-4' : st.turn <= 8 ? 'T5-8' : 'T9+';
        const b = byTurn.get(seg) ?? { all: 0, solo: 0 };
        b.solo += 1;
        byTurn.set(seg, b);

        const a = attribute(st, nonEndRaw);
        for (const k2 of a.out) inc(buckets, k2);
        ppLeft.push(a.pp);
        handAtSolo.push(a.hand);
        if (a.out.includes('★其他：有牌有钱有场面却无动作') && unexplained.length < 25) {
          unexplained.push({
            turn: st.turn,
            pp: a.pp,
            hand: st.me.hand.map((c) => `${c.name}(${effectiveCost(c, st.me, ruleset)}费${c.type === 'follower' ? '' : c.type})`),
            board: st.me.board.map((u) => `${u.name} ${u.attack}/${u.health}${u.canAttack ? ' 可攻' : ''}`),
            foe: st.opponent.board.map((u) => `${u.name} ${u.attack}/${u.health}`),
          });
        }
      } else {
        const seg = st.turn <= 4 ? 'T1-4' : st.turn <= 8 ? 'T5-8' : 'T9+';
        const b = byTurn.get(seg) ?? { all: 0, solo: 0 };
        b.all += 1;
        byTurn.set(seg, b);
      }

      const pick = cands.find((c) => c.action.type !== 'END_TURN');
      if (!pick) break;
      const r = await ad.doAction(pick.action);
      if (!r.ok) break;
    }
    if (ad.isOver()) break;
    if (!(await ad.doAction({ type: 'END_TURN' })).ok) break;
  }
}

console.log(`\n=== 空回合诊断（${N} 局）===`);
console.log(`  决策点总数            ${decisions}`);
console.log(`  只有结束回合          ${solo}  ${((solo / decisions) * 100).toFixed(1)}%`);
console.log(`  只能结束时剩余 PP     mean ${mean(ppLeft).toFixed(2)}`);
console.log(`  只能结束时手牌数      mean ${mean(handAtSolo).toFixed(2)}`);

console.log('\n--- 归因（一条决策可落多个桶）---');
const bTotal = sum([...buckets.values()]);
[...buckets.entries()]
  .sort((x, y) => y[1] - x[1])
  .forEach(([k, v]) => console.log(`  ${String(v).padStart(5)}  ${((v / solo) * 100).toFixed(1).padStart(5)}%  ${k}`));
console.log(`  （桶计数合计 ${bTotal}，平均每条 ${(bTotal / solo).toFixed(2)} 个原因）`);

console.log('\n--- 按回合段 ---');
[...byTurn.entries()]
  .sort((x, y) => x[0].localeCompare(y[0]))
  .forEach(([k, v]) => {
    const all = v.all + v.solo;
    console.log(`  ${k}  决策 ${String(all).padStart(5)}  只有结束 ${String(v.solo).padStart(5)}  ${((v.solo / all) * 100).toFixed(1)}%`);
  });

console.log('\n--- 原始动作数（不含 END_TURN，截到 8）---');
[...rawHist.entries()]
  .sort((x, y) => x[0] - y[0])
  .forEach(([k, v]) => console.log(`  ${String(k).padStart(2)} 个  ${String(v).padStart(5)} 次  ${((v / decisions) * 100).toFixed(1)}%`));

if (unexplained.length) {
  console.log('\n--- ★ 无法解释的样本（最多 25 条）---');
  for (const u of unexplained) {
    console.log(`  T${u.turn} pp=${u.pp} 手牌=${u.hand.join(' / ') || '无'}`);
    console.log(`     我方场面: ${u.board.join(' / ') || '空'}`);
    console.log(`     对手场面: ${u.foe.join(' / ') || '空'}`);
  }
}
