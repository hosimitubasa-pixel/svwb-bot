// 探针：token（衍生卡）这一批新接的通道是否真的落到了引擎里。
//
// 这批卡的共同病根是**数据写了、引擎不认**：token 的 effects 在卡库里躺着，
// 但没有任何一条通用结算去读它们，于是「对手的回合结束时破坏本卡牌」这类
// 卡面正文等于不存在——而且不会报错。所以每块都必须用**局面差值**做判据，
// 不能只断言「打出来了」「没崩」。
//
// 覆盖通道：
//   1. effects.selfTiming.expire（at=opponentTurnEnd）+ resolveTurnEnd 的 (a1b) 段
//   2. effects.selfTiming.expire（at=ownTurnEnd）+「离场时消失」的 vanishOnLeave
//   3. 纯数据 onPlay：damage 两条独立目标
//   4. 纯数据 onPlay：attackTimes（当回合即可用满）
//   5. 纯数据 onPlay：grant + cardId 限定（不许贴给别人）
//   6. core 级：两个 at 值互不串味（端到端观测不到中间态，只能在这一层钉死）
//
// 做法与其余 eval_*_live 一致：离线点名摆局面（putInHand / putUnit / setLeaderHealth），
// 不走抽牌定序，避免断言跟着牌序漂移。
//
// ⚠ 一条必须记住的编排事实：本 mock 的 END_TURN 一次结算**双方**回合
//   （turnCounts 会 1/0 → 2/1），所以「我结束→停住看场面→对手结束」这种中间态
//   在探针里根本观测不到。凡是依赖「先发生 A 再发生 B」的断言都不能写在这里，
//   只能下沉到 core 函数的单元断言（见第 6 块）。

import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';
import { expireMarkedDeaths } from '../src/core/damage.js';

const ruleset = await loadRuleset('svwb');
const cards = await loadCards();
const decks = await loadDecks();
const list = Array.isArray(decks) ? decks : (decks.decks ?? []);

// 填充随从：1/3、无关键词、无 effects、无入场曲。
// 特别注意不能拿 10021110 须臾剑士当填充——它自带【疾驰】，
// 会让「这个随从有没有被授予疾驰」的判据从根上失效。
const FILLER = '10311120';
// 『绝叫与爱绝的显现·鲁鲁纳伊&巴娜蕾卡』本体：90054320 的授予只肯落在它身上。
const RURUNAI = '10354120';
// 「疾驰」在 ruleset 里翻译成什么标记，动态取——不硬编码 charge，避免与规则表脱节。
const CHARGE = ruleset.grantsOf('疾驰');

let fail = 0;
const check = (ok, msg) => {
  if (ok) console.log(`  ✓ ${msg}`);
  else {
    fail += 1;
    console.log(`  ✗ ${msg}`);
  }
};

const newGame = (seed) =>
  createMockAdapter({ ruleset, cards, decks: [list[0], list[1]], seed, maxTurns: 12 });

const endTurn = (ad) => ad.doAction({ type: 'END_TURN' });

const playByName = async (ad, name) => {
  const st = await ad.readState();
  for (let i = st.me.hand.length - 1; i >= 0; i -= 1) {
    if (st.me.hand[i].name !== name) continue;
    const r = await ad.doAction({ type: 'PLAY_CARD', handIndex: i, cardId: st.me.hand[i].cardId });
    return r.ok ? { ok: true } : { err: r.note ?? 'play_failed' };
  }
  return { err: `no_${name}` };
};

const unitOf = (st, side, cardId) => st[side].board.find((u) => u.cardId === cardId) ?? null;

// ---- 1：对手的回合结束时，破坏本卡牌 ----
console.log('\n[1] 悬丝傀儡 / 改良型·悬丝傀儡 / 安的巨大英灵：对手的回合结束时破坏');
for (const [cid, nm] of [
  ['90071110', '悬丝傀儡'],
  ['90071120', '改良型·悬丝傀儡'],
  ['90034130', '安的巨大英灵'],
]) {
  const a = newGame(11);
  a.clearBoard('me');
  a.putUnit('me', cid);
  let st = await a.readState();
  const u0 = unitOf(st, 'me', cid);
  check(u0 !== null, `${nm} 入场`);
  check(u0?.expire?.at === 'opponentTurnEnd' && u0?.expire?.mode === 'destroy',
    `${nm} 带「对手回合结束→破坏」标记（实得 ${JSON.stringify(u0?.expire)}）`);
  await endTurn(a); // 一次 END_TURN 跨双方，对手回合结束也在这趟里
  st = await a.readState();
  check(unitOf(st, 'me', cid) === null, `${nm} 对手回合结束时被破坏`);
  // mode=destroy 与 mode=vanish 的分水岭在墓地：破坏要进名人堂（【亡者召还】、
  // 「破坏数」类门槛都靠它），消失则不能进。写成 vanish 场面看着一样，墓地会少一张。
  check(st.me.cemetery.names.includes(nm), `${nm} 进了墓地（墓地名册 ${JSON.stringify(st.me.cemetery.names)}）`);
}

