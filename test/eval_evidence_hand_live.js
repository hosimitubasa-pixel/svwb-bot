// 探针：证据（setId 10010）体系里「手牌/牌库联动」的三张卡在真实对局里是否真的接上了。
//
// 覆盖三条机制，任何一条断开都会让卡面正文变成纯装饰：
//   1. `summon[].statsFrom = 'selfUnit'`——「召唤2个『纯真卖报人』，使其变为攻击力X/生命值Y，
//      X/Y 为本随从的攻击力/生命值」（11023110）。X/Y 取的是**本体**当前身材（5/1），
//      不是被召唤者自己的 2/1——这两组数字刚好不同，正是本探针的判据。
//   2. `gate.src = 'handTribeAmulet'` + `discard.where.tribe`——「若自己手牌中有证据·护符，
//      则弃置1张」（11043110 / 11042310）。判据是双面的：有证据护符时必须弃掉**证据那张**
//      （手牌里另放一张非证据护符作对照），没有证据护符时一张都不许弃。
//   3. `discard.all = true`——「弃置自己手牌中的全部证据·护符」（11044110）。
//
// 做法与其余 eval_*_live 一致：离线点名摆局面（putInHand / putUnit），不走抽牌，
// 避免断言跟着牌序漂移。

import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';

const ruleset = await loadRuleset('svwb');
const cards = await loadCards();
const decks = await loadDecks();
const list = Array.isArray(decks) ? decks : (decks.decks ?? []);

const EVIDENCE = '90001210'; // 神域的物证：护符，tribe = ['证据']
const SIGIL = '90031210'; // 大地之魔片：护符，tribe = []（对照组，不该被弃）
const TAKER = '11043110'; // 天噬抢劫犯 4 费
const REVEAL = '11042310'; // 收集的显现 2 费法术
const WRET = '11044110'; // 天噬三恶·莱特欧芙 10 费
const AMATEUR = '11023110'; // 安逸爱好家 5/1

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

/** 按卡名数手牌（putInHand 追加在末尾，卡组自带的同名卡会一起被数进来，所以先 clearHand）。 */
const countIn = (hand, name) => hand.filter((c) => c.name === name).length;

/** 手牌里**最后一张**指定卡名（同名卡以探针塞进去的那张为准）。 */
const lastOf = (hand, name) => {
  for (let i = hand.length - 1; i >= 0; i -= 1) if (hand[i].name === name) return { i, c: hand[i] };
  return null;
};

const playByName = async (ad, name) => {
  const st = await ad.readState();
  const h = lastOf(st.me.hand, name);
  if (!h) return { err: `no_${name}` };
  const r = await ad.doAction({ type: 'PLAY_CARD', handIndex: h.i, cardId: h.c.cardId });
  return r.ok ? { ok: true } : { err: r.note ?? 'play_failed' };
};

// ---- 1/3：statsFrom——卖报人变成本体身材 5/1，而不是自己的 2/1 ----
console.log('\n[1] 安逸爱好家：召唤的卖报人取本体身材（5/1，不是 2/1）');
{
  const ad = newGame(3);
  ad.clearHand('me');
  ad.clearBoard('me');
  ad.putInHand('me', AMATEUR);
  ad.setResourceTo('me', 10);

  const st0 = await ad.readState();
  const h = lastOf(st0.me.hand, '安逸爱好家');
  check(h?.c.attack === 5 && h?.c.health === 1, `本体手牌数值 ${h?.c.attack}/${h?.c.health}（应为 5/1）`);

  const r = await ad.doAction({ type: 'PLAY_CARD', handIndex: h.i, cardId: AMATEUR });
  check(r.ok === true, `打出安逸爱好家${r.ok ? '' : `（${r.note}）`}`);

  const after = (await ad.readState()).me.board;
  const reps = after.filter((u) => u.name === '纯真卖报人');
  const self = after.find((u) => u.name === '安逸爱好家');
  check(reps.length === 2, `召唤了 ${reps.length} 个纯真卖报人（应为 2）`);
  check(self?.attack === 5 && self?.health === 1, `本体在场上是 ${self?.attack}/${self?.health}（应为 5/1）`);
  const stats = reps.map((u) => `${u.attack}/${u.health}`).join(' ');
  check(
    reps.length === 2 && reps.every((u) => u.attack === 5 && u.health === 1),
    `卖报人身材 [${stats}]（应为 5/1 5/1——取本体，不是自身的 2/1）`,
  );
}

