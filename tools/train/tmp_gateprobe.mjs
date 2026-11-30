// 一次性探针：验证 ⑧ 连击门槛兑现项是否真的接上了。
// 期望：need=3 的牌落在 path 的第 1 张 ⇒ 不触发（0 分）；落在第 3 张 ⇒ +comboGateW 分。
import { loadCards } from '../../src/knowledge/cards.js';
import { makeComboNeedOf, comboGateKind } from '../../src/decide/combo-gate.js';
import { makeTeLeaf } from './te-defaults.mjs';

const cards = loadCards();
const needOf = makeComboNeedOf(cards);
const byId = new Map();
for (const c of cards.cards ?? []) byId.set(String(c.id), c);

const HATSUGA = '10911110';   // 发芽组员 1费 need>=3
const RYOKUFU = '10712110';   // 绿风细剑师 2费 need>=3
const ORANGE = '10913310';    // 绯岸橙醉（handActive 减费，非加值门槛）

console.log('needOf 发芽组员 =', needOf(HATSUGA));
console.log('needOf 绿风细剑师 =', needOf(RYOKUFU));
console.log('needOf 橙醉 =', needOf(ORANGE), '| kind =', comboGateKind(byId.get(ORANGE)));
console.log('needOf 优雅的虫风花(应 null) =', needOf('10513310'));
console.log('needOf 安纳提玛(应 null) =', needOf('10714110'));

const base = () => 0;
const mk = (w) => makeTeLeaf(base, { comboGateW: w, comboNeedOf: needOf });
const te8 = mk(8);
console.log('cfg.comboGateW =', te8.cfg.comboGateW, '| typeof comboNeedOf =', typeof te8.cfg.comboNeedOf);

const P = (cardId) => ({ type: 'PLAY_CARD', cardId });
const path1 = [P(HATSUGA)];
const path3 = [P('1011'), P('1012'), P(HATSUGA)];
// 只数 PLAY_CARD 序号；非出牌动作应被忽略
const pathMix = [{ type: 'ATTACK' }, P('1011'), { type: 'EVOLVE' }, P('1012'), P(HATSUGA)];

console.log('第1张就打门槛牌 → v =', te8.valueFn({}, path1), '(应 0 = 未触发)');
console.log('第3张才打门槛牌 → v =', te8.valueFn({}, path3), '(应 8 = 触发奖励)');
console.log('混入攻击/进化 → v =', te8.valueFn({}, pathMix), '(应 8，序号只数 PLAY_CARD)');
console.log('无 path（旧调用方式）→ v =', te8.valueFn({}), '(应 0，向后兼容)');
console.log('权重 0 → v =', mk(0).valueFn({}, path3), '(应 0，默认口径不变)');
const one = mk(8).valueFn({}, path1);
const three = mk(8).valueFn({}, path3);
console.log('\n结论：', (one === 0 && three === 8 && mk(0).valueFn({}, path3) === 0)
  ? '✅ ⑧ 项接通且默认关闭'
  : '❌ 未接通');
