// 【swap 核查】4 张 swap 卡（卖报人/设计师/好事家/表里侦探）卡面同一句：
//   「在手牌中发动。自己【启动】证据·护符时，本随从的攻击力与生命值交换。本随从+1/+0。」
//
// deck 129 的诊断结果很反常：一局 ACTIVATE 10.75 次、场上证据峰值常见 4 张，
// 但打出时 4 张 swap 卡的攻击力**全是卡面值**（设计师恒 1、表里侦探恒 5）——
// 等于这 12/40 张牌的强化从来没兑现。有两种可能，必须分清：
//   (a) 引擎没实现「启动时改写手牌面板」（真 bug / 真缺口）
//   (b) 实现了，但探针读的时机不对（读取的是动作前快照）
//
// 本脚本手动造局面，逐帧打印手牌面板，把 (a)/(b) 钉死。
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';

const RULESET = await loadRuleset();
const lib = await loadCards();
rememberEffects(lib);
const { decks } = loadDecks();

const EVID = '90001210';      // 神域的物证
const DESIGN = '11022110';    // 俏皮设计师 1/4 → 期望 swap 后 5/1
const DETECT = '11024110';    // 表里侦探 5/6 → 期望 swap 后 7/5

const ad = createMockAdapter({
  ruleset: RULESET, cards: lib, decks: [decks[129], decks[129]],
  seed: 'swapchk', gameId: 'swapchk', maxTurns: 40,
});
ad.clearHand('me');
ad.clearBoard('me');
ad.setResourceTo('me', 10);

const showHand = async (tag) => {
  const s = await ad.readState();
  const h = (s?.me?.hand ?? []).map((c) => `${c.name}[${c.attack ?? '?'}/${c.health ?? '?'}]`);
  const am = (s?.me?.amulets ?? []).map((a) => `${a.name}(stack=${a.stack ?? '-'},tribe=${JSON.stringify(a.tribe)})`);
  console.log(`${tag}\n    手牌: ${h.join(' / ') || '(空)'}\n    护符: ${am.join(' / ') || '(无)'}`);
  return s;
};

ad.putInHand('me', DESIGN);
ad.putInHand('me', DETECT);
await showHand('① 设计师/表里侦探 入手（卡面 1/4 与 5/6）');

ad.putAmulet('me', EVID);
ad.putAmulet('me', EVID);
await showHand('② 铺 2 张【神域的物证】后');

let st = await ad.readState();
const acts = enumerateActions(st, RULESET).filter((a) => a?.type === 'ACTIVATE');
console.log(`③ ACTIVATE 候选 ${acts.length} 个: ${JSON.stringify(acts.map((a) => ({ amuletIndex: a.amuletIndex, cardId: a.cardId })))}`);

if (acts.length) {
  const r = await ad.doAction(acts[0]);
  console.log(`    doAction → ${JSON.stringify(r)}`);
  await showHand('④ 启动一次证据护符之后（期待 1/4→5/1、5/6→7/5）');

  // 再启动一次，看是否叠加（卡面写「交换」不是「再+1」，应该只翻一次面）
  const st2 = await ad.readState();
  const acts2 = enumerateActions(st2, RULESET).filter((a) => a?.type === 'ACTIVATE');
  if (acts2.length) {
    const r2 = await ad.doAction(acts2[0]);
    console.log(`    第二次启动 → ${JSON.stringify(r2)}`);
    await showHand('⑤ 启动两次之后（若是「交换」，第二次应只是再 +1/+0，不该翻回去）');
  } else {
    console.log('    （没有第二次 ACTIVATE 候选）');
  }

  // 打出设计师，验证「X=自身攻击力」的解场伤害
  const st3 = await ad.readState();
  const plays = enumerateActions(st3, RULESET).filter((a) => a?.type === 'PLAY_CARD' && String(a.cardId) === DESIGN);
  console.log(`⑥ 设计师可打出 ${plays.length} 个候选: ${JSON.stringify(plays.map((a) => ({ mode: a.mode, cost: a.cost })))}`);
  if (plays.length) {
    const r3 = await ad.doAction(plays[0]);
    console.log(`    打出设计师 → ${JSON.stringify(r3)}`);
    const s4 = await ad.readState();
    const mine = (s4?.me?.board ?? []).map((u) => `${u.name}[${u.attack}/${u.health}]`);
    const am = (s4?.me?.amulets ?? []).map((a) => a.name);
    console.log(`    我方场面: ${mine.join(' / ') || '(空)'}  护符: ${am.join(' / ') || '(无)'}`);
  }
}

// 顺带量一下：护符启动的「证据 -1」到底减的是场上的还是手牌里的
const s5 = await ad.readState();
console.log(`⑦ 收尾：场上证据 ${(s5?.me?.amulets ?? []).filter((a) => String(a.cardId) === EVID).length} 张，`
  + `手牌 ${(s5?.me?.hand ?? []).length} 张，牌库 ${s5?.me?.deckCount ?? '?'}`);
