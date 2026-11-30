// 探针：琪可（10833110）进化时的「玛纳利亚·法术 费用-1」是否真的落到手牌实体上。
//
// 手工复现两条链路：入场曲加 2 张玛纳利亚魔弹（90031310）→ 进化时 handCost -1，
// 然后看手里那张魔弹的 cost 有没有变成 0。
import fs from 'node:fs';
const imp = (p) => import(new URL(p, import.meta.url).href);

const { rememberEffects, effectsFor, expandEffects, evolutionPhases, cardMetaOf } = await imp(
  '../../src/core/effects.js',
);
const { applyToHandOps } = await imp('../../src/core/tohand.js');
const { applyDamageOps } = await imp('../../src/core/damage.js');

const raw = JSON.parse(fs.readFileSync('data/cards/sv-cards.json', 'utf8'));
const list = Array.isArray(raw) ? raw : (raw.cards ?? []);
rememberEffects(list);
console.log('cards =', list.length);
console.log('meta(90031310) =', JSON.stringify(cardMetaOf('90031310')));

const ruleset = {
  raw: { hand: { max: 9 } },
  typeById: new Map([
    [1, 'follower'],
    [2, 'amulet'],
    [3, 'amulet'],
    [4, 'spell'],
  ]),
};

const hand = [];
const self = { resource: 5, hand, board: [], hp: 20 };
const foe = { board: [], hand: [], hp: 20 };

const fx = effectsFor('10833110');
// 1) 入场曲：加 2 张魔弹
const onPlay = expandEffects(fx, { phase: 'onPlay' });
const added = applyToHandOps(hand, onPlay, ruleset, { self, selfUnit: {}, foe });
console.log('after onPlay hand =', hand.length, 'added =', added.length);
for (const c of hand) console.log('   ', c.cardId, c.name, 'cost=' + c.cost, 'tribe=' + JSON.stringify(c.tribe));

// 2) 进化：handCost -1
for (const phase of evolutionPhases(fx, 'super')) {
  const ops = expandEffects(fx, { phase });
  applyDamageOps(self, foe, ops, { cardId: '10833110', name: '琪可' }, ruleset, {});
  const hc = ops.filter((o) => o.op === 'handCost').length;
  console.log(`[${phase}] ops=${ops.length} handCost=${hc}`);
}
for (const c of hand) {
  console.log('AFTER', c.cardId, c.name, 'cost=' + c.cost, 'tempBase=' + c.tempCostBase);
}
