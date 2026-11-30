// 探针：10021310 女仆的礼仪 —— 「选择自己的1张手牌，使其返回牌组。抽取2张皇家护卫·随从。」
//
// 这张卡与 10621120 懒惰女仆**卡面完全同文**，只是法术版；懒惰女仆的 onPlay 早已写好，
// 女仆的礼仪却整条 effects 缺失（等于一张 2 费空牌，还不报错）。所以第一块钉的是数据落库。
//
// 第二块起钉它带出来的那条**引擎规则**：「返回牌组的牌，本身获得的改造不会被重置」。
// 判据只能落在牌库条目上——toHandCard 是从库条目读 atk / life / cost / keywords 的
// （src/adapter/mock-game.js 的 withHandUpgrades），所以牌库里那一条就是唯一出处；
// 「再抽上来还是不是 9/9」由 toHandCard 的读法保证，不必再赌一次牌序。
//
// 编排：离线点名摆局面（putInHand / putDeck / setResourceTo），不走抽牌定序。
// putInHand 的第三参 patch 用来模拟「这张牌已经在手牌里被改造过」——
// 真实路径只有 10741120 / 10853110 的【进化时】handBuff，测试会被 EP 和牌序拖住。

import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';

const ruleset = await loadRuleset('svwb');
const cards = await loadCards();
const decks = await loadDecks();
const list = Array.isArray(decks) ? decks : (decks.decks ?? []);

const MAID = '10021310'; // 女仆的礼仪，2 费 皇家 法术
const BIG = '10001130'; // 激震的歌利亚：中立随从 4/5、【守护】、无 effects
const BIG_NAME = '激震的歌利亚';
const ROYAL_A = '10021130'; // 人马骑士：皇家·随从 8费 7/5、无 effects
const ROYAL_A_NAME = '人马骑士';
const ROYAL_SPELL = '10121310'; // 剑士的斩击：皇家·法术，用来验 type 筛选
const ROYAL_SPELL_NAME = '剑士的斩击';
// 手牌 keywords 里装的是**中文关键词名**（与卡库同源，如「守护」），
// 不是 ruleset.grantsOf 返回的引擎标记组（['rush','canHitLeader']）——两者别混。
const CHARGE = '疾驰';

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

const playByName = async (ad, name) => {
  const st = await ad.readState();
  for (let i = st.me.hand.length - 1; i >= 0; i -= 1) {
    if (st.me.hand[i].name !== name) continue;
    const r = await ad.doAction({ type: 'PLAY_CARD', handIndex: i, cardId: st.me.hand[i].cardId });
    return r.ok ? { ok: true } : { err: r.note ?? 'play_failed' };
  }
  return { err: `no_${name}` };
};

// 空手牌、空牌库、空场面、PP 拉满——只留探针摆进去的东西。
const setup = (seed) => {
  const a = newGame(seed);
  a.clearBoard('me');
  a.clearBoard('opponent');
  a.clearHand('me');
  a.clearDeck('me');
  a.setResourceTo('me', 10);
  return a;
};

// ---- 1：数据落库 + 定向抽牌 ----
console.log('\n[1] 女仆的礼仪：返回 1 张手牌，抽 2 张皇家护卫·随从');
{
  const a = setup(21);
  a.putInHand('me', MAID);
  a.putInHand('me', BIG); // 打出女仆后手牌只剩它 → count=1 必然选中它（无需赌随机）
  a.putDeck('me', ROYAL_SPELL); // 皇家但类型是法术，不该被抽到
  a.putDeck('me', BIG); // 中立随从，不该被抽到
  a.putDeck('me', ROYAL_A);
  a.putDeck('me', ROYAL_A);
  const r = await playByName(a, '女仆的礼仪');
  check(!r.err, `女仆的礼仪打得出来（${r.err ?? 'ok'}）`);
  const st = await a.readState();
  const drawn = st.me.hand.filter((c) => c.name === ROYAL_A_NAME).length;
  check(drawn === 2, `抽到 2 张皇家护卫·随从，实得 ${drawn}（手牌 ${JSON.stringify(st.me.hand.map((c) => c.name))}）`);
  check(!st.me.hand.some((c) => c.name === ROYAL_SPELL_NAME), '皇家法术没被抽到（type=minion 筛选生效）');
  check(!st.me.hand.some((c) => c.name === BIG_NAME), '中立随从没被抽到（cls=皇家护卫 筛选生效）');
  const de = a.deckEntries('me');
  check(de.some((e) => e.name === BIG_NAME), `被选中的手牌回到了牌库（牌库 ${JSON.stringify(de.map((e) => e.name))}）`);
}

