// 探针：后攻补偿「透支 PP」（ruleset.extraPp）。
//
// 规格来源：docs/swb-rl-findings.md §1.1，抄自 SWB-RL 的 engine/resolution.py
// （_can_use_extra_pp / _use_extra_pp / _commit_extra_pp_for_cost / _refund_pending_extra_pp /
//  extra_pp_refresh_turn = 6），并在 300 局 self-play 上核过：
//   先攻方 0 次启用；后攻方 1077 次启用，其中 728 次没花掉就退还、只有 328 次真花掉；
//   后攻方平均要启用 3.6 次才真花掉 1 次；第二次真正花掉最早发生在自己第 6 回合。
//
// 为什么必须做成**独立动作**而不是「扣费时自动借」：1077 次启用里 68% 都被退还了，
// 也就是「此刻要不要启用」本身就是决策。自动借等于把这一步从决策空间里删掉，
// 策略就永远学不到「留着额度等关键回合」。
//
// 编排：mySeat 直接建成 'second'（后攻方），不靠运气；回合推进靠清空双方牌库与手牌
// 让对手无事可做，也只留我方自己摆进去的那一张牌。全程离线点名，不赌牌序。

import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';
import { enumerateActions } from '../src/core/legality.js';
import { encodeStep, buildCardIndex } from '../src/train/obs.js';
import {
  ACTION_TYPES, CAND_DIM, CAND_OFFSET, CAND_SLOTS, OBS_DIM,
} from '../src/train/schema.js';

const ruleset = await loadRuleset('svwb');
const cards = await loadCards();
const decks = await loadDecks();
const list = Array.isArray(decks) ? decks : (decks.decks ?? []);

// 动作类型名从 ruleset 取，不在测试里写死：core 的口径就是「由规则集声明」，
// 测试要是自己写死一个字符串，那份声明就成了摆设。
const PP_TYPE = Object.entries(ruleset.raw.actionTypes)
  .find(([k, v]) => !k.startsWith('_') && v && typeof v === 'object' && v.requiresExtraPp === true)
  ?.[0] ?? null;

const BIG = '10001130'; // 激震的歌利亚：中立 4/5、【守护】、无 effects（不会自己动）

let fail = 0;
const check = (ok, msg) => {
  if (ok) console.log(`  ✓ ${msg}`);
  else {
    fail += 1;
    console.log(`  ✗ ${msg}`);
  }
};

const newGame = (seed, mySeat) =>
  createMockAdapter({
    ruleset, cards, decks: [list[0], list[1]], seed, maxTurns: 30, mySeat,
  });

// 双方牌库与手牌清空：对手回合只剩「结束回合」，我方每回合也只抽到疲劳。
const quiet = (ad) => {
  for (const side of ['me', 'opponent']) {
    ad.clearDeck(side);
    ad.clearHand(side);
  }
};

const ppActs = (st) => enumerateActions(st, ruleset).filter((a) => a.type === PP_TYPE);
const handIdxOf = (st, cardId) => st.me.hand.findIndex((c) => String(c.cardId) === String(cardId));

// 摆一张指定费用的牌并打出。返回 {ok, err}。
const playCost = async (ad, cardId, cost) => {
  ad.putInHand('me', cardId, { cost });
  const st = await ad.readState();
  const i = handIdxOf(st, cardId);
  if (i < 0) return { err: 'not_in_hand' };
  if (st.me.hand[i].cost !== cost) return { err: `cost_patch_failed:${st.me.hand[i].cost}` };
  const r = await ad.doAction({ type: 'PLAY_CARD', handIndex: i, cardId });
  return r.ok ? { ok: true } : { err: r.note ?? 'play_failed' };
};

