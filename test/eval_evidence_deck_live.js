// 证据（set 10010「涅格尔赫亚弑神事件」）卡组的实战探针。
//
// 为什么需要它：手牌被动 / 纹章 / 证据这些机制的离线单点探针只证明「引擎某条分支能走」，
// 证明不了「这套卡能在真实对局里跑完整局」。所以这里用 data/decks/svwb-精灵-13.json
// 这套以证据系为主体的卡组，双方各打满一整局，断言：
//   1) 对局能正常结束，不抛异常、不产生告警；
//   2) 证据系卡确实在这套牌里被抽到并打出去（不是躺在数据集里）；
//   3) 证据护符的【启动】在整局里可用（启动后生成 1 张「神域的物证」）。

import { loadCards } from '../src/knowledge/cards.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';
import { enumerateActions } from '../src/core/legality.js';
import { buildCandidates } from '../src/decide/heuristic.js';

const ruleset = await loadRuleset('svwb');
const cards = loadCards();
const lib = loadDecks();
const deck = lib.decks.find((d) => d.id === '精灵-13');
if (!deck) {
  console.error('找不到卡组 精灵-13（data/decks/svwb-精灵-13.json）');
  process.exit(1);
}

let fail = 0;
const check = (ok, msg) => {
  console.log(`  ${ok ? '✓' : '✗'} ${msg}`);
  if (!ok) fail += 1;
};

const setOf = (id) => cards.byId(id)?.setId ?? null;
const isEvidence = (id) => setOf(id) === 10010;

// 吞掉卡组/卡库匹配类告警，只留计数
const warns = [];
const origWarn = console.warn;
console.warn = (...a) => warns.push(a.join(' '));

const GAMES = 3;
const MAX_TURNS = 40;
const MAX_ACTS = 8;
const evidenceSeen = new Set();
const gamesOver = [];
let actsTotal = 0;

for (let gi = 0; gi < GAMES; gi += 1) {
  const ad = createMockAdapter({
    ruleset,
    cards,
    decks: [deck, deck],
    seed: 9001 + gi,
    gameId: `evdeck-${gi}`,
  });

  let crashed = null;
  let turns = 0;
  try {
    while (!ad.isOver() && turns < MAX_TURNS) {
      turns += 1;
      for (let k = 0; k < MAX_ACTS; k += 1) {
        if (ad.isOver()) break;
        const st = await ad.readState();
        for (const c of st.me.hand ?? []) if (isEvidence(c.cardId)) evidenceSeen.add(c.name);
        for (const u of st.me.board ?? []) if (isEvidence(u.cardId)) evidenceSeen.add(u.name);

        const cands = buildCandidates(st, ruleset);
        const nonEnd = cands.filter((c) => c.action.type !== 'END_TURN');
        if (nonEnd.length === 0) break;
        const r = await ad.doAction(nonEnd[0].action);
        actsTotal += 1;
        if (!r.ok) break;
      }
      if (ad.isOver()) break;
      await ad.doAction({ type: 'END_TURN' });
    }
  } catch (e) {
    crashed = e;
  }

  gamesOver.push(ad.isOver());
  check(!crashed, `第 ${gi + 1} 局跑完无异常${crashed ? `（${crashed.message}）` : ''}`);
  check(ad.isOver(), `第 ${gi + 1} 局正常终局（${turns} 回合，${ad.isOver() ? '已结束' : '超时未结束'}）`);
}

console.warn = origWarn;

console.log('\n[汇总]');
check(warns.length === 0, `模拟器告警 ${warns.length} 条（应为 0）${warns.length ? `：${warns[0].slice(0, 80)}` : ''}`);
check(actsTotal > 0, `整局动作总数 ${actsTotal}（应 > 0）`);
check(
  evidenceSeen.size >= 5,
  `对局中出现过的证据系卡 ${evidenceSeen.size} 种（应 ≥5）：${[...evidenceSeen].slice(0, 8).join('、')}`,
);
check(gamesOver.every(Boolean), '全部对局都走到终局');

// ---- 定向：这套牌里的证据护符【启动】在真实牌局语境下可用 ----
// 11003210 的启动是「费用1：抽1张，使自己的战场上的证据-1」，即抽牌后该护符自己消失；
// 它带 onVanish「恢复自己主战者2点生命」，所以三个可观察量：手牌 +1、场上证据护符 -1、主战者生命 +2。
console.log('\n[启动] 11003210 理想国·涅格尔赫亚：抽1 + 自灭，离场回2血');
{
  const ad = createMockAdapter({
    ruleset,
    cards,
    decks: [deck, deck],
    seed: 424242,
    gameId: 'evdeck-activate',
  });
  ad.clearHand('opponent');
  ad.clearBoard('opponent');
  ad.setResourceTo('me', 10);
  ad.setLeaderHealth('me', 10);
  ad.putAmulet('me', '11003210');
  const b = await ad.readState();
  const r = await ad.doAction({ type: 'ACTIVATE', amuletIndex: 0 });
  const st = await ad.readState();
  const left = st.me.board.filter((u) => u.cardId === '11003210').length;
  check(r.ok === true, `启动证据护符${r.ok ? '成功' : `失败（${r.note}）`}`);
  check(left === 0, `启动后场上证据护符 ${left} 张（应为 0，效果是自灭）`);
  check(st.me.hand.length === b.me.hand.length + 1, `手牌 ${b.me.hand.length} → ${st.me.hand.length}（应 +1）`);
  check(
    st.me.health === b.me.health + 2,
    `主战者生命 ${b.me.health} → ${st.me.health}（应 +2，onVanish 回血）`,
  );
}

console.log(`\n${fail === 0 ? '全部通过' : `失败 ${fail} 项`}`);
process.exit(fail === 0 ? 0 : 1);
