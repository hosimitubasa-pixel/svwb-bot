// 探针：打印某个 deck 里每张卡的 keywords，用来核对 `moelReturnPreferKeywords` 到底能命中什么。
//
// 用法：
//   node tools/train/tmp_probe_kw.mjs --deck 130
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : d;
};
const MAIN = Number(arg('deck', 130));

const lib = loadDecks();
const libCards = loadCards();
const deck = lib.decks[MAIN];
const all = Array.isArray(libCards) ? libCards : (libCards.cards ?? []);
const byJa = new Map();
for (const c of all) {
  const k = String(c.nameJa ?? c.name ?? '');
  if (k) byJa.set(k, c);
}

console.log(`deck ${MAIN}  ${deck?.name ?? ''}  cards=${(deck?.cards ?? []).length}`);
console.log('cost\tcount\tkeywords\tnameJa');
const list = (deck?.cards ?? []).slice().sort((a, b) => (a.cost ?? 0) - (b.cost ?? 0));
for (const e of list) {
  const ja = String(e.nameJa ?? e.name ?? '');
  const c = byJa.get(ja);
  const raw = c ? (c.keywords ?? c.keyword ?? c.traits ?? []) : null;
  const kws = [].concat(raw ?? []).map((k) => String(k));
  const shown = c ? (kws.length ? kws.join('/') : '-') : 'CARD-NOT-FOUND';
  console.log(`${e.cost}\t${e.count}\t${shown}\t${ja}`);
}