// ── 1. 座位门槛：只有后攻方能启用 ───────────────────────────────────────────
{
  const a = newGame(11, 'second');
  const st = await a.readState();
  check(PP_TYPE === 'USE_EXTRA_PP', `规则集声明的动作名是 USE_EXTRA_PP（实得 ${PP_TYPE}）`);
  check(ppActs(st).length === 1, '后攻方开局恰好一个「透支 PP」候选');
  check(st.me.extraPp?.available === true && st.me.extraPp?.pending === false
    && st.me.extraPp?.uses === 0 && st.me.extraPp?.total === 2,
  '侧状态：available / 未悬空 / 已用 0 / 额度 2');
  check(st.opponent.extraPp === null, '对手侧不透出透支状态（隐藏信息）');

  const b = newGame(11, 'first');
  const st2 = await b.readState();
  check(ppActs(st2).length === 0, '先攻方一个候选都没有');
  check(st2.me.extraPp?.available === false, '先攻方的 available 位不撒谎（obs 才不会被教错）');
}

// ── 2. 启用 = 只加当前 PP 一点，不动上限，同一回合只能一次 ──────────────────
{
  const a = newGame(12, 'second');
  quiet(a);
  const before = (await a.readState()).me;
  const r = await a.doAction({ type: PP_TYPE });
  check(r.ok === true, '启用成功');
  const after = (await a.readState()).me;
  check(after.resource === before.resource + 1, `当前 PP +1（${before.resource} → ${after.resource}）`);
  check(after.maxResource === before.maxResource, 'PP 上限不变（ruleset 里 raisesCap:false）');
  check(after.extraPp.pending === true && after.extraPp.available === false
    && after.extraPp.usedThisTurn === true,
  '状态：已到账 / 钥匙收走 / 本回合已用');
  check(ppActs(await a.readState()).length === 0, '同一回合候选消失（不能连点两次）');
  const r2 = await a.doAction({ type: PP_TYPE });
  check(r2.ok === false, '绕过候选硬点也被拒（不是只在枚举层挡）');
}

// ── 3. 没花掉就退还：uses 不记账，钥匙放回来 ────────────────────────────────
{
  const a = newGame(13, 'second');
  quiet(a);
  await a.doAction({ type: PP_TYPE });
  const r = await a.doAction({ type: 'END_TURN' });
  check(r.ok === true, '结束回合（对手空过）');
  const st = await a.readState();
  check(st.me.extraPp.uses === 0, '没用掉的透支不记账（uses 仍 0）');
  check(st.me.extraPp.available === true, '钥匙被放回手里');
  check(st.me.extraPp.pending === false, '到账状态已清');
  check(st.me.resource === st.me.maxResource, '当前 PP 回到上限（那 1 点没留在余额里）');
  check(ppActs(st).length === 1, '下回合还能再启用');
}

// ── 4. 花到透支那 1 点才记账；只花自己那部分不记账 ──────────────────────────
{
  const a = newGame(14, 'second');
  quiet(a);
  const R = (await a.readState()).me.resource;
  await a.doAction({ type: PP_TYPE }); // 现在 R+1，多出的 1 点就是透支额度
  const played = await playCost(a, BIG, R - 1); // 只花自己那部分：cost <= 余额-1
  check(played.ok === true, `打出 ${R - 1} 费随从（未触及透支）`);
  const st = await a.readState();
  check(st.me.extraPp.uses === 0, '没花到透支那 1 点 → 额度不消耗');
  check(st.me.extraPp.pending === true, '透支仍悬着（回合结束会被退还）');
}
{
  const a = newGame(15, 'second');
  quiet(a);
  const R = (await a.readState()).me.resource;
  await a.doAction({ type: PP_TYPE });
  const played = await playCost(a, BIG, R + 1); // 正好把透支的那 1 点也花掉
  check(played.ok === true, `打出 ${R + 1} 费随从（吃掉了透支）`);
  const st = await a.readState();
  check(st.me.extraPp.uses === 1, '花到透支那 1 点 → uses 记 1');
  check(st.me.extraPp.pending === false, '透支已被消费，不再悬着');
  check(st.me.resource === 0, 'PP 花光');
  check(st.me.extraPp.available === false, '钥匙被吃掉，且不会自动续（要等自己第 6 回合）');
}

