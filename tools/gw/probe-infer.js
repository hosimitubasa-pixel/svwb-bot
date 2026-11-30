// 对真实比赛卡组做推断留一验证：
// 逐套取出它的特征卡当作「对手已打出的牌」，看 inferDecks 能否认回它自己。
//
// 用法：node tools/gw/probe-infer.js [取几张特征卡，默认 3]

import { loadDecks } from '../../src/knowledge/decks.js';
import { inferDecks } from '../../src/knowledge/infer.js';

const N = Number(process.argv[2] ?? 3);
const lib = loadDecks();
const tours = lib.decks.filter((d) => d.source === 'tournament');

console.log(`库内 ${lib.decks.length} 套（其中比赛卡组 ${tours.length} 套），每套取前 ${N} 张特征卡\n`);

let hit = 0;
let skipped = 0;
for (const d of tours) {
  if (d.signature.length === 0) {
    skipped++;
    console.log(`— ${d.name}（同职业共享核心，无特征卡，跳过）`);
    continue;
  }
  const played = d.signature.slice(0, N);
  const r = inferDecks({ opponent: { heroClass: d.class }, playedByOpponent: played, events: [] }, lib);
  const ok = r.top?.deckId === d.id;
  if (ok) hit++;
  console.log(
    `${ok ? '✓' : '✗'} ${d.name.padEnd(12)} 打出[${played.join('、')}] → ${r.top?.name ?? '?'} ` +
      `${((r.top?.confidence ?? 0) * 100).toFixed(1)}%`,
  );
}
console.log(`\n命中 ${hit}/${tours.length - skipped}（跳过 ${skipped} 套无特征卡）`);
