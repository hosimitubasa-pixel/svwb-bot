// deck 11（连击妖）「过牌」与「安娜提玛」落地探针。
//
// 目的：在给评分加权重之前，先把三件事钉死
//   1) deck 11 里哪些牌卡面自带抽牌/检索（RESOURCE_TEXT 命中），它们的 cardId 是什么；
//   2) 安娜提玛（操嵩のアナテマ・ダストデイズ）的 cardId 与进化文本；
//   3) 实战 state 里 `me.emblems` 的对象结构（counts/countdown 字段名），
//      以及 `me.counters.combo` 在浅模拟里是否随打牌增长。
//
// 用法：node tools/train/tmp_probe_draw.mjs [--deck-index 11] [--games 3]

import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i < 0 || i + 1 >= process.argv.length ? dflt : process.argv[i + 1];
}

const IDX = Number(arg('--deck-index', 11));
const GAMES = Number(arg('--games', 3));
const MAX_TURNS = 40;
const MAX_STEPS = 400;
const RESOURCE_TEXT = /抽取|加入手牌|加入自己的手牌|从牌组|从牌库|洗回/;

const ruleset = await loadRuleset();
const cards = loadCards();
const pool = loadDecks().decks;
const deck = pool[IDX];

console.log(`[deck ${IDX}] ${deck?.nameJa ?? ''} / ${deck?.name ?? ''}`);

// ---- 1) 牌表逐张查卡面 ----
const anathemaIds = new Set();
console.log('\n==== 牌表卡面（过牌命中 = RESOURCE_TEXT）====');
for (const c of deck?.cards ?? []) {
  const hits = cards.byName(c.name) ?? [];
  // 多印次时优先取费用一致的那张
  const card = hits.find((x) => Number(x?.cost) === Number(c.cost)) ?? hits[0] ?? null;
  const id = card?.id ?? null;
  const type = card?.type ?? '?';
  const text = String(card?.text ?? card?.skill_text ?? '');
  const isDraw = RESOURCE_TEXT.test(text);
  const isAnathema = /アナテマ|安纳提玛/.test(String(c.nameJa ?? '')) || /安纳提玛/.test(String(c.name ?? ''));
  if (isAnathema && id !== null) anathemaIds.add(String(id));
  console.log(`  [${c.cost}] ${String(c.name).padEnd(16)} id=${id} type=${type} draw=${isDraw ? 'YES' : '-'}${isAnathema ? '  <<ANATHEMA' : ''}`);
  if (isDraw || isAnathema) console.log(`        text: ${text.slice(0, 180)}`);
}
console.log(`\n安娜提玛 cardId: ${[...anathemaIds].join(',') || '(未匹配)'}`);

// ---- 2) 实战观察 ----
const heuristicDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

let dumpEmblem = false;
let dumpCombo = false;
for (let gid = 0; gid < GAMES; gid += 1) {
  const ad = createMockAdapter({
    ruleset, cards, decks: [deck, deck],
    seed: 20260214 + gid * 7919,
    gameId: `probe-draw-${gid}`,
    maxTurns: MAX_TURNS,
    mySeat: gid % 2 === 0 ? 'first' : 'second',
    opponentDecider: heuristicDecider,
  });
  let prevCombo = null;
  for (let s = 0; s < MAX_STEPS; s += 1) {
    if (ad.isOver()) break;
    const st = await ad.readState();
    const em = Array.isArray(st?.me?.emblems) ? st.me.emblems : [];
    if (!dumpEmblem && em.length) {
      dumpEmblem = true;
      console.log('\n[dump] me.emblems[0] =', JSON.stringify(em[0]));
      console.log('[dump] me.emblems 长度 =', em.length, ' names =', em.map((e) => e?.name ?? e?.nameJa ?? '?').join('|'));
    }
    // 浅模拟里 combo 会随 PLAY_CARD 涨吗
    if (!dumpCombo && Number(st?.turn) >= 3) {
      const acts = enumerateActions(st, ruleset);
      const play = acts.find((a) => a?.type === 'PLAY_CARD');
      if (play) {
        const nx = applyActionLocally(st, play, ruleset);
        const before = Number(st?.me?.counters?.combo);
        const after = Number(nx?.me?.counters?.combo);
        if (Number.isFinite(before) && Number.isFinite(after) && after !== before) {
          dumpCombo = true;
          console.log(`[dump] 浅模拟 combo ${before} -> ${after}（PLAY_CARD handIndex=${play.handIndex}）⇒ applyActionLocally 会维护 combo`);
        }
      }
    }
    const combo = Number(st?.me?.counters?.combo);
    if (Number.isFinite(combo) && combo !== prevCombo) {
      const handHasAnathema = (st?.me?.hand ?? []).some((h) => anathemaIds.has(String(h?.cardId ?? h?.id ?? '')));
      if (Number(st?.turn) <= 12) {
        console.log(`  g${gid} t${st?.turn} step${s} combo=${combo} 手上安娜提玛=${handHasAnathema ? 'Y' : 'N'} PP=${st?.me?.pp}/${st?.me?.maxPp} ep=${st?.me?.epRemaining}/${st?.me?.sepRemaining}`);
      }
      prevCombo = combo;
    }
    const act = heuristicDecider(st, ruleset);
    const r = await ad.doAction(act);
    if (!r.ok) break;
  }
}
if (!dumpCombo) console.log('[dump] 浅模拟未观察到 combo 变化（可能没抽到可打牌）');
if (!dumpEmblem) console.log('[dump] 这些局里纹章没登场');
