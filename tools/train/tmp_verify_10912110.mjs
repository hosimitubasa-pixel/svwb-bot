// 验证 10912110 根延潜伏者的「【连击_3】使其获得【毁灭】」是否真的结算。
//
// 三个断言：
//   1. counter gate 的 max 分支成立/不成立都对（新增能力）
//   2. 连击 2 时拿到的妖精不带【毁灭】，连击 3 时带
//   3. 无论哪种情况，都**只拿 1 张**（两条 op 互斥，不会叠加）
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { gatePasses } from '../../src/core/dynamic.js';
import { applyToHandOps } from '../../src/core/tohand.js';
import { expandEffects } from '../../src/core/effects.js';
import { readFileSync } from 'node:fs';

const ruleset = await loadRuleset();
const cards = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
const card = (Array.isArray(cards) ? cards : cards.cards).find((c) => c.id === '10912110');
if (!card) throw new Error('找不到 10912110');
// 卡库里写的是构建期形状（onPlay.toHand 数组），必须过 expandEffects 才是结算期 op，
// 顺手也就验证了 handKeyword / gate 会不会在这一步被静默丢掉。
const ops = expandEffects(card.effects, {}).filter((o) => o.op === 'toHand');
console.log('op 条数 =', ops.length, '| gates =', ops.map((o) => JSON.stringify(o.gate)));
console.log('handKeyword 搬运 =', JSON.stringify(ops.map((o) => o.handKeyword ?? null)));

let bad = 0;
const eq = (label, got, want) => {
  const ok = got === want;
  if (!ok) bad += 1;
  console.log((ok ? '  OK   ' : '  FAIL ') + label + ' => ' + got + ' (期望 ' + want + ')');
};

// 1. gate 单测
const me = (combo) => ({ counters: { combo } });
eq('max:2 @combo=2', gatePasses({ src: 'counter', key: 'combo', max: 2 }, me(2), null, null, ruleset), true);
eq('max:2 @combo=3', gatePasses({ src: 'counter', key: 'combo', max: 2 }, me(3), null, null, ruleset), false);
eq('min:3 @combo=2', gatePasses({ src: 'counter', key: 'combo', min: 3 }, me(2), null, null, ruleset), false);
eq('min:3 @combo=3', gatePasses({ src: 'counter', key: 'combo', min: 3 }, me(3), null, null, ruleset), true);
// 既有行为不能被改坏：min 仍要生效（老卡全走这条）
eq('min:3 @combo=9 (既有语义)', gatePasses({ src: 'counter', key: 'combo', min: 3 }, me(9), null, null, ruleset), true);
eq('无 min 的 counter gate（原行为=不成立）', gatePasses({ src: 'counter', key: 'combo' }, me(9), null, null, ruleset), false);

// 2/3. 实际结算
for (const combo of [0, 1, 2, 3, 4]) {
  const hand = [];
  const added = applyToHandOps(hand, ops, ruleset, { self: me(combo), selfUnit: null, foe: null });
  const kws = added.map((c) => (Array.isArray(c.keywords) ? c.keywords.slice() : []));
  console.log('  combo=' + combo + ' => 加入 ' + added.length + ' 张, keywords=' + JSON.stringify(kws));
  eq('combo=' + combo + ' 张数', added.length, 1);
  eq('combo=' + combo + ' 带毁灭', kws[0]?.includes('毁灭') ?? false, combo >= 3);
  eq('combo=' + combo + ' 保留突进', kws[0]?.includes('突进') ?? false, true);
  eq('combo=' + combo + ' 手牌张数', hand.length, 1);
}

// 不污染卡库共享数组
const fairy = (Array.isArray(cards) ? cards : cards.cards).find((c) => c.id === '90011110');
console.log('  卡库妖精 keywords =', JSON.stringify(fairy?.keywords));
eq('卡库 90011110 未被污染', (fairy?.keywords ?? []).includes('毁灭'), false);

console.log(bad === 0 ? '\n全部通过' : '\n有 ' + bad + ' 项失败');
process.exit(bad === 0 ? 0 : 1);
