// 找一张「只回血、没别的即时收益」的低费法术，用来复现「满血刷空气」。
// 判据：type==='spell'、cost<=4、onPlay 只有 heal/restore 一类、没有任何伤害/抽牌/召唤。
import { loadCards } from '../../src/knowledge/cards.js';

const lib = await loadCards();
const HEAL_KEYS = new Set(['heal', 'restore', 'leaderHeal']);
const BAD_KEYS = new Set(['damage', 'draw', 'summon', 'destroy', 'vanish', 'buff', 'grant', 'earthSigil', 'bury', 'addToHand']);

const out = [];
for (const c of lib.cards) {
  if (c?.type !== 'spell') continue;
  const cost = Number(c.cost ?? 0);
  if (!(cost <= 4)) continue;
  const ef = c.effects ?? c;
  const op = ef?.onPlay;
  if (!op || typeof op !== 'object') continue;
  const keys = Object.keys(op);
  if (keys.length === 0) continue;
  if (!keys.some((k) => HEAL_KEYS.has(k))) continue;
  if (keys.some((k) => BAD_KEYS.has(k))) continue;
  out.push({ id: String(c.id), name: c.name, cost, cls: c.cls, keys: keys.join('+') });
}
out.sort((a, b) => a.cost - b.cost);
console.log(`匹配 ${out.length} 张（只回血、无其它即时收益）`);
for (const r of out.slice(0, 25)) console.log(`${r.id} ${r.cost}费 ${r.cls} ${r.name}  [${r.keys}]`);
