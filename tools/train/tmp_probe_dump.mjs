// 侦察：state 投影里到底有哪些字段可用于「身材 × 疾驰 × 系数」的计算。
//
// 需要回答：
//   1) 手牌/场上的随从对象有没有 attack / health / keywords（还是只能靠 cardId 查卡表）
//   2) 牌库内容是否可见（连击妖的纹章 buff 的是**牌库**，不可见就没法直接算身材）
//   3) 卡表里「疾驰 / 守护」用什么字段表达
//   4) 墓场 / 已打出牌 / 计数器的可见性（用来估算"牌库里还剩几张安娜提玛"）

import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { enumerateActions } from '../../src/core/legality.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i < 0 || i + 1 >= process.argv.length ? dflt : process.argv[i + 1];
}
const IDX = Number(arg('--deck-index', 11));
const MAX_STEPS = 60;

const ruleset = await loadRuleset();
const cards = loadCards();
const deck = loadDecks().decks[IDX];

const ad = createMockAdapter({ ruleset, cards, decks: [deck, deck], seed: 20260301 });

function brief(o, depth = 0) {
  if (o === null || o === undefined) return String(o);
  if (typeof o !== 'object') return JSON.stringify(o);
  if (Array.isArray(o)) {
    return `[${o.length}×${o.length ? brief(o[0], depth + 1) : ''}]`;
  }
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    out[k] = depth >= 1 ? (Array.isArray(v) ? `[${v.length}]` : (v && typeof v === 'object' ? '{…}' : v)) : brief(v, depth + 1);
  }
  return out;
}

let dumped = 0;
for (let s = 0; s < MAX_STEPS; s += 1) {
  if (ad.isOver()) break;
  const st = await ad.readState();
  const acts = enumerateActions(st, ruleset);
  if (!acts.length) break;
  // 找一个「手上有牌、场上有随从」的代表性决策点 dump 两次就够
  const hasBoard = Array.isArray(st?.me?.board) && st.me.board.length > 0;
  if (dumped < 2 && hasBoard) {
    dumped += 1;
    console.log(`\n===== dump #${dumped}  turn=${st.turn} =====`);
    console.log('top keys:', Object.keys(st).join(','));
    console.log('me keys:', Object.keys(st.me ?? {}).join(','));
    console.log('opp keys:', Object.keys(st.opponent ?? {}).join(','));
    console.log('me.hand[0]:', JSON.stringify(st.me.hand?.[0]));
    console.log('me.board[0]:', JSON.stringify(st.me.board?.[0]));
    console.log('me.deck 存在?', Array.isArray(st.me.deck), '类型', typeof st.me.deck, '值', Array.isArray(st.me.deck) ? st.me.deck.length : String(st.me.deck));
    console.log('me.deckCount =', st.me.deckCount, ' deckUnique =', JSON.stringify(st.me.deckUnique)?.slice(0, 160));
    for (const key of ['graveyard', 'cemetery', 'discard', 'banished', 'playedCards', 'cardsPlayed', 'history']) {
      if (key in (st.me ?? {})) console.log(`me.${key}:`, JSON.stringify(st.me[key])?.slice(0, 200));
    }
    console.log('me.counters:', JSON.stringify(st.me.counters));
    console.log('me.emblems:', JSON.stringify(st.me.emblems));
    console.log('动作类型分布:', [...new Set(acts.map((a) => a?.type))].join(','));
  }
  const chosen = acts.find((a) => !/END_TURN|end/i.test(String(a?.type))) ?? acts[acts.length - 1];
  const r = await ad.doAction(chosen);
  if (!r.ok) break;
  if (dumped >= 2) break;
}

// 卡表字段：疾驰 / 守护 怎么表达
console.log('\n===== 卡表字段 =====');
const all = typeof cards?.all === 'function' ? cards.all() : (Array.isArray(cards) ? cards : Object.values(cards ?? {}));
const list = Array.isArray(all) ? all : Object.values(all);
console.log('卡表条数:', list.length);
console.log('第一条 keys:', Object.keys(list[0] ?? {}).join(','));
console.log('第一条:', JSON.stringify(list[0])?.slice(0, 400));
const probeNames = ['マガチヨ', 'レイピア使い', 'ダストデイズ', 'セタス', '鹿王'];
for (const nm of probeNames) {
  const c = list.find((x) => JSON.stringify(x).includes(nm));
  if (!c) { console.log(`${nm}: 未找到`); continue; }
  console.log(`${nm} ->`, JSON.stringify(c)?.slice(0, 520));
}
