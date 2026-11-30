// 进化目标（⑨）与对手回血（⑩）的现实分布扫描。
// 用途：决定 `evolveTargetW` / `foeHealPivot` 这两个开关在当前卡组池里有没有区分度，
// 以及「回血」这条信号要不要先补数据通道（`effects.heal` 在卡表里根本不存在）。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { effectsOf } from '../../src/core/effects.js';

const lib = loadDecks();
const cards = loadCards();
const byName = new Map();
for (const c of cards.cards ?? []) {
  effectsOf(c);
  if (c?.name && !byName.has(c.name)) byName.set(c.name, c);
}

const DECK_IDS = String(process.argv[2] ?? '142,39,86,81,2,11').split(',').map(Number);

// 「主战者回血」只能从卡面文本判：`effects.heal` 全库为空（提取缺口），
// 而 `onLeaderHeal` 只是监听器、不是回血动作本身。
const HEAL_TEXT = /(主战者|自己).{0,8}(生命值)?回复|回复.{0,6}(主战者|生命值)/;

const info = (card) => {
  const fx = effectsOf(card.id) ?? {};
  const txt = String(card.text ?? card.rawSkillText ?? '');
  return {
    onEvo: !!fx.onEvolve,
    onSuper: !!fx.onSuperEvolve,
    leaderHeal: HEAL_TEXT.test(txt),
    kws: Array.isArray(card.keywords) ? card.keywords : [],
    evoKws: Array.isArray(card.evoKeywords) ? card.evoKeywords : [],
  };
};

for (const d of DECK_IDS) {
  const deck = lib.decks?.[d];
  if (!deck) continue;
  const list = Array.isArray(deck.cards) ? deck.cards : [];
  let copies = 0;
  const agg = { onEvo: 0, onSuper: 0, charge: 0, rush: 0, heal: 0 };
  const evoNames = [];
  const superNames = [];
  const chargeNames = [];
  const healNames = [];
  for (const ent of list) {
    const nm = typeof ent === 'object' ? ent.name : String(ent);
    const n = Number(typeof ent === 'object' ? (ent.count ?? 1) : 1) || 1;
    copies += n;
    const card = byName.get(nm);
    if (!card) continue;
    const f = info(card);
    const allKw = [...f.kws, ...f.evoKws];
    if (f.onEvo) { agg.onEvo += n; evoNames.push(`${nm}x${n}`); }
    if (f.onSuper) { agg.onSuper += n; superNames.push(`${nm}x${n}`); }
    if (allKw.includes('疾驰')) { agg.charge += n; chargeNames.push(`${nm}x${n}`); }
    else if (allKw.includes('突进')) { agg.rush += n; }
    if (f.leaderHeal) { agg.heal += n; healNames.push(`${nm}x${n}`); }
  }
  console.log(`deck ${d} (${deck.name ?? ''}) 总张数=${copies}`);
  console.log(`  进化时效果 onEvolve      : ${agg.onEvo} 张  ${evoNames.join(' ')}`);
  console.log(`  超进化时 onSuperEvolve   : ${agg.onSuper} 张  ${superNames.join(' ')}`);
  console.log(`  疾驰(含进化后获得)       : ${agg.charge} 张  ${chargeNames.join(' ')}`);
  console.log(`  突进                     : ${agg.rush} 张`);
  console.log(`  主战者回血(文本判)       : ${agg.heal} 张  ${healNames.join(' ')}`);
  console.log('');
}