// ---- 2：自己的回合结束时，使本随从消失 + 离场时消失 ----
console.log('\n[2] 怨灵：自己的回合结束时消失，且消失不算破坏');
{
  const a = newGame(12);
  a.clearBoard('me');
  a.putUnit('me', '90051130');
  let st = await a.readState();
  const u0 = unitOf(st, 'me', '90051130');
  check(u0?.expire?.at === 'ownTurnEnd' && u0?.expire?.mode === 'vanish',
    `带「自己回合结束→消失」标记（实得 ${JSON.stringify(u0?.expire)}）`);
  check(u0?.vanishOnLeave === true, '带 vanishOnLeave（离场一律按消失处理）');
  await endTurn(a);
  st = await a.readState();
  check(unitOf(st, 'me', '90051130') === null, '自己的回合结束时消失');
  check(!st.me.cemetery.names.includes('怨灵'), `未进墓地（墓地名册 ${JSON.stringify(st.me.cemetery.names)}）`);
  check(st.me.cemetery.count === 0, `墓地计数为 0，实得 ${st.me.cemetery.count}`);
}

// ---- 3：涸绝的甘露——对随机 1 个敌方随从和敌方主战者各 5 点 ----
console.log('\n[3] 涸绝的甘露：敌方随机随从 5 点 + 敌方主战者 5 点');
{
  const a = newGame(13);
  a.clearBoard('opponent');
  a.clearHand('me');
  a.putUnit('opponent', FILLER);
  a.putInHand('me', '90004330');
  a.setResourceTo('me', 10);
  a.setLeaderHealth('opponent', 30);
  const r = await playByName(a, '涸绝的甘露');
  const st = await a.readState();
  check(r.ok === true, `打出涸绝的甘露${r.ok ? '' : `（${r.err}）`}`);
  check(st.opponent.health === 25, `对手主战者 30 → 25，实得 ${st.opponent.health}`);
  check(st.opponent.board.length === 0, `填充随从吃 5 点被破坏，剩余 ${st.opponent.board.length} 个`);

  // 空场时随机目标落空，但主战者那一条必须照打——两条是互相独立的 op，
  // 写成一个 count=2 的池子就会连带吞掉主战者伤害。
  const b = newGame(14);
  b.clearBoard('opponent');
  b.clearHand('me');
  b.putInHand('me', '90004330');
  b.setResourceTo('me', 10);
  b.setLeaderHealth('opponent', 30);
  await playByName(b, '涸绝的甘露');
  const st2 = await b.readState();
  check(st2.opponent.health === 25, `敌方空场时主战者仍吃 5 点（30 → ${st2.opponent.health}）`);
}

// ---- 4：宏大的回归——「1回合可以攻击2次」 ----
console.log('\n[4] 宏大的回归：己方 1 个随从当回合即可攻击 2 次');
{
  const a = newGame(15);
  a.clearBoard('me');
  a.putUnit('me', FILLER);
  a.clearHand('me');
  a.putInHand('me', '90034350');
  a.setResourceTo('me', 10);
  const before = unitOf(await a.readState(), 'me', FILLER);
  check((before?.attacksPerTurn ?? 1) === 1, `施加前攻击次数 1，实得 ${before?.attacksPerTurn}`);
  const r = await playByName(a, '宏大的回归');
  const st = await a.readState();
  const u = unitOf(st, 'me', FILLER);
  check(r.ok === true, `打出宏大的回归${r.ok ? '' : `（${r.err}）`}`);
  check(u?.attacksPerTurn === 2, `attacksPerTurn 1 → 2，实得 ${u?.attacksPerTurn}`);
  // attacksLeft 不同步就等于「账面 2 次、实际只打得出 1 次」。
  check((u?.attacksLeft ?? 0) >= 2, `attacksLeft ≥ 2（当回合就能用满），实得 ${u?.attacksLeft}`);
}

