// 只读审计：deck63 每张卡是否带【进化时】/【超进化时】效果、是否恢复进化点。
// 用途：决定「尽量进化」这项 Φ 定价应该按卡区分还是全局一刀切。
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { effectsFor, expandEffects } from '../../src/core/effects.js';

const DECK_ID = Number((process.argv.find((a) => a.startsWith('--deck=')) ?? '--deck=63').slice(7)) || 63;
loadCards();
const decks = loadDecks();
process.stderr.write(`[dbg] top keys = ${Object.keys(decks).join(',')}\n`);
const arr = Array.isArray(decks?.decks) ? decks.decks : Array.isArray(decks?.list) ? decks.list : Array.isArray(decks) ? decks : [];
process.stderr.write(`[dbg] arr len = ${arr.length}  arr[63] keys = ${arr[63] ? Object.keys(arr[63]).join(',') : 'none'}\n`);
const deck = arr[DECK_ID];
const cards = deck?.decklist ?? deck?.cards ?? deck?.list ?? [];

const EP_RE = /epRemaining|sepRemaining|maxEp|maxSep|evolutionPoint/i;

function opsOf(cardId, phase) {
  const fx = effectsFor(cardId);
  if (!fx) return [];
  try {
    return expandEffects(fx, { phase }) ?? [];
  } catch {
    return [];
  }
}

const rows = [];
for (const entry of cards) {
  const id = Number(entry.cardId ?? entry.id ?? entry);
  const n = Number(entry.count ?? entry.n ?? 1) || 1;
  const name = entry?.name ?? entry?.cardName ?? '';
  const evo = opsOf(id, 'onEvolve');
  const sevo = opsOf(id, 'onSuperEvolve');
  const epRestore = [...evo, ...sevo].filter((op) => EP_RE.test(JSON.stringify(op)));
  rows.push({ id, n, name, evo: evo.length, sevo: sevo.length, epRestore: epRestore.length });
}

process.stderr.write('---\n');
console.log(`[deck${DECK_ID} 进化效果审计] ${rows.length} 种卡`);
console.log('id        张 进化时 超进化 恢复EP  名称');
for (const r of rows) {
  console.log(
    `${String(r.id).padEnd(9)} ${String(r.n).padEnd(2)} ${String(r.evo).padEnd(6)} ${String(r.sevo).padEnd(6)} ${String(r.epRestore).padEnd(6)} ${r.name}`,
  );
}
const withEvo = rows.filter((r) => r.evo > 0 || r.sevo > 0);
console.log(`\n带【进化时】效果的卡：${withEvo.length} 种 / 共 ${withEvo.reduce((a, r) => a + r.n, 0)} 张`);
console.log(`恢复进化点的卡：${rows.filter((r) => r.epRestore > 0).length} 种`);