// ---- 2：返回牌组不重置身材 ----
console.log('\n[2] 返回牌组：已经被 +4/+4 过的牌保持改造后的身材');
{
  const a = setup(22);
  a.putInHand('me', MAID);
  a.putInHand('me', BIG, { attack: 8, health: 9 }); // 卡面 4/5 → 8/9
  a.putDeck('me', ROYAL_A);
  a.putDeck('me', ROYAL_A);
  await playByName(a, '女仆的礼仪');
  const e = a.deckEntries('me').find((x) => x.name === BIG_NAME);
  check(!!e, '被返回的牌在牌库里查得到');
  check(e?.atk === 8 && e?.life === 9, `身材未被重置（牌库条目 ${e?.atk}/${e?.life}，卡面 4/5）`);
}

// ---- 3：返回牌组不重置已获得的关键词 ----
console.log('\n[3] 返回牌组：抽牌附带授予的关键词跟着牌一起回库');
{
  const a = setup(23);
  a.putInHand('me', MAID);
  // 卡面本来就是【守护】，授予的是【疾驰】——两者都要还在，才算「没被重置」。
  a.putInHand('me', BIG, { keywords: ['守护', CHARGE] });
  a.putDeck('me', ROYAL_A);
  a.putDeck('me', ROYAL_A);
  await playByName(a, '女仆的礼仪');
  const e = a.deckEntries('me').find((x) => x.name === BIG_NAME);
  check(Array.isArray(e?.keywords) && e.keywords.includes(CHARGE) && e.keywords.includes('守护'),
    `关键词未被重置（牌库条目 ${JSON.stringify(e?.keywords)}，期望含「守护」与「${CHARGE}」）`);
}

// ---- 4：临时费用改造**不**跟着回库 ----
console.log('\n[4] 返回牌组：带时限的费用改造不带走（回库写改造前的费用）');
{
  const a = setup(24);
  a.putInHand('me', MAID);
  // tempCostBase=4 是 handCost「回合结束前费用-3」在手牌上记的账，改造后 cost=1。
  a.putInHand('me', BIG, { cost: 1, tempCostBase: 4 });
  a.putDeck('me', ROYAL_A);
  a.putDeck('me', ROYAL_A);
  await playByName(a, '女仆的礼仪');
  const e = a.deckEntries('me').find((x) => x.name === BIG_NAME);
  check(e?.cost === 4, `回库费用为改造前的 4，实得 ${e?.cost}（临时减费不该钉进牌库）`);
}

// ---- 5：count=1 只返回 1 张，其余留在手里 ----
console.log('\n[5] count=1：手牌有 2 张时只返回 1 张');
{
  const a = setup(25);
  a.putInHand('me', MAID);
  a.putInHand('me', BIG);
  a.putInHand('me', BIG);
  a.putDeck('me', ROYAL_A);
  a.putDeck('me', ROYAL_A);
  await playByName(a, '女仆的礼仪');
  const st = await a.readState();
  const kept = st.me.hand.filter((c) => c.name === BIG_NAME).length;
  check(kept === 1, `手牌里还剩 1 张，实得 ${kept}`);
  const inDeck = a.deckEntries('me').filter((e) => e.name === BIG_NAME).length;
  check(inDeck === 1, `牌库里只多出 1 张，实得 ${inDeck}`);
}

console.log(fail === 0 ? '\n全部通过' : `\n${fail} 项失败`);
process.exitCode = fail === 0 ? 0 : 1;
