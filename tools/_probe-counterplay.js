// 验证：对 17 套比赛卡组，selectCounterplay 能给出多少条应对要点。
// 补 avgCost 之前，这 17 套会走 avgCost === undefined 的分支，只剩「盯防招牌卡」一行。
import { loadDecks } from '../src/knowledge/decks.js';
import { selectCounterplay } from '../src/knowledge/infer.js';

const lib = loadDecks();
const tours = lib.decks.filter((d) => d.source === 'tournament');
const thin = [];

for (const d of tours) {
  const cand = { name: d.name, deck: d, confidence: 0.9 };
  const inference = { top: cand, candidates: [cand], unknown: false, evidence: [{}, {}, {}] };
  const cp = selectCounterplay(inference, lib);
  console.log(`${d.name.padEnd(12)} avgCost=${String(d.avgCost).padStart(4)}  标签=${cp.label}`);
  for (const l of cp.lines) console.log(`      · ${l}`);
  if (cp.lines.length < 2) thin.push(d.name);
}

console.log(`\n共 ${tours.length} 套；要点少于 2 行的：${thin.length ? thin.join('、') : '无'}`);