// ── 5. 第二次必须等自己第 6 回合（refreshAtOwnTurn = 6）────────────────────
{
  const a = newGame(16, 'second');
  quiet(a);
  a.setLeaderHealth('me', 60); // 牌库清空后每回合都要吃疲劳，撑住血量免得中途结算
  const R = (await a.readState()).me.resource;
  await a.doAction({ type: PP_TYPE });
  await playCost(a, BIG, R + 1); // 真正花掉第 1 次
  check((await a.readState()).me.extraPp.uses === 1, '第 1 次已消耗');

  let sawEarly = [];
  for (let t = 2; t <= 5; t += 1) {
    const r = await a.doAction({ type: 'END_TURN' });
    if (!r.ok) break;
    const st = await a.readState();
    if (a.turnCounts().me === t) sawEarly.push(ppActs(st).length);
  }
  check(sawEarly.length > 0 && sawEarly.every((n) => n === 0),
    `第 2~5 回合都没有候选（实得 ${JSON.stringify(sawEarly)}）—— 300 局证据里第二次最早在第 6 回合`);

  const r = await a.doAction({ type: 'END_TURN' });
  check(r.ok === true, '推进到自己的第 6 回合');
  const st = await a.readState();
  check(a.turnCounts().me === 6, `回合数确实到了 6（实得 ${a.turnCounts().me}）`);
  check(st.me.extraPp.uses === 1, '期间没花掉任何额度（uses 仍是 1）');
  check(st.me.extraPp.available === true, '第 6 回合重解锁第 2 次');
  check(ppActs(st).length === 1, '第 6 回合又能启用');

  // 第 2 次也花掉 → 整局用尽
  const R6 = st.me.resource;
  await a.doAction({ type: PP_TYPE });
  const p2 = await playCost(a, BIG, R6 + 1);
  check(p2.ok === true, `第 6 回合打出 ${R6 + 1} 费随从（吃掉第 2 次）`);
  const st2 = await a.readState();
  check(st2.me.extraPp.uses === 2, 'uses 到 2');
  check(ppActs(st2).length === 0, '用尽后本回合没有候选');
  await a.doAction({ type: 'END_TURN' });
  const st3 = await a.readState();
  check(st3.me.extraPp.available === false, '用尽后下一回合也不再重解锁（一局只有 2 次）');
  check(ppActs(st3).length === 0, '用尽后整局都不再有候选');
}

// ── 6. 编码面：type one-hot 多一位、bias 后移、全局段 24..27 装了侧状态 ─────
{
  const a = newGame(17, 'second');
  const st = await a.readState();
  const acts = enumerateActions(st, ruleset);
  const cardIdx = buildCardIndex(cards.cards);
  const buf = new Float32Array(OBS_DIM + CAND_SLOTS * CAND_DIM);
  const n = encodeStep(st, acts, buf, cardIdx);
  check(n === acts.length, `encodeStep 编了 ${n} 个候选`);
  const j = acts.findIndex((x) => x.type === PP_TYPE);
  check(j >= 0, '「透支 PP」在候选里');
  const base = OBS_DIM + j * CAND_DIM;
  check(buf[base + CAND_OFFSET.type + ACTION_TYPES.indexOf(PP_TYPE)] === 1,
    'one-hot 落在第 7 位（USE_EXTRA_PP）');
  check(buf[base + CAND_OFFSET.bias] === 1, 'bias 位在新的偏移 24 上仍为 1');
  check(buf[24] === 0 && buf[25] === 1 && buf[26] === 0 && buf[27] === 1,
    '全局段 +24..27 = pending0 / available1 / usedThisTurn0 / 剩余额度1(归一化)');

  const first = newGame(17, 'first');
  const stF = await first.readState();
  const actsF = enumerateActions(stF, ruleset);
  const bufF = new Float32Array(OBS_DIM + CAND_SLOTS * CAND_DIM);
  encodeStep(stF, actsF, bufF, cardIdx);
  check(bufF[25] === 0 && bufF[27] === 0, '先攻方全局段的透支位全 0');
}

console.log(fail === 0 ? '\nextraPp 探针全部通过。' : `\nextraPp 探针失败 ${fail} 项。`);
process.exit(fail === 0 ? 0 : 1);
