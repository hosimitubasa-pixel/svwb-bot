// 扫描全库：哪些卡的打出声明里有「玩家指定目标」词（enemyFollowerChosen /
// selfFollowerChosen / boardCardChosen），以及卡面是否真的是强制指定。
// 目的：确认 legality 新守卫（无合法目标 ⇒ 不可打出）不会误杀「可选目标」的卡。
import fs from 'node:fs';
import { rememberEffects, effectsOf } from '../../src/core/effects.js';

const cards = JSON.parse(fs.readFileSync('data/cards/sv-cards.json', 'utf8'));
rememberEffects(cards);

const CHOSEN_FIELDS = ['damage', 'destroy', 'vanish', 'buff', 'grant', 'grantDeathSummon', 'transform', 'setHealth'];
const CHOSEN_TO = new Set(['enemyFollowerChosen', 'selfFollowerChosen', 'boardCardChosen']);

function zonesOfDecl(decl, out) {
  if (!decl || typeof decl !== 'object') return out;
  for (const f of CHOSEN_FIELDS) {
    for (const d of [].concat(decl[f] ?? [])) {
      if (CHOSEN_TO.has(d?.to)) out.push(`${f}:${d.to}`);
    }
  }
  return out;
}

const rows = [];
for (const c of cards) {
  const eff = effectsOf({ cardId: String(c.id) }) ?? c.effects ?? {};
  const hits = [];
  zonesOfDecl(eff?.onPlay, hits);
  zonesOfDecl(eff?.enhance?.onPlay, hits);
  for (const m of [].concat(eff?.onPlay?.modes ?? [])) zonesOfDecl(m, hits);
  if (hits.length === 0) continue;
  rows.push({ id: String(c.id), name: c.name, type: c.type, cost: c.cost, hits, text: (c.text ?? '').replace(/\n/g, ' / ') });
}

console.log(`共 ${rows.length} 张卡在打出时要求玩家指定目标\n`);
for (const r of rows) {
  const soft = /若有|如果可以|最多选择|选择最多|可以选择/.test(r.text) ? '  ⚠可能有可选语义' : '';
  console.log(`${r.id} ${r.name} ${r.cost}费 ${r.type} [${[...new Set(r.hits)].join(',')}]${soft}`);
  console.log(`     ${r.text}`);
}
