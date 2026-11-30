// 连击妖「打法」落地探针：验证引擎里 ダストデイズ 纹章真的挂上、combo 真的累积。
//
// 为什么要单独验：report-d11.md 声称三处引擎钩子（counters.combo / emblems.json 的
// 纹章 / selfDeckFollowerAll）都已落地，但**没有任何一次对局验证**在连击妖牌表下真的
// 走过这条路。如果纹章从未登场，那"按打法重训 V 表"这件事的前提就是空的。
//
// 用法：node tools/train/tmp_probe_c11.mjs [--games 8] [--deck-index 11] [--dump 1]

import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i < 0 || i + 1 >= process.argv.length ? dflt : process.argv[i + 1];
}

const GAMES = Number(arg('--games', 8));
const IDX = Number(arg('--deck-index', 11));
const DUMP = String(arg('--dump', '0')) === '1';
const MAX_TURNS = 40;
const MAX_STEPS = 400;

const ruleset = await loadRuleset();
const cards = loadCards();
const pool = loadDecks().decks;
const deck = pool[IDX];
const heuristicDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

console.log(`[deck ${IDX}] ${deck?.nameJa ?? deck?.name ?? '?'}  牌种 ${deck?.cards?.length ?? '?'}`);

const agg = {
  games: 0, wins: 0,
  emblemGames: 0, emblemKinds: new Map(),
  comboMaxAll: 0, comboSum: 0, comboSamples: 0,
  gamesWithCombo3: 0, gamesWithCombo5: 0,
  turnsSum: 0, deckCountEndSum: 0,
};
let dumped = false;

for (let gid = 0; gid < GAMES; gid += 1) {
  const ad = createMockAdapter({
    ruleset, cards, decks: [deck, deck],
    seed: 20260214 + gid * 7919,
    gameId: `probe-${gid}`,
    maxTurns: MAX_TURNS,
    mySeat: gid % 2 === 0 ? 'first' : 'second',
    opponentDecider: heuristicDecider,
  });

  const emblemSeen = new Map();
  let comboMax = 0;
  let lastTurn = 0;
  let deckCountEnd = null;

  for (let s = 0; s < MAX_STEPS; s += 1) {
    if (ad.isOver()) break;
    const st = await ad.readState();
    if (DUMP && !dumped) {
      dumped = true;
      console.log('[dump] state keys:', Object.keys(st ?? {}).join(','));
      console.log('[dump] me keys:', Object.keys(st?.me ?? {}).join(','));
      console.log('[dump] me.counters:', JSON.stringify(st?.me?.counters ?? null));
      console.log('[dump] me.emblems:', JSON.stringify(st?.me?.emblems ?? null));
    }
    lastTurn = Number(st?.turn) || lastTurn;
    const em = Array.isArray(st?.me?.emblems) ? st.me.emblems : [];
    for (const e of em) {
      const key = e?.name ?? e?.nameJa ?? e?.id ?? '?';
      const prev = emblemSeen.get(key);
      const counts = e?.counts ?? e?.countdown ?? null;
      if (prev === undefined) emblemSeen.set(key, { firstTurn: lastTurn, minCounts: counts });
      else if (counts !== null && (prev.minCounts === null || counts < prev.minCounts)) prev.minCounts = counts;
    }
    const combo = Number(st?.me?.counters?.combo);
    if (Number.isFinite(combo)) {
      agg.comboSum += combo;
      agg.comboSamples += 1;
      if (combo > comboMax) comboMax = combo;
    }
    if (Number.isFinite(Number(st?.me?.deckCount))) deckCountEnd = Number(st.me.deckCount);

    const act = heuristicDecider(st, ruleset);
    const r = await ad.doAction(act);
    if (!r.ok) break;
  }

  agg.games += 1;
  agg.turnsSum += lastTurn;
  agg.deckCountEndSum += deckCountEnd ?? 0;
  if (emblemSeen.size) agg.emblemGames += 1;
  for (const [k, v] of emblemSeen) {
    const rec = agg.emblemKinds.get(k) ?? { games: 0, minCounts: null, firstTurns: [] };
    rec.games += 1;
    rec.firstTurns.push(v.firstTurn);
    if (v.minCounts !== null && (rec.minCounts === null || v.minCounts < rec.minCounts)) rec.minCounts = v.minCounts;
    agg.emblemKinds.set(k, rec);
  }
  if (comboMax > agg.comboMaxAll) agg.comboMaxAll = comboMax;
  if (comboMax >= 3) agg.gamesWithCombo3 += 1;
  if (comboMax >= 5) agg.gamesWithCombo5 += 1;

  const st2 = await ad.readState();
  const hpMe = Number(st2?.me?.health) || 0;
  const hpOp = Number(st2?.opponent?.health) || 0;
  if (hpOp <= 0 && hpMe > 0) agg.wins += 1;
  console.log(`  g${gid} turn=${lastTurn} myHp=${hpMe} opHp=${hpOp} comboMax=${comboMax} emblems=${[...emblemSeen.keys()].join('|') || '-'}`);
}

const avgCombo = agg.comboSamples ? agg.comboSum / agg.comboSamples : 0;
console.log('---- 汇总 ----');
console.log(`局数 ${agg.games}  胜 ${agg.wins}`);
console.log(`有纹章的局 ${agg.emblemGames}/${agg.games}`);
for (const [k, v] of agg.emblemKinds) {
  console.log(`  纹章 ${k}: 出现 ${v.games} 局, 首现回合 ${v.firstTurns.join(',')}, 最小 counts ${v.minCounts}`);
}
console.log(`combo 每步均值 ${avgCombo.toFixed(3)}  全局最大 ${agg.comboMaxAll}`);
console.log(`combo≥3 的局 ${agg.gamesWithCombo3}/${agg.games}   combo≥5 的局 ${agg.gamesWithCombo5}/${agg.games}`);
console.log(`平均回合数 ${(agg.turnsSum / agg.games).toFixed(2)}  终局牌库张数均值 ${(agg.deckCountEndSum / agg.games).toFixed(1)}`);
