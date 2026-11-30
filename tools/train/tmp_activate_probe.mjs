// 【A7 前置】为什么「精确枚举回合结束局面」在复杂局面不可行？
//
// 采样数据（--deep-diag 2，30 个高 PP 决策点）：24/30 在 20 万节点内仍解不完，
// 动作构成是 PLAY_CARD 8~15 + ACTIVATE 1~3 + 偶尔 ATTACK/USE_EXTRA_PP，depth 到 8~12 还在涨。
// 若分支只有 12，则 12^5=248832 —— 正好对上「20 万节点只走到 8~12 层」。
//
// 本探针要钉死一件事：**ACTIVATE（启动）会不会反复展开同一张牌**。
// 会 ⇒ 树是「序列枚举」(n!) 而子集枚举 (2^n)；这就是复杂度爆炸的元凶，任何剪枝都绕不过它。
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';

const RULESET = await loadRuleset();
const lib = await loadCards();
rememberEffects(lib);
const decks = loadDecks();

// 11033310 诺茵华薇儿的审讯（2 费，deck 63 的「启动」证据卡）
const HAND = ['11033310', '10031310', '10732110'];

const ad = createMockAdapter({
  ruleset: RULESET, cards: lib, decks: [decks.decks[63], decks.decks[0]], seed: 'ap', gameId: 'ap',
});
ad.clearHand('me');
ad.clearHand('opponent');
ad.clearBoard('me');
ad.clearBoard('opponent');
ad.setResourceTo('me', 10);
for (const id of HAND) ad.putInHand('me', id);
// 土片护符：ACTIVATE 的另一个常见来源
try {
  ad.putAmulet('me', '90031210');
} catch (e) {
  console.log('putAmulet 失败：', e?.message);
}

let cur = await ad.readState();
const types = (acts) => {
  const h = {};
  for (const a of acts) {
    const k = a?.type ?? '?';
    h[k] = (h[k] ?? 0) + 1;
  }
  return Object.entries(h)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}${v}`)
    .join(' ');
};
const actSig = (a) => `${a?.type}:${a?.cardId ?? a?.sourceId ?? a?.handIndex ?? a?.index ?? ''}:${a?.mode ?? ''}`;

console.log('层  PP 手牌 护符 非END分支  类型构成');
for (let d = 0; d < 8; d += 1) {
  const acts = enumerateActions(cur, RULESET);
  const non = acts.filter((a) => a?.type !== 'END_TURN');
  console.log(
    `${String(d).padStart(2)}  ${String(cur?.me?.resource ?? 0).padStart(2)}  ` +
      `${String((cur?.me?.hand ?? []).length).padStart(3)}  ${String((cur?.me?.amulets ?? []).length).padStart(3)}  ` +
      `${String(non.length).padStart(9)}  ${types(non)}`,
  );
  if (non.length === 0) break;
  // 优先走 ACTIVATE：这正是「反复启动」需要验证的路径
  const pick = non.find((a) => /ACTIVAT/i.test(a?.type ?? '')) ?? non[0];
  const sigs = non.filter((a) => /ACTIVAT/i.test(a?.type ?? '')).map(actSig);
  if (sigs.length) console.log(`     ACTIVATE 明细: ${sigs.join(' | ')}`);
  const ns = applyActionLocally(cur, pick, RULESET);
  if (!ns) {
    console.log('     applyActionLocally 返回 null，停止');
    break;
  }
  cur = ns;
}
