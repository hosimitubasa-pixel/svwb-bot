// 采集「连击妖终极6 vs 证据皇系」逐局完整 trace（双方），输出 JSONL 供外部模型分析。
// 用法: node tools/train/collect-vs-royal-traces.mjs [--games 200] [--out logs/traces/xxx.jsonl] [--seed 20270000]
// 每行一局: { meta, myOpening, oppOpening, myTrace[], oppTrace[], result }
//   myTrace  : 连击妖(me)每次决策前的局面 + 所选动作（含手牌/双方场面/护符/纹章/PP/EP）
//   oppTrace : 对手(皇家)每次决策前，从对手视角的局面 + 所选动作（hand=对手手牌, board=对手场面, foeBoard=连击妖场面）

import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadDeckFile, normalizeDeck } from './meta-pool.mjs';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { rememberEffects } from '../../src/core/effects.js';
import { buildRustDeciderSpec, buildRustMulliganSpec, serializeDeckForRust } from './decider-factory.mjs';
import { rustSimulateGameDebug } from './rust-bridge.mjs';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i < 0 || i + 1 >= process.argv.length ? dflt : process.argv[i + 1];
}

const GAMES = Number(arg('--games', 200));
const SEED = Number(arg('--seed', 20270000));
const OUT = arg('--out', 'logs/traces/comboelf-vs-royal-20261210.jsonl');
const OPP_SET = arg('--opps', 'royal'); // royal=三套证据皇(2:1:1) | pool=强敌池全部(每套等量)
const TE_CAP = 8000;

import { loadMetaPool } from './meta-pool.mjs';

const ROYAL_OPPS = [
  { key: '证据皇2', path: 'data/decks/svwb-龟-证据皇家-01.json', share: 0.5 },
  { key: '控制证据皇', path: 'data/decks/zzzzz-meta-皇家-控制证据皇.json', share: 0.25 },
  { key: '证据皇3', path: 'data/decks/svwb-皇家-16.json', share: 0.25 },
];

const ruleset = await loadRuleset();
const cards = loadCards();
rememberEffects(cards);

const elf = normalizeDeck(loadDeckFile('data/training-decks/z-meta-精灵-连击妖终极6.json'), '连击妖终极6');
const mk = (deck, mull) => ({
  dec: buildRustDeciderSpec('te', { deck, ruleset, cards, modelPath: 'auto', teNodeCap: TE_CAP, useTurnCache: false }),
  mull: mull ? buildRustMulliganSpec('auto', deck) : null,
});
const me = mk(elf, true);
let oppDefs;
if (OPP_SET === 'pool') {
  const pool = loadMetaPool({ profile: 'strong', includeLalaMirror: true });
  oppDefs = pool.map((e) => ({ key: e.name ?? e.key, deck: normalizeDeck(e.deck, e.key), share: 1 / pool.length }));
} else {
  oppDefs = ROYAL_OPPS.map((o) => ({ key: o.key, deck: normalizeDeck(loadDeckFile(o.path), o.key), share: o.share }));
}
const opps = oppDefs.map((o) => ({ ...o, ...mk(o.deck, false) }));


mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, '');

const plan = [];
for (const o of opps) {
  const n = Math.round(GAMES * o.share);
  for (let k = 0; k < n; k++) plan.push({ o, k });
}
while (plan.length > GAMES) plan.pop();

const tally = {};
let idx = 0;
for (const { o, k } of plan) {
  const seat = k % 2 === 0 ? 'first' : 'second';
  const seed = SEED + idx * 131;
  const res = rustSimulateGameDebug({
    myDeck: serializeDeckForRust(elf),
    oppDeck: serializeDeckForRust(o.deck),
    myDecider: me.dec,
    oppDecider: o.dec,
    mulligan: me.mull,
    seat,
    seed,
    maxTurns: 45,
    captureTrace: true,
  });
  const rec = {
    meta: {
      gameIdx: idx,
      seed,
      mySeat: seat,
      myDeck: '连击妖终极6',
      oppDeck: o.key,
      teNodeCap: TE_CAP,
      myMulligan: 'auto(comboelf)',
      oppMulligan: 'off',
      lambda: 'auto(model recommendedLambda)',
    },
    myOpening: res.openingHand,
    oppOpening: res.oppOpeningHand ?? [],
    result: {
      winner: res.winner,
      reason: res.reason,
      turnsMe: res.turnsMe,
      turnsOpp: res.turnsOpp,
      meHp: res.meHp,
      oppHp: res.oppHp,
      rejects: res.rejects,
      deciderErrors: res.deciderErrors,
    },
    myTrace: res.trace,
    oppTrace: res.oppTrace ?? [],
  };
  appendFileSync(OUT, JSON.stringify(rec) + '\n');
  const t = (tally[o.key] ??= { g: 0, w: 0, firstG: 0, firstW: 0, secondG: 0, secondW: 0 });
  const won = res.winner === 'me' ? 1 : 0;
  t.g++; t.w += won;
  if (seat === 'first') { t.firstG++; t.firstW += won; } else { t.secondG++; t.secondW += won; }
  idx++;
}

let G = 0, W = 0;
for (const [k, t] of Object.entries(tally)) {
  G += t.g; W += t.w;
  console.log(`${k}: ${t.w}/${t.g} (${(t.w / t.g * 100).toFixed(1)}%) 先${t.firstW}/${t.firstG} 后${t.secondW}/${t.secondG}`);
}
console.log(`合计: ${W}/${G} (${(W / G * 100).toFixed(1)}%) -> ${OUT}`);
