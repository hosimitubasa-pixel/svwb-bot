// 列出 loadDecks().decks 的下标/名字/是否含愚者，用来确认探针里用的下标对不对。
import { loadDecks } from '../../src/knowledge/decks.js';

const decks = loadDecks().decks;
console.log('共', decks.length, '套');
const ids0 = (d) => (d.cards ?? d.cardIds ?? []).map((c) => (typeof c === 'string' ? c : c?.cardId ?? c?.id));
for (let i = 0; i < decks.length; i += 1) {
  const d = decks[i];
  const ids = ids0(d);
  if (!ids.some((x) => String(x) === '10534110')) continue;
  console.log(
    `${String(i).padStart(3)} ${String(d.name ?? d.id ?? '?').slice(0, 28).padEnd(30)} ` +
      `n=${String(ids.length).padStart(2)} 巫师=${String(d.class ?? '-').includes('巫师') ? 'Y' : 'n'} ` +
      `phiEndTurnNoApply=${JSON.stringify(d.phiEndTurnNoApply)}`,
  );
}