// ---- 5：爱绝的飞翔——只给本体疾驰 ----
console.log('\n[5] 爱绝的飞翔：只给 10354120 本体【疾驰】，不许贴给别人');
check(CHARGE.length > 0, `ruleset 里「疾驰」能翻出标记 ${JSON.stringify(CHARGE)}`);
{
  // 场景 A：场上没有本体。整条必须不结算——退化成「贴给场上最强的那个」就是
  // 凭空多一次攻击（多算），这是这批数据里唯一的方向性风险点。
  const a = newGame(16);
  a.clearBoard('me');
  a.putUnit('me', FILLER);
  a.clearHand('me');
  a.putInHand('me', '90054320');
  a.setResourceTo('me', 10);
  const pre = unitOf(await a.readState(), 'me', FILLER);
  check(!CHARGE.some((g) => (pre?.grants ?? []).includes(g)),
    `填充随从入场时本就没有疾驰（前提，实得 ${JSON.stringify(pre?.grants)}）`);
  const r = await playByName(a, '爱绝的飞翔');
  const st = await a.readState();
  check(r.ok === true, `无本体时仍可打出${r.ok ? '' : `（${r.err}）`}`);
  const other = unitOf(st, 'me', FILLER);
  check(!CHARGE.some((g) => (other?.grants ?? []).includes(g)),
    `填充随从没有拿到疾驰（实得 grants ${JSON.stringify(other?.grants)}）`);

  // 场景 B：本体在场。只本体拿到，旁边的填充随从仍然拿不到。
  const b = newGame(17);
  b.clearBoard('me');
  b.putUnit('me', RURUNAI);
  b.putUnit('me', FILLER);
  b.clearHand('me');
  b.putInHand('me', '90054320');
  b.setResourceTo('me', 10);
  await playByName(b, '爱绝的飞翔');
  const st2 = await b.readState();
  const main = unitOf(st2, 'me', RURUNAI);
  const fill = unitOf(st2, 'me', FILLER);
  check(CHARGE.every((g) => (main?.grants ?? []).includes(g)),
    `本体获得疾驰（实得 grants ${JSON.stringify(main?.grants)}）`);
  check(!CHARGE.some((g) => (fill?.grants ?? []).includes(g)),
    `填充随从没被顺手贴上（实得 grants ${JSON.stringify(fill?.grants)}）`);
}

// ---- 6：core 级——两个 at 值互不串味 ----
// 端到端测不出「先 ownTurnEnd 后 opponentTurnEnd」，因为一次 END_TURN 两回合都走完。
// 但时点写错（把 opponentTurnEnd 写成 ownTurnEnd）在端到端是**看不出来**的：
// 两种写法都在那一次 END_TURN 里爆。所以这条必须在 expireMarkedDeaths 上钉死。
console.log('\n[6] core 级：expireMarkedDeaths 只命中自己那个 at');
{
  const mk = (at) => ({ name: at, health: 3, vanishOnLeave: false, expire: { at, mode: 'vanish' } });
  const p = { board: [mk('ownTurnEnd'), mk('opponentTurnEnd')] };
  const own = expireMarkedDeaths(p, 'ownTurnEnd');
  check(own.length === 1 && own[0].name === 'ownTurnEnd',
    `ownTurnEnd 只扫出自己那 1 个（实得 ${JSON.stringify(own.map((u) => u.name))}）`);
  check(p.board[0].health === 0 && p.board[0].vanished === true, 'ownTurnEnd 那个被置 0 血并标记消失');
  check(p.board[1].health === 3 && p.board[1].vanished !== true, 'opponentTurnEnd 那个毫发无伤');
  check(p.board[0].expire === undefined, '标记已清除（不会下个回合重复结算）');

  const q = { board: [mk('ownTurnEnd'), mk('opponentTurnEnd')] };
  const foe = expireMarkedDeaths(q, 'opponentTurnEnd');
  check(foe.length === 1 && foe[0].name === 'opponentTurnEnd',
    `opponentTurnEnd 只扫出自己那 1 个（实得 ${JSON.stringify(foe.map((u) => u.name))}）`);
  check(q.board[0].health === 3 && q.board[1].health === 0, '另一侧不被误伤');

  // 0 血单位不该被这一层碰第二次：它要么已经被 settleDeaths 收走，
  // 要么正躺在死亡清单里等收——再置一次 vanish 会污染「消失」的账。
  const r = { board: [{ name: 'x', health: 0, expire: { at: 'ownTurnEnd', mode: 'vanish' } }] };
  check(expireMarkedDeaths(r, 'ownTurnEnd').length === 0, '0 血单位不被 expireMarkedDeaths 收第二次');
}

console.log(fail === 0 ? '\n全部通过' : `\n失败 ${fail} 项`);
process.exitCode = fail === 0 ? 0 : 1;
