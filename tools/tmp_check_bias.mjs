// 一次性校验：新增三条动作层修正的结构判据是否真能命中目标卡。
import fs from 'node:fs';
import { effectsOf } from '../src/core/effects.js';

const cards = JSON.parse(fs.readFileSync('data/cards/sv-cards.json', 'utf8'));
const list = Array.isArray(cards) ? cards : (cards.cards ?? []);
const byId = new Map();
for (const c of list) if (c && c.cardId != null) byId.set(String(c.cardId), c);

function probe(id) {
  const meta = byId.get(String(id));
  const fx = effectsOf({ cardId: String(id) });
  const sup = fx?.onSuperEvolve ?? null;
  const draw = fx?.onPlay?.draw ?? null;
  const comboDraw = Array.isArray(draw)
    && draw.some((d) => d && d.countSpec && String(d.countSpec.counter ?? '') === 'combo');
  console.log(`--- ${id}  ${meta?.nameJa ?? '?'}  cost=${meta?.cost ?? meta?.costBase ?? '?'}`);
  console.log(`    onSuperEvolve = ${JSON.stringify(sup)}`);
  console.log(`    comboDraw     = ${comboDraw}`);
  return { id, name: meta?.nameJa ?? '', hasSup: !!(sup && (sup.emblemGain ?? []).length), comboDraw };
}

const ids = process.argv.slice(2);
for (const id of ids) probe(id);

// 全卡库扫：哪些卡超进化给纹章（emblemSuperEvoBias 的作用域）
const supCards = [];
for (const c of list) {
  if (!c || c.cardId == null) continue;
  const fx = c.effects ?? effectsOf(String(c.cardId));
  const g = fx?.onSuperEvolve?.emblemGain;
  if (Array.isArray(g) && g.length) supCards.push(`${c.cardId} ${c.nameJa} -> ${g.map((x) => x?.name ?? '?').join(',')}`);
}
console.log(`\n[emblem-on-super-evolve] ${supCards.length} cards`);
for (const s of supCards) console.log('  ' + s);

// 全卡库扫：哪些卡的 draw 用 combo 计数（comboDrawWaitPenalty 的作用域）
const comboDraws = [];
for (const c of list) {
  if (!c || c.cardId == null) continue;
  const fx = c.effects ?? effectsOf(String(c.cardId));
  const d = fx?.onPlay?.draw;
  if (Array.isArray(d) && d.some((x) => x && x.countSpec && String(x.countSpec.counter ?? '') === 'combo')) {
    comboDraws.push(`${c.cardId} ${c.nameJa} cost=${c.cost ?? '?'}`);
  }
}
console.log(`\n[combo-count-draw] ${comboDraws.length} cards`);
for (const s of comboDraws) console.log('  ' + s);
