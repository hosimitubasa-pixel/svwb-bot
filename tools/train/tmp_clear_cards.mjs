// 只读探针 1/2：把本套牌每张卡在各阶段展开后的 op 打出来，
// 用来看清「解场」到底长什么样（op.what / target / amount），据此定判据。
//   node tools/train/tmp_clear_cards.mjs [deckIndex=63]
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { effectsFor, expandEffects } from '../../src/core/effects.js';

const PHASES = ['onPlay', 'onEvolve', 'onSuperEvolve', 'onActivate', 'onAllyActivate', 'onDeath', 'onLastWords', 'onSpellCast', 'onTurnStart'];

const lib = loadDecks();
const cards = loadCards();
const idx = Number(process.argv[2] ?? 63);
const deck = lib.decks[idx];
const NAME = new Map((cards.cards ?? []).map((c) => [Number(c.id ?? c.cardId), c.name ?? String(c.id)]));
const COST = new Map((cards.cards ?? []).map((c) => [Number(c.id ?? c.cardId), Number(c.cost ?? c.playCost ?? 0)]));

const lines = [];
lines.push(`deck ${idx} ${deck.name ?? deck.id} 共 ${deck.decklist.length} 种卡`);
for (const entry of deck.decklist) {
  const id = entry.id ?? entry.cardId;
  const fx = effectsFor(id);
  lines.push('');
  lines.push(`${id} ${NAME.get(Number(id)) ?? entry.name ?? '?'} ×${entry.count} cost=${COST.get(Number(id)) ?? '?'} effects=${fx ? 'yes' : 'NO'}`);
  if (!fx) continue;
  for (const phase of PHASES) {
    let ops;
    try {
      ops = expandEffects(fx, { phase }) ?? [];
    } catch (e) {
      lines.push(`  ${phase}: ERR ${e.message}`);
      continue;
    }
    if (!ops.length) continue;
    for (const op of ops) {
      lines.push(`  ${phase}: ${JSON.stringify(op)}`);
    }
  }
}
console.log(lines.join('\n'));
