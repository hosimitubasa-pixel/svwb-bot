// 一次性只读探针：把卡组 142 里「1 费三张」＋妖精 token 的卡面数据打出来，
// 用于核对「不需要解场就不出妖精 / 打不出连击就不出发芽」这两条口径能不能落地。
import { readFile } from 'node:fs/promises';
import { loadCards } from '../../src/knowledge/cards.js';

const WANT = ['妖精', '古旧天枪', '发芽组员', '大游戏世界', '忧郁少女'];

const res = await loadCards();
const cards = Array.isArray(res) ? res : (res?.cards ?? []);

const deckRaw = await readFile(new URL('../../data/decks/svwb-龟-连击妖-10.json', import.meta.url), 'utf8');
const deck = JSON.parse(deckRaw);
const deckIds = new Set((deck.cards ?? []).map((x) => String(x.id ?? x.cardId ?? x)));
const deckCount = new Map();
for (const x of deck.cards ?? []) {
  const id = String(x.id ?? x.cardId ?? x);
  deckCount.set(id, (deckCount.get(id) ?? 0) + 1);
}

const seen = new Set();
for (const c of cards) {
  const name = String(c?.name ?? '');
  if (!WANT.some((w) => name.includes(w))) continue;
  const id = String(c?.id ?? c?.cardId ?? '');
  if (seen.has(id)) continue;
  seen.add(id);
  const eff = c?.effects ?? {};
  console.log(JSON.stringify({
    id,
    name,
    cost: c?.cost ?? null,
    atk: c?.atk ?? c?.attack ?? null,
    hp: c?.hp ?? c?.health ?? null,
    type: c?.type ?? null,
    rarity: c?.rarity ?? null,
    keywords: c?.keywords ?? c?.keyword ?? null,
    inDeck: deckCount.get(id) ?? 0,
    effects: eff,
    text: String(c?.text ?? c?.desc ?? '').replace(/\s+/g, ' ').slice(0, 200),
  }));
}
console.error(`[cards] 总 ${cards.length}，命中 ${seen.size}；deck 142 共 ${deck.cards?.length ?? 0} 张`);