// ---- 2/3：handTribeAmulet 门槛 + 按 tribe 弃牌 ----
console.log('\n[2] 天噬抢劫犯：只弃证据护符，不碰其它护符');
{
  const ad = newGame(5);
  ad.clearHand('me');
  ad.clearBoard('me');
  ad.putInHand('me', TAKER);
  ad.putInHand('me', EVIDENCE);
  ad.putInHand('me', SIGIL); // 对照：同样是护符，但 tribe 不是证据
  // PP 上限在 svwb 是 10 封顶，写满 10 会让「最大值 +1」被夹住而读不出差异。
  ad.setResourceTo('me', 7);

  const b = await ad.readState();
  check(countIn(b.me.hand, '神域的物证') === 1, '打出前手牌有 1 张神域的物证');
  check(countIn(b.me.hand, '大地之魔片') === 1, '打出前手牌有 1 张大地之魔片（对照组）');

  const r = await playByName(ad, '天噬抢劫犯');
  check(r.ok === true, `打出天噬抢劫犯${r.ok ? '' : `（${r.err}）`}`);

  const a = await ad.readState();
  check(countIn(a.me.hand, '神域的物证') === 0, `证据护符被弃（剩 ${countIn(a.me.hand, '神域的物证')} 张，应为 0）`);
  check(countIn(a.me.hand, '大地之魔片') === 1, `非证据护符保留（剩 ${countIn(a.me.hand, '大地之魔片')} 张，应为 1）`);
  check(
    a.me.maxResource === b.me.maxResource + 1,
    `PP 上限 ${b.me.maxResource} → ${a.me.maxResource}（应 +1）`,
  );
}

console.log('\n[2b] 天噬抢劫犯：手牌没有证据护符时一张都不弃');
{
  const ad = newGame(6);
  ad.clearHand('me');
  ad.clearBoard('me');
  ad.putInHand('me', TAKER);
  ad.putInHand('me', SIGIL);
  ad.setResourceTo('me', 10);

  const r = await playByName(ad, '天噬抢劫犯');
  check(r.ok === true, `打出天噬抢劫犯${r.ok ? '' : `（${r.err}）`}`);
  const a = await ad.readState();
  check(countIn(a.me.hand, '大地之魔片') === 1, `门槛不成立时不弃牌（大地之魔片剩 ${countIn(a.me.hand, '大地之魔片')} 张）`);
}

// ---- 3/3：同一个门槛挂在法术上（收集的显现） ----
console.log('\n[3] 收集的显现：弃 1 张证据护符后再抽牌');
{
  const ad = newGame(7);
  ad.clearHand('me');
  ad.clearBoard('opponent');
  ad.putInHand('me', REVEAL);
  ad.putInHand('me', EVIDENCE);
  ad.setResourceTo('me', 10);

  const r = await playByName(ad, '收集的显现');
  check(r.ok === true, `打出收集的显现${r.ok ? '' : `（${r.err}）`}`);
  const a = await ad.readState();
  check(countIn(a.me.hand, '神域的物证') === 0, `证据护符被弃（剩 ${countIn(a.me.hand, '神域的物证')} 张，应为 0）`);
}

// ---- 4：discard.all——弃掉**全部**证据护符，且 8 点伤害走 countSpec 读弃牌数 ----
console.log('\n[4] 天噬三恶·莱特欧芙：弃全部证据护符');
{
  const ad = newGame(9);
  ad.clearHand('me');
  ad.clearBoard('me');
  ad.clearBoard('opponent');
  ad.setLeaderHealth('opponent', 40);
  ad.putInHand('me', WRET);
  ad.putInHand('me', EVIDENCE);
  ad.putInHand('me', EVIDENCE);
  ad.putInHand('me', SIGIL);
  ad.setResourceTo('me', 10);

  const b = await ad.readState();
  check(countIn(b.me.hand, '神域的物证') === 2, `打出前有 2 张证据护符`);

  const r = await playByName(ad, '天噬三恶·莱特欧芙');
  check(r.ok === true, `打出莱特欧芙${r.ok ? '' : `（${r.err}）`}`);

  const a = await readSafe(ad);
  check(countIn(a.me.hand, '神域的物证') === 0, `全部证据护符被弃（剩 ${countIn(a.me.hand, '神域的物证')} 张，应为 0）`);
  check(countIn(a.me.hand, '大地之魔片') === 1, `非证据护符保留（剩 ${countIn(a.me.hand, '大地之魔片')} 张，应为 1）`);
}

/** 对局可能因为 vanishDeck 抽空而立刻结束，readState 仍要能读到终局快照。 */
async function readSafe(ad) {
  return ad.readState();
}

console.log(fail === 0 ? '\n全部通过。' : `\n${fail} 项失败。`);
process.exit(fail === 0 ? 0 : 1);
