// 【诊断】进化纹章「迷歌侦探·诺茵华薇儿」的效果是否真的被结算？
//
// data/emblems.json:1898 的 body 写着：
//   「自己【启动】护符时，自己的每回合中可触发1次，回复自己1点能量点。」
// 但该条目的 grants 只有一个 { field: 'common.skill_text' }，没有任何结构化 effects。
// 若执行层确实没落地，则「启动」在模型里就是**每次真扣 1 费**，
// 而玩家的实际构筑依赖每回合白嫖 1 次 ⇒ 启动的成本结构被系统性高估。
//
// 对照：同样的场面，只差「有没有纹章」，各启动一次，比 PP 消耗。
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';

const ruleset = await loadRuleset();
const cards = loadCards();
rememberEffects(cards);
const deckLib = loadDecks();
const deck = deckLib.decks[63];

const EMBLEM = '迷歌侦探·诺茵华薇儿';
const SIGIL = '90031210'; // 大地之魔片：启动 = 土之印+1，1 费

async function run(withEmblem, activateCount) {
  const m = createMockAdapter({
    ruleset, cards, decks: [deck, deck], seed: 20260901, mySeat: 'first', maxTurns: 20, gameId: `emb-${withEmblem}`,
  });
  if (withEmblem) {
    const r = m.grantEmblemTo('me', EMBLEM);
    if (!r?.gained) throw new Error(`授纹章失败: ${JSON.stringify(r)}`);
  }
  m.clearHand('me');
  m.clearBoard('me');
  m.clearBoard('opponent');
  m.setResourceTo('me', 10);
  // 三张载体，保证能连续启动 3 次（每张启动后 stack 变化，仍可再启动）
  for (let i = 0; i < 3; i += 1) m.putAmulet('me', SIGIL);

  const log = [];
  let st = await m.readState();
  log.push(`起始 resource=${st.me.resource} maxResource=${st.me.maxResource}`);
  for (let k = 0; k < activateCount; k += 1) {
    const acts = enumerateActions(st, ruleset);
    const act = acts.find((a) => String(a?.type) === 'ACTIVATE');
    if (!act) { log.push(`第 ${k + 1} 次：没有 ACTIVATE 候选`); break; }
    const r = await m.doAction(act);
    st = await m.readState();
    const ev = (st.events ?? []).filter((e) => e.kind === 'ACTIVATE').slice(-1)[0];
    log.push(`第 ${k + 1} 次启动(${act.cardId ?? act.amuletIndex}) ok=${r?.ok} ⇒ resource=${st.me.resource} 事件cost=${ev?.cost}`);
  }
  // 投影里到底有没有纹章字段
  const keys = st?.me ? Object.keys(st.me) : [];
  return { log, keys, emblems: st?.me?.emblems };
}

const A = await run(false, 3);
const B = await run(true, 3);

console.log('=== A 无纹章 ===');
for (const l of A.log) console.log('  ' + l);
console.log('=== B 有纹章「迷歌侦探·诺茵华薇儿」===');
for (const l of B.log) console.log('  ' + l);

console.log('\n投影 me 的字段：');
console.log('  ' + A.keys.join(', '));
console.log(`me.emblems（无纹章局）= ${JSON.stringify(A.emblems)}`);
console.log(`me.emblems（有纹章局）= ${JSON.stringify(B.emblems)}`);

const num = (line) => Number(/resource=(\d+)/.exec(line)?.[1] ?? NaN);
const aEnd = num(A.log[A.log.length - 1]);
const bEnd = num(B.log[B.log.length - 1]);
console.log('\n=== 结论 ===');
console.log(`  无纹章 3 次启动后 PP = ${aEnd}`);
console.log(`  有纹章 3 次启动后 PP = ${bEnd}`);
console.log(bEnd > aEnd
  ? `  ⇒ 纹章【已实现】，$ 回复了 ${bEnd - aEnd} 点（每回合 1 次，符合卡面）`
  : '  ⇒ 纹章【未实现】：启动照样全额扣费，成本结构与卡面不符');
