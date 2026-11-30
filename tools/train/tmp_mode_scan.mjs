// 统计影响面：卡库里有【模式】分支、且分支内 op 带门槛的卡有多少张。
import { loadCards } from '../../src/knowledge/cards.js';
import { rememberEffects, effectsOf } from '../../src/core/effects.js';

const lib = await loadCards();
rememberEffects(lib);
let modeCards = 0;
let gated = 0;
const names = [];
for (const c of lib.cards ?? []) {
  const modes = effectsOf(c)?.onPlay?.modes;
  if (!Array.isArray(modes) || modes.length < 2) continue;
  modeCards += 1;
  const hasGate = modes.some((m) => m && typeof m === 'object'
    && Object.values(m).some((v) => Array.isArray(v)
      && v.some((op) => op && typeof op === 'object' && op.gate)));
  if (hasGate) {
    gated += 1;
    names.push(`${c.cardId} ${c.name} (${c.cls ?? '?'} ${c.cost}费)`);
  }
}
console.log(`有【模式】分支的卡 = ${modeCards}；其中分支带门槛 = ${gated}`);
for (const n of names.slice(0, 40)) console.log('  ' + n);
