// A7 叶值加法层（src/decide/te-leaf.js）的**方向性**单测。
//
// 只回答两个问题：
//   1. 场面威胁度（unitThreat / boardThreat）是否按用户口径排序：
//      「在场会有效果的（鹿王）」「超进化」「其它优先解高攻」「1 攻杂鱼可以留」。
//   2. 四项叶值修正各自把叶值推向用户要的方向，且不误伤不该罚的情形。
// 不是胜率实验（那是 bench 的事），所以用合成局面，不跑引擎。
import {
  buildTeLeaf,
  boardThreat,
  unitThreat,
  hasPersistentEffect,
  persistentKinds,
  deerEotPool,
  projectEotFoeHealth,
  projectedFoeAtk,
  THREAT_DEFAULTS,
} from '../../src/decide/te-leaf.js';
import { opponentSwing } from '../../src/decide/search.js';
import { actionKey as teActionKey, equivActionKey, enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { applyDamageOps } from '../../src/core/damage.js';
import { unitGrantsFor } from '../../src/core/dynamic.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadEmblems } from '../../src/knowledge/emblems.js';
import { rememberEffects } from '../../src/core/effects.js';
import { applyActionLocally, canHitLeader, enumerateActions } from '../../src/core/legality.js';
import { evolveTargetQuality } from '../../src/decide/evolve-target.js';
import { phiVector, PHI_VECTOR_NAMES } from '../../src/decide/phi-vector.js';
import { teProfileForDeck, makeTeLeaf } from './te-defaults.mjs';

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) pass += 1;
  else fail += 1;
  console.log(`${cond ? '✓' : '✗'} ${name}${extra ? `  ${extra}` : ''}`);
};
const eq = (name, got, want, note = '') =>
  ok(name, Math.abs(got - want) < 1e-9, `= ${got}${note ? `  ${note}` : ''}`);
const lt = (name, a, b, note = '') =>
  ok(name, a < b, `${a} < ${b}${note ? `  ${note}` : ''}`);
const gt = (name, a, b, note = '') =>
  ok(name, a > b, `${a} > ${b}${note ? `  ${note}` : ''}`);

/** 合成随从。`fx` 直接挂在 unit.effects 上（effectsOf 优先用自带 effects，不查卡表）。 */
const u = (attack, health, extra = {}) => ({
  attack, health, maxHealth: health, grants: [], tempGrants: [], keywords: [], ...extra,
});
/** 鹿王式：回合末产出的持续效果。 */
const withTurnEnd = (attack, health, extra = {}) =>
  u(attack, health, { effects: { onTurnEnd: { damage: [{ to: 'enemyFollowerAll' }] } }, ...extra });
/** 攻击时生效。 */
const withAttack = (attack, health, extra = {}) =>
  u(attack, health, { effects: { onAttack: { damage: [{ to: 'enemyLeader', amount: 1 }] } }, ...extra });
/** 谢幕曲。 */
const withLastWords = (attack, health, extra = {}) =>
  u(attack, health, { effects: { lastWords: { draw: 1 } }, ...extra });

/** 合成终局面：敌场、我方手牌数、我方牌库数、敌方主战者血量、本回合连击数（= 打出张数）。 */
const st = ({
  foeBoard = [], meBoard = [], hand = 0, deck = undefined, foeHp = 20, meHp = 20, combo = 0,
  turn = 3, evolvedThisTurn = false, emblems = [], extraPpUses = 0,
} = {}) => ({
  turn,
  me: {
    health: meHp,
    hand: Array.from({ length: hand }, (_, i) => ({ id: 1000 + i })),
    board: meBoard,
    resource: 0,
    counters: { combo },
    evolvedThisTurn,
    emblems: emblems.map((n) => ({ name: n })),
    ...(extraPpUses ? { extraPp: { uses: extraPpUses } } : {}),
    ...(deck === undefined ? {} : { deckCount: deck }),
  },
  opponent: { health: foeHp, board: foeBoard, hand: [], resource: 0 },
});

const BASE = 10; // 假定 baseFn 恒返回 10，只看增量
const base = () => BASE;
const noRoot = { bigCount: () => 0, hand: () => 0, foeHp: () => 20 };

console.log('=== 阈值参数（默认值就是 bench 默认）===');
{
  eq('persistMul', THREAT_DEFAULTS.persistMul, 3);
  eq('attackMul', THREAT_DEFAULTS.attackMul, 1.5);
  eq('lastWordsMul', THREAT_DEFAULTS.lastWordsMul, 1.2);
  eq('superMul', THREAT_DEFAULTS.superMul, 1.5);
  eq('scaryMul', THREAT_DEFAULTS.scaryMul, 1.5);
  eq('trashMul', THREAT_DEFAULTS.trashMul, 0.35);
  eq('minThreat（≈4/4）', THREAT_DEFAULTS.minThreat, 6);
}

console.log('\n=== 「在场会有效果的」：时点识别 ===');
{
  ok('鹿王式 onTurnEnd 被认出', persistentKinds(withTurnEnd(5, 5)) === 'onTurnEnd');
  ok('攻击时被认出', persistentKinds(withAttack(5, 5)) === 'onAttack');
  ok('谢幕曲被认出', persistentKinds(withLastWords(5, 5)) === 'lastWords');
  ok('白板没有持续效果', persistentKinds(u(5, 5)) === '');
  ok('hasPersistentEffect(鹿王式)', hasPersistentEffect(withTurnEnd(5, 5)) === true);
  ok('hasPersistentEffect(白板) = false', hasPersistentEffect(u(5, 5)) === false);
  // 被沉默的单位：卡面效果一律不发动，威胁度不能还按鹿王算。
  ok('被沉默的鹿王式不再算持续效果',
    hasPersistentEffect(withTurnEnd(5, 5, { silenced: true })) === false);
}

console.log('\n=== 威胁度排序 ===');
{
  const t88 = unitThreat(u(8, 8));
  const t55 = unitThreat(u(5, 5));
  const t44 = unitThreat(u(4, 4));
  const t22 = unitThreat(u(2, 2));
  const t11 = unitThreat(u(1, 1));
  console.log(`   · 8/8 ${t88}　5/5 ${t55}　4/4 ${t44}　2/2 ${t22}　1/1 ${t11}`);
  gt('8/8 > 5/5', t88, t55);
  gt('5/5 > 4/4', t55, t44);
  gt('4/4 > 2/2', t44, t22);
  gt('2/2 > 1/1（杂鱼也按体型排）', t22, t11);
  // 8/8 = 8 + 0.5×8 = 12，再 + 高攻加码 (8−5)×1 = 3 ⇒ 15
  eq('8/8 = atk + 0.5hp + 高攻加码 = 15', t88, 15);
  eq('4/4 = atk + 0.5hp = 6', t44, 6);
  eq('已死单位威胁 = 0', unitThreat(u(8, 0)), 0);
}

console.log('\n=== 「在场会有效果的」（鹿王）优先级最高 ===');
{
  const deer = unitThreat(withTurnEnd(5, 5));
  const plain55 = unitThreat(u(5, 5));
  const plain66 = unitThreat(u(6, 6));
  console.log(`   · 鹿王式 5/5 ${deer}　白板 5/5 ${plain55}　白板 6/6 ${plain66}`);
  eq('鹿王式 5/5 = 7.5 × 3 = 22.5', deer, 22.5);
  gt('鹿王式 5/5 > 白板 8/8（体型更小但威胁更高）', deer, unitThreat(u(8, 8)));
  gt('鹿王式 5/5 > 白板 6/6', deer, plain66);
  eq('白板 5/5 不打折也不加码', plain55, 7.5);
  // 三档时点：回合末 > 攻击时 > 谢幕曲 > 白板
  const att = unitThreat(withAttack(5, 5));
  const lw = unitThreat(withLastWords(5, 5));
  gt('回合末 > 攻击时', deer, att);
  gt('攻击时 > 谢幕曲', att, lw);
  gt('谢幕曲 > 白板', lw, plain55);
  console.log(`   · 攻击时 ${att}　谢幕曲 ${lw}`);
}

console.log('\n=== 「其它优先解高攻」 ===');
{
  const t84 = unitThreat(u(8, 4));
  const t48 = unitThreat(u(4, 8));
  console.log(`   · 8/4 ${t84}　4/8 ${t48}`);
  gt('同血量总和时，高攻打头（8/4 > 4/8）', t84, t48);
  const t70 = unitThreat(u(7, 7));
  const t0077 = unitThreat(u(7, 7, { superEvolved: true }));
  gt('7/7 超进化 > 7/7 白板', t0077, t70);
  eq('7/7 白板 = 10.5 + 2 = 12.5', t70, 12.5);
  // 乘数作用在「atk + 0.5hp」上，高攻加码是加性尾巴 ⇒ 10.5×1.5 + 2 = 17.75
  eq('7/7 超进化 = 10.5 × 1.5 + 2', t0077, 17.75);
}

console.log('\n=== 威胁异能 / 杂鱼折扣 ===');
{
  const rush = unitThreat(u(4, 4, { keywords: ['疾驰'] }));
  eq('疾驰 4/4 = 6 × 1.5', rush, 9);
  gt('疾驰 4/4 > 白板 4/4', rush, unitThreat(u(4, 4)));
  const ward11 = unitThreat(u(1, 1, { keywords: ['守护'] }));
  gt('带守护的 1/1 不按杂鱼打折', ward11, unitThreat(u(1, 1)));
  console.log(`   · 守护 1/1 ${ward11}　白板 1/1 ${unitThreat(u(1, 1))}`);
  // 「1 攻杂鱼可以适当留」⇒ 达不到门槛，干脆不进解场罚分。
  eq('1/1 不算威胁（低于门槛）', boardThreat([u(1, 1)]).count, 0);
  eq('1/1 威胁总量 = 0', boardThreat([u(1, 1)]).total, 0);
  eq('2/2 也不算威胁', boardThreat([u(2, 2)]).count, 0);
  eq('4/4 刚好达标', boardThreat([u(4, 4)]).count, 1);
}

console.log('\n=== 免伤 + 免破坏：本回合解不掉的要打折 ===');
{
  const both = u(8, 8, { grants: ['immuneDamage', 'immuneDestroy'] });
  console.log(`   · 免疫双标记 8/8 ${unitThreat(both)}（白板 ${unitThreat(u(8, 8))}）`);
  lt('双免疫 8/8 威胁远低于白板 8/8', unitThreat(both), unitThreat(u(8, 8)));
  // 惩罚倍率调得更狠时应该彻底掉出门槛（否则「解不掉还罚」就成了逼 A7 白交牌）。
  eq('immuneMul=0.1 ⇒ 掉出门槛不罚', boardThreat([both], { immuneMul: 0.1 }).count, 0);
  // 只免疫伤害（能被破坏）按正常威胁算。
  const dmgOnly = u(8, 8, { tempGrants: ['immuneDamage'] });
  eq('只有免伤 ⇒ 仍算威胁', boardThreat([dmgOnly]).count, 1);
}

console.log('\n=== boardThreat 汇总口径 ===');
{
  const board = [u(8, 8), u(1, 1), withTurnEnd(5, 5), u(4, 4)];
  const t = boardThreat(board);
  eq('达标个数 = 3（1/1 被门槛剔掉）', t.count, 3);
  eq('威胁总量 = 15 + 22.5 + 6', Math.round(t.total * 10) / 10, 43.5);
  eq('明细仍含全部存活单位', t.units.length, 4);
  ok('明细按威胁降序', t.units.every((x, i, a) => i === 0 || a[i - 1].threat >= x.threat),
    t.units.map((x) => Math.round(x.threat * 10) / 10).join(' > '));
  eq('死单位不计入明细', boardThreat([u(8, 0), u(4, 4)]).units.length, 1);
}

console.log('\n=== ① 解场：解不掉威胁单位才罚，杂鱼不罚 ===');
{
  const f = buildTeLeaf(base, { bigLeftW: 1, root: { ...noRoot, bigCount: () => 1 } });
  const bigLeft = f(st({ foeBoard: [u(8, 8)] }));
  const smallLeft = f(st({ foeBoard: [u(1, 1)] }));
  const cleared = f(st({ foeBoard: [] }));
  eq('剩 8/8 ⇒ 罚 15', bigLeft, BASE - 15);
  eq('剩 1/1 杂鱼 = 全清', smallLeft, cleared, '（1 攻杂鱼可以留）');
  lt('剩 8/8 < 剩 1/1', bigLeft, smallLeft);
  // 鹿王式在场罚得比同体型白板更重——这就是「按场面威胁度排」。
  const deerLeft = f(st({ foeBoard: [withTurnEnd(5, 5)] }));
  const plainLeft = f(st({ foeBoard: [u(5, 5)] }));
  lt('留鹿王式 5/5 比留白板 5/5 更痛', deerLeft, plainLeft, `（${deerLeft} vs ${plainLeft}）`);
  // 多个单位按威胁「总和」罚，不是按个数：12 的两只 4/4 比一只 15 的 8/8 轻。
  const two = f(st({ foeBoard: [u(4, 4), u(4, 4)] }));
  const one = f(st({ foeBoard: [u(8, 8)] }));
  gt('两个 4/4（共 12）比一个 8/8（15）轻', two, one, `（${two} vs ${one}）`);
}

console.log('\n=== ①-b 解场：解一半更要罚 ===');
{
  const root2 = { ...noRoot, bigCount: () => 2 };
  const f = buildTeLeaf(base, { halfClearW: 20, root: root2 });
  const half = f(st({ foeBoard: [u(6, 6)] }));          // 起点 2 个，还剩 1 个 ⇒ 解一半
  const none = f(st({ foeBoard: [u(6, 6), u(6, 6)] })); // 一个没清 ⇒ 不追加
  const all = f(st({ foeBoard: [] }));                  // 全清 ⇒ 不追加
  eq('解一半（2→1）追加罚 20', half, BASE - 20);
  eq('一个没清（2→2）不追加', none, BASE);
  eq('全清（2→0）不追加', all, BASE);
  lt('解一半 < 一个没清', half, none, '（半途罚得比没动手更重）');
  const f1 = buildTeLeaf(base, { halfClearW: 20, root: { ...noRoot, bigCount: () => 1 } });
  eq('起点 1 个没动（1→1）= 不追加', f1(st({ foeBoard: [u(6, 6)] })), BASE);
}

console.log('\n=== ② 斩杀：本回合直伤 + 压进斩杀线 ===');
{
  const root = { ...noRoot, foeHp: () => 12 };
  const f = buildTeLeaf(base, { faceW: 2, nearLethalBonus: 50, nearLethalHp: 8, root });
  eq('打掉 6 点 + 进斩杀线（≤8）', f(st({ foeHp: 6 })), BASE + 12 + 50);
  eq('没打血', f(st({ foeHp: 12 })), BASE);
  eq('掉 3 血但没进斩杀线', f(st({ foeHp: 9 })), BASE + 6);
  const f6 = buildTeLeaf(base, { nearLethalBonus: 50, nearLethalHp: 8, root: { ...noRoot, foeHp: () => 6 } });
  eq('起点就 6 血、没再掉 ⇒ 不白拿斩杀奖', f6(st({ foeHp: 6 })), BASE);
  const fKill = buildTeLeaf(() => 1000, { faceW: 2, nearLethalBonus: 50, nearLethalHp: 8, root });
  eq('打死（baseFn=±1000 硬夹）不受任何修正', fKill(st({ foeHp: 0 })), 1000);
}

console.log('\n=== ③ 过牌：手牌饱和（≥lowHand）时每张摸牌是**罚分** ===');
{
  // 2026-11-26 符号反转：原来这一档是「手牌够多时摸牌也给 1 分安慰奖」，导致 A7 在手牌
  // 7 张时照打「优雅的虫风花 10513310」（3 费抽 combo 张）。用户口径：手牌 5 张以上就不用。
  const f = buildTeLeaf(base, { drawW: 5, root: { ...noRoot, hand: () => 3 } });
  eq('3 → 5（摸 2 张、手牌已饱和）⇒ 罚 10', f(st({ hand: 5 })), BASE - 10);
  eq('3 → 3（没过牌）不罚', f(st({ hand: 3 })), BASE);
  eq('3 → 1（把牌打光了）不罚也不加', f(st({ hand: 1 })), BASE, '（罚「打牌」等于罚开发，方向错）');
}

console.log('\n=== ④ 超进化保值：已超进化 + 带持续效果的我方单位 ===');
{
  const f = buildTeLeaf(base, { superEffW: 3, root: noRoot });
  const deerSuper = withTurnEnd(7, 7, { superEvolved: true });
  const gain = f(st({ meBoard: [deerSuper] }));
  eq('超进化鹿王式还在场 ⇒ 加 3', gain, BASE + 3);
  eq('超进化的白板不加', f(st({ meBoard: [u(7, 7, { superEvolved: true })] })), BASE);
  eq('没超进化的鹿王式不加', f(st({ meBoard: [withTurnEnd(5, 5)] })), BASE);
  eq('两个都能加（线性）', f(st({ meBoard: [deerSuper, withAttack(7, 7, { superEvolved: true })] })), BASE + 6);
  eq('已死的不算', f(st({ meBoard: [withTurnEnd(7, 0, { superEvolved: true })] })), BASE);
}

console.log('\n=== ⑤ 过牌口径：摸牌数 = 牌库减少量（退路：净手牌差）（神域的物证靠这条）===');
{
  const root = { ...noRoot, hand: () => 4, me: { deckCount: () => 4 } };
  const f = buildTeLeaf(base, { drawW: 5, root });
  eq('出 2 张又摸 2 张（牌库 4→2、手牌 4→4）也算摸牌 2 张', f(st({ hand: 4, combo: 2, deck: 2 })), BASE - 10);
  eq('一张没出、牌库 4→4 ⇒ 没过牌', f(st({ hand: 4, combo: 0, deck: 4 })), BASE);
  eq('出 3 张摸 1 张（牌库 4→3）⇒ 摸牌数 1', f(st({ hand: 2, combo: 3, deck: 3 })), BASE - 5);
  eq('只出牌不摸牌（手牌 4→2、牌库 4→4）⇒ 不罚', f(st({ hand: 2, combo: 2, deck: 4 })), BASE);
  eq('没有牌库字段时退回净手牌差（4→5 ⇒ 摸 1 张）', f(st({ hand: 5, combo: 1 })), BASE - 5);
}

console.log('\n=== ⑥ 手牌 < lowHand 时过牌加权（「手牌小于 5 就要过牌」）===');
{
  const lowRoot = { ...noRoot, hand: () => 4, me: { deckCount: () => 4 } };
  const fLow = buildTeLeaf(base, { drawW: 1, drawLowW: 4, lowHand: 5, root: lowRoot });
  eq('回合末手牌 4（<5）+ 摸 1 张 ⇒ 4 分', fLow(st({ hand: 4, combo: 1, deck: 3 })), BASE + 4);
  eq('手牌 4 → 5（正好补满低手牌阈值）⇒ 仍按 lowTier 奖 4 分（不反转成罚分）', fLow(st({ hand: 5, combo: 0, deck: 3 })), BASE + 4);
  eq('手牌 4 → 7（摸 3 张，第 1 张补满到 5 奖 4，超出 2 张罚 2）', fLow(st({ hand: 7, combo: 0, deck: 1 })), BASE + 4 - 2);
  const highRoot = { ...noRoot, hand: () => 6, me: { deckCount: () => 6 } };
  const fHigh = buildTeLeaf(base, { drawW: 1, drawLowW: 4, lowHand: 5, root: highRoot });
  eq('手牌够（6→7，牌库 6→5）⇒ 罚 1 分', fHigh(st({ hand: 7, deck: 5 })), BASE - 1);
  eq('手牌够但只是衍生弹药（6→7，牌库 6→6 未减少）⇒ 不罚', fHigh(st({ hand: 7, deck: 6 })), BASE);
  const fNoLow = buildTeLeaf(base, { drawW: 1, root: lowRoot });
  eq('drawLowW=0 ⇒ 一律按 drawW 罚分', fNoLow(st({ hand: 4, combo: 1, deck: 3 })), BASE - 1);
}

console.log('\n=== ⑫ 回归：回合中重搜 gateFire + 安娜+1连击 + cheapNoClear 看起点威胁 ===');
{
  const needOf = (id) => (String(id) === '10913110' ? 3 : null);
  const bonusOf = (id) => (String(id) === '10714110' ? 1 : 0);
  // 回合第 3 步（root.combo=2）单步打出枝叶大姐大（need=3，抽 2）
  const fMid = buildTeLeaf(base, {
    comboGateW: 18,
    drawW: 6,
    engineDrawExempt: 1,
    comboNeedOf: needOf,
    comboBonusOf: bonusOf,
    root: { ...noRoot, hand: () => 6, combo: () => 2, me: { deckCount: () => 20 } },
  });
  eq('回合中重搜（root.combo=2）单步打枝叶大姐大仍触发 gateFire + 抽牌豁免',
    fMid(st({ hand: 7, combo: 3, deck: 18 }), [{ type: 'PLAY_CARD', cardId: '10913110' }]),
    BASE + 18);
  // 安娜提玛（+1 连击）→ 枝叶大姐大（第 2 张牌但连击=3）
  const fAna = buildTeLeaf(base, {
    comboGateW: 18,
    drawW: 6,
    engineDrawExempt: 1,
    comboNeedOf: needOf,
    comboBonusOf: bonusOf,
    root: { ...noRoot, hand: () => 6, combo: () => 0, me: { deckCount: () => 20 } },
  });
  eq('安娜提玛(+1连击) 后紧跟枝叶大姐大触发 gateFire',
    fAna(st({ hand: 6, combo: 3, deck: 18 }), [
      { type: 'PLAY_CARD', cardId: '10714110' },
      { type: 'PLAY_CARD', cardId: '10913110' },
    ]),
    BASE + 18);
  // cheapNoClear：起点敌方有 4/2（topThreat=4 > 2），用妖精解干净（回合末敌空场）不应倒扣 -8
  const fClear = buildTeLeaf(base, {
    cheapNoClearHoldBias: -8,
    cheapNoClearThreatMax: 2,
    cheapNoClearCards: [90011110],
    root: { ...noRoot, foeTopThreat: () => 4 },
  });
  eq('起点敌方有 4/2、用妖精解空场 ⇒ 不倒扣 cheapNoClear',
    fClear(st({ foeBoard: [] }), [{ type: 'PLAY_CARD', cardId: '90011110' }]),
    BASE);
  const fEmpty = buildTeLeaf(base, {
    cheapNoClearHoldBias: -8,
    cheapNoClearThreatMax: 2,
    cheapNoClearCards: [90011110],
    root: { ...noRoot, foeTopThreat: () => 0 },
  });
  eq('起点敌方空场裸交妖精 ⇒ 正常罚 -8',
    fEmpty(st({ foeBoard: [] }), [{ type: 'PLAY_CARD', cardId: '90011110' }]),
    BASE - 8);
}

console.log('\n=== ⑦ 连击：回合末 counters.combo 每点给价 ===');
{
  const f = buildTeLeaf(base, { comboW: 3, root: noRoot });
  eq('连击 4 ⇒ 加 12', f(st({ combo: 4 })), BASE + 12);
  eq('连击 0 ⇒ 不加', f(st({ combo: 0 })), BASE);
  eq('没有 counters 字段也不炸', f({ me: { hand: [], board: [] }, opponent: { health: 20, board: [] } }), BASE);
  const fMix = buildTeLeaf(base, { comboW: 3, faceW: 2, root: { ...noRoot, foeHp: () => 20 } });
  eq('连击奖励与打脸奖励同向（连击 2 + 打 3 血）', fMix(st({ combo: 2, foeHp: 17 })), BASE + 6 + 6);
}

console.log('\n=== ⑧ 突进保值：妖精（1/1 突进）留场就是解场资源 ===');
{
  const f = buildTeLeaf(base, { rushKeepW: 4, root: noRoot });
  const fairy = u(1, 1, { keywords: ['突进'] });
  eq('妖精留场 ⇒ 加 4', f(st({ meBoard: [fairy] })), BASE + 4);
  eq('两个妖精 ⇒ 加 8', f(st({ meBoard: [fairy, u(1, 1, { keywords: ['突进'] })] })), BASE + 8);
  eq('撞死了的妖精不算', f(st({ meBoard: [u(1, 0, { keywords: ['突进'] })] })), BASE);
  eq('2 攻突进不算「小」随从', f(st({ meBoard: [u(2, 2, { keywords: ['突进'] })] })), BASE);
  eq('1 攻但无突进/疾驰 ⇒ 不算', f(st({ meBoard: [u(1, 1)] })), BASE);
  eq('1/1 疾驰同样保值', f(st({ meBoard: [u(1, 1, { keywords: ['疾驰'] })] })), BASE + 4);
  const fMix = buildTeLeaf(base, { rushKeepW: 4, faceW: 2, root: { ...noRoot, foeHp: () => 20 } });
  eq('留妖精（+4）比拿它打 1 点脸（+2）值钱', fMix(st({ meBoard: [fairy], foeHp: 19 })), BASE + 4 + 2);
  lt('…验算：只打脸不保妖精', BASE + 2, BASE + 4, '（少 2 分）');
}

console.log('\n=== ⑨ 进化浪费：花掉进化点却没换来留存收益 ===');
{
  // 用户口径「t4 进化天使，但没有需要解场，浪费一个进化点。t5 同样」。
  // 爱意天使·艾克夏丝 11001110 是 2/2 突进，进化后没持续效果 ⇒ 白扔。
  const root0 = { ...noRoot, emblems: () => 0 };
  const f = buildTeLeaf(base, { evolveWasteW: 5, root: root0 });
  const evoWhite = u(3, 3, { evolved: true });              // 进化过的白板（天使）
  const evoDur = withTurnEnd(7, 7, { evolved: true });      // 进化过的鹿王式（有持续效果）
  eq('进化了、只留下进化白板 ⇒ 罚 5', f(st({ evolvedThisTurn: true, meBoard: [evoWhite] })), BASE - 5);
  eq('没进化 ⇒ 不罚', f(st({ evolvedThisTurn: false, meBoard: [u(2, 2)] })), BASE);
  eq('进化了、留场的是「已进化 + 持续效果」⇒ 不罚', f(st({ evolvedThisTurn: true, meBoard: [evoDur] })), BASE);
  eq('进化了、进化体撞死了 ⇒ 罚 5', f(st({ evolvedThisTurn: true, meBoard: [u(3, 0, { evolved: true })] })), BASE - 5);
  eq('进化了、没进化任何随从（比如只进化主战者效果）⇒ 罚 5', f(st({ evolvedThisTurn: true })), BASE - 5);

  // 纹章是第二条留存证据：安纳提玛 10714110 的 onEvolve.emblemGain。
  const fEm = buildTeLeaf(base, { evolveWasteW: 5, root: root0 });
  eq('进化换来新纹章（0→1）⇒ 不罚', fEm(st({ evolvedThisTurn: true, emblems: ['操量的安纳提玛·达斯特迪兹'] })), BASE);
  const fEm2 = buildTeLeaf(base, { evolveWasteW: 5, root: { ...noRoot, emblems: () => 1 } });
  eq('起点就已有 1 枚纹章、回合末还是 1 枚 ⇒ 仍算浪费', fEm2(st({ evolvedThisTurn: true, emblems: ['x'] })), BASE - 5);

  // 罚分必须显著小于解场收益，否则「为解场而进化」会被误杀。
  const fVs = buildTeLeaf(
    (s) => base(s),
    { evolveWasteW: 5, bigLeftW: 1, halfClearW: 8, minThreat: 6, root: root0 },
  );
  const deer = withTurnEnd(5, 5); // 鹿王 5/5 威胁 22.5
  lt('解掉鹿王（>20 分）远大于浪费进化罚 5', 5, 22, '（顺序正确：该进化时照样进化）');
  const vKill = fVs(st({ evolvedThisTurn: true, meBoard: [evoWhite] }));
  const vKeep = fVs(st({ evolvedThisTurn: true, meBoard: [evoWhite], foeBoard: [deer] }));
  lt('留着鹿王一定比解掉它差，且差距（威胁 22.5）压过进化罚 5', vKeep, vKill, `（差 ${vKill - vKeep}）`);
}

console.log('\n=== ⑩ 纹章：进化安纳提玛的收益落点（永久物，每枚都算）===');
{
  const f = buildTeLeaf(base, { emblemW: 3, root: noRoot });
  eq('1 枚纹章 ⇒ 加 3', f(st({ emblems: ['操量的安纳提玛·达斯特迪兹'] })), BASE + 3);
  eq('2 枚纹章 ⇒ 加 6（线性）', f(st({ emblems: ['a', 'b'] })), BASE + 6);
  eq('没有纹章 ⇒ 不加', f(st({ emblems: [] })), BASE);
  const fExp = buildTeLeaf(base, { emblemW: 3, root: noRoot });
  const sExp = st({ emblems: ['a'] });
  sExp.me.emblems[0].expired = true;
  eq('过期纹章不算', fExp(sExp), BASE);
  ok('没有 emblems 字段也不炸', buildTeLeaf(base, { emblemW: 3, root: noRoot })(
    { me: { hand: [], board: [] }, opponent: { health: 20, board: [] } },
  ) === BASE);
}

console.log('\n=== ⑪ 后手额外 PP 保值（「第二个额外 pp 尽量保留」）===');
{
  // ruleset: extraPp = { side:'second', totalUses:2, refreshAtOwnTurn:6 }
  const cfg = { extraPpKeepW: 3, extraPpTotal: 2, extraPpKeepTurn: 6, root: noRoot };
  const f = buildTeLeaf(base, cfg);
  eq('T4 已用满 2 次 ⇒ 罚 3', f(st({ turn: 4, extraPpUses: 2 })), BASE - 3);
  eq('T4 只用了 1 次 ⇒ 还有 1 次，不罚', f(st({ turn: 4, extraPpUses: 1 })), BASE);
  eq('一次都没用 ⇒ 不罚', f(st({ turn: 4, extraPpUses: 0 })), BASE);
  eq('T8 已过刷新回合（6）⇒ 不再罚', f(st({ turn: 8, extraPpUses: 2 })), BASE);
  eq('T6 正好在保留期内 ⇒ 仍罚', f(st({ turn: 6, extraPpUses: 2 })), BASE - 3);
  const fAll = buildTeLeaf(base, { ...cfg, extraPpKeepTurn: 0 });
  eq('keep-turn=0 ⇒ 全局限用满就罚', fAll(st({ turn: 20, extraPpUses: 2 })), BASE - 3);
  const fT3 = buildTeLeaf(base, { ...cfg, extraPpTotal: 3 });
  eq('total=3 时用满 2 次还不罚', fT3(st({ turn: 4, extraPpUses: 2 })), BASE);
}

console.log('\n=== ⑬ 回归：纹章当回合触发奖 emblemTrigW + 手握安娜保额外 PP extraPpEarlyAnaW ===');
{
  const anaEmb = {
    name: '操量的安纳提玛·达斯特迪兹',
    countdown: 3,
    effects: { onTurnEnd: { buff: [{ to: 'selfDeckFollowerAll', deltaAttack: 1, deltaHealth: 1, gate: { src: 'counter', key: 'combo', min: 3 } }] } },
  };
  const deerEmb = {
    name: '冰界鹿王',
    countdown: 3,
    effects: { onTurnEnd: { toHand: [{ cardId: '90011310', count: 1, gate: { src: 'counter', key: 'combo', min: 3 } }] } },
  };
  const fEmb = buildTeLeaf(base, { emblemW: 10, emblemTrigW: 18, root: noRoot });
  const sCombo2 = { turn: 4, me: { health: 20, hand: [], board: [], counters: { combo: 2 }, emblems: [anaEmb] }, opponent: { health: 20, board: [] } };
  const sCombo3 = { turn: 4, me: { health: 20, hand: [], board: [], counters: { combo: 3 }, emblems: [anaEmb] }, opponent: { health: 20, board: [] } };
  const sBoth3 = { turn: 6, me: { health: 20, hand: [], board: [], counters: { combo: 3 }, emblems: [anaEmb, deerEmb] }, opponent: { health: 20, board: [] } };
  eq('纹章在场但 combo=2 ⇒ 只拿 emblemW=10，不倒罚', fEmb(sCombo2), BASE + 10);
  eq('纹章在场且 combo=3 ⇒ 拿 emblemW(10) + emblemTrigW(18)', fEmb(sCombo3), BASE + 28);
  eq('双纹章在场且 combo=3 ⇒ 拿 2×(10+18)', fEmb(sBoth3), BASE + 56);

  const fPpAna = buildTeLeaf(base, {
    extraPpEarlyW: 6,
    extraPpEarlyAnaW: 12,
    root: { ...noRoot, extraPpUses: () => 0, anaInHand: () => true },
  });
  eq('手握安娜 T1 烧额外 PP ⇒ 罚 6+12=18', fPpAna(st({ turn: 1, extraPpUses: 1 })), BASE - 18);
  eq('手握安娜 T4 正常开额外 PP（4+1）⇒ 不罚', fPpAna(st({ turn: 4, extraPpUses: 1 })), BASE);
  const fPpNoAna = buildTeLeaf(base, {
    extraPpEarlyW: 6,
    extraPpEarlyAnaW: 12,
    root: { ...noRoot, extraPpUses: () => 0, anaInHand: () => false },
  });
  eq('手无安娜 T1 烧额外 PP ⇒ 只罚基础 6', fPpNoAna(st({ turn: 1, extraPpUses: 1 })), BASE - 6);
}

console.log('\n=== ⑭ 回归：曲千代普通进化无疾驰/超进化有疾驰 + 魅禄回PP不超上限 + actionKey modeIndex + 省弹药叶项 ===');
{
  // 1. actionKey 必须区分 modeIndex（虫风花·魅禄 m0/m1/m2 不再撞键）
  const k0 = teActionKey({ type: 'PLAY_CARD', handIndex: 0, cardId: '10514120', modeIndex: 0 });
  const k1 = teActionKey({ type: 'PLAY_CARD', handIndex: 0, cardId: '10514120', modeIndex: 1 });
  const k2 = teActionKey({ type: 'PLAY_CARD', handIndex: 0, cardId: '10514120', modeIndex: 2 });
  ok('turn-ends actionKey 区分 modeIndex 0/1/2', k0 !== k1 && k1 !== k2 && k0 !== k2);

  // 1b. equivActionKey 对同质攻击者/同质敌怪无损合并，但对异质敌怪保持区分
  const eqSt = {
    me: { board: [u(1, 1, { cardId: '90011110', canAttack: true }), u(1, 1, { cardId: '90011110', canAttack: true })] },
    opponent: { board: [u(1, 1, { cardId: '90021110' }), u(1, 1, { cardId: '90021110' }), u(2, 2, { cardId: '90021120' })] },
  };
  ok('equivActionKey 合并两只同质妖精撞两只同质 1/1 骑士',
    equivActionKey({ type: 'ATTACK', attackerIndex: 0, targetKind: 'UNIT', targetIndex: 0 }, eqSt)
    === equivActionKey({ type: 'ATTACK', attackerIndex: 1, targetKind: 'UNIT', targetIndex: 1 }, eqSt));
  ok('equivActionKey 不合并撞 1/1 骑士与撞 2/2 敌怪',
    equivActionKey({ type: 'ATTACK', attackerIndex: 0, targetKind: 'UNIT', targetIndex: 0 }, eqSt)
    !== equivActionKey({ type: 'ATTACK', attackerIndex: 0, targetKind: 'UNIT', targetIndex: 2 }, eqSt));

  // 2. 曲千代（10914110）：入场无疾驰、普通进化无疾驰（不能打脸）、超进化获得疾驰（可打脸）
  const cards = loadCards();
  const ruleset = await loadRuleset();
  const chiyo = cards.byId('10914110');
  const chiyoHandCard = { cardId: String(chiyo.id), name: chiyo.name, cost: chiyo.cost, type: 'follower', attack: chiyo.atk, health: chiyo.life, keywords: chiyo.keywords };
  const grantsOnPlay = unitGrantsFor(chiyoHandCard, ruleset, { counters: { combo: 1 } });
  ok('曲千代入场无 canHitLeader', !grantsOnPlay.includes('canHitLeader'));
  const stChiyo = {
    turn: 6, mySeat: 'first', activePlayer: 'me',
    me: {
      health: 20, maxHealth: 20, resource: 6, maxResource: 6, epRemaining: 2, sepRemaining: 2,
      evolvedThisTurn: false, counters: { combo: 1 }, emblems: [], amulets: [],
      hand: [],
      board: [{ uid: 'u1', cardId: '10914110', name: chiyo.name, attack: 2, health: 2, maxHealth: 2, canAttack: false, hasAttackedThisTurn: false, grants: grantsOnPlay, tempGrants: [], keywords: chiyo.keywords }],
    },
    opponent: { health: 20, maxHealth: 20, board: [], amulets: [], emblems: [] },
  };
  const afterNormalEvo = applyActionLocally(stChiyo, { type: 'EVOLVE', attackerIndex: 0, mode: 'normal' }, ruleset);
  ok('曲千代普通进化后无疾驰，不能打脸', !canHitLeader(afterNormalEvo.me.board[0]));
  eq('曲千代普通进化不吃疾驰/超进化质量分', evolveTargetQuality(afterNormalEvo.me.board[0]), 0.5);
  const afterSuperEvo = applyActionLocally(stChiyo, { type: 'EVOLVE', attackerIndex: 0, mode: 'super' }, ruleset);
  ok('曲千代超进化后获得疾驰，可以直接打脸', canHitLeader(afterSuperEvo.me.board[0]));
  eq('曲千代超进化吃 onSuperEvolve(2) + 疾驰(1) = 3', evolveTargetQuality(afterSuperEvo.me.board[0]), 3);

  // 3. 魅禄回 PP 不超过 maxResource：4/5 PP 先进化回 2 PP 封顶 5；先花 2 PP 剩 2/5 再进化回满到 4/5
  const miroku = cards.byId('10514120');
  const stMirHigh = {
    turn: 5, mySeat: 'second', activePlayer: 'me',
    me: {
      health: 20, maxHealth: 20, resource: 4, maxResource: 5, epRemaining: 2, sepRemaining: 0,
      evolvedThisTurn: false, counters: { combo: 1 }, emblems: [], amulets: [], hand: [],
      board: [{ uid: 'm1', cardId: '10514120', name: miroku.name, attack: 2, health: 2, maxHealth: 2, canAttack: false, hasAttackedThisTurn: false, grants: [], tempGrants: [], keywords: miroku.keywords }],
    },
    opponent: { health: 20, maxHealth: 20, board: [], amulets: [], emblems: [] },
  };
  const evoOverflow = applyActionLocally(stMirHigh, { type: 'EVOLVE', attackerIndex: 0, mode: 'normal', modeIndex: 1 }, ruleset);
  eq('4/5 PP 时先进化魅禄回 2 PP 被上限封顶为 5（浪费 1 PP）', evoOverflow.me.resource, 5);
  const stMirSpent = { ...stMirHigh, me: { ...stMirHigh.me, resource: 2 } };
  const evoFull = applyActionLocally(stMirSpent, { type: 'EVOLVE', attackerIndex: 0, mode: 'normal', modeIndex: 1 }, ruleset);
  eq('先花到 2/5 PP 再进化魅禄回 2 PP 完整回到 4', evoFull.me.resource, 4);

  // 4. ⑯ anaHoldCheapW：先手 T4 握安娜保留 1 费弹药奖 +10
  const fHold = buildTeLeaf(base, { anaHoldCheapW: 10, root: noRoot });
  const sT4Hold = {
    turn: 4, mySeat: 'first',
    me: { health: 20, hand: [{ cardId: '10714110', cost: 4 }, { cardId: '90011110', cost: 1 }], board: [], counters: { combo: 2 }, emblems: [] },
    opponent: { health: 20, board: [] },
  };
  const sT4Empty = {
    turn: 4, mySeat: 'first',
    me: { health: 20, hand: [{ cardId: '10714110', cost: 4 }, { cardId: '10913110', cost: 2 }], board: [], counters: { combo: 3 }, emblems: [] },
    opponent: { health: 20, board: [] },
  };
  eq('先手 T4 握安娜且手留 1 费弹药 ⇒ +10', fHold(sT4Hold), BASE + 10);
  eq('先手 T4 握安娜但把 1 费交光 ⇒ +0', fHold(sT4Empty), BASE);

  // 5. ⑰ emblemOverComboW：空场有纹章打到 combo=4 超打 1 张天枪罚 6；刚好 combo=3 不罚
  const anaEmb2 = {
    name: '操量的安纳提玛·达斯特迪兹',
    countdown: 3,
    effects: { onTurnEnd: { buff: [{ to: 'selfDeckFollowerAll', deltaAttack: 1, deltaHealth: 1, gate: { src: 'counter', key: 'combo', min: 3 } }] } },
  };
  const fOver = buildTeLeaf(base, { emblemOverComboW: 6, root: { ...noRoot, bigCount: () => 0 } });
  const sOver4 = { turn: 8, me: { health: 20, hand: [], board: [], counters: { combo: 4 }, emblems: [anaEmb2] }, opponent: { health: 18, board: [] } };
  const sExact3 = { turn: 8, me: { health: 20, hand: [], board: [], counters: { combo: 3 }, emblems: [anaEmb2] }, opponent: { health: 18, board: [] } };
  eq('有纹章空场 combo=4 超打 1 张古旧天枪 ⇒ 罚 6', fOver(sOver4, [{ type: 'PLAY_CARD', cardId: '10614120' }]), BASE - 6);
  eq('有纹章空场刚好 combo=3 打古旧天枪 ⇒ 不罚', fOver(sExact3, [{ type: 'PLAY_CARD', cardId: '10614120' }]), BASE);

  // 6. 土法回归：同名纹章不重复吃进化质量分 + ⑱防空打 + ⑲留土线 + ⑳先拍受益者再启动 + 浅模拟无聊顾问减费
  const detCard = cards.byId('11034110');
  const detUnit = { cardId: '11034110', name: detCard.name, attack: 5, health: 5, evolved: true, superEvolved: false, grants: ['rush'] };
  eq('无迷歌侦探纹章时进化迷歌侦探吃 onEvolve(2)+突进(0.5)=2.5',
    evolveTargetQuality(detUnit, { existingEmblems: new Set() }), 2.5);
  eq('已有迷歌侦探纹章时进化第2只迷歌侦探不再重复吃 onEvolve',
    evolveTargetQuality(detUnit, { existingEmblems: new Set(['迷歌侦探·诺茵华薇儿']) }), 0.5);

  const fEarth = buildTeLeaf(base, {
    wasteSpellW: 24,
    sigilReserveW: 10,
    activateOrderW: 8,
    root: { ...noRoot, foeTopThreat: () => 0, myHp: () => 20 },
  });
  const sEarthEmpty = { turn: 5, me: { health: 20, maxHealth: 20, hand: [], board: [], amulets: [], emblems: [] }, opponent: { health: 20, board: [] } };
  eq('土法空场无增幅牌丢玛纳利亚魔弹 ⇒ 罚 24',
    fEarth(sEarthEmpty, [{ type: 'PLAY_CARD', cardId: '90031310' }]), BASE - 24);
  eq('土法满血无增幅牌丢团聚 ⇒ 罚 24',
    fEarth(sEarthEmpty, [{ type: 'PLAY_CARD', cardId: '10832310' }]), BASE - 24);
  eq('土法先 ACTIVATE 再拍迷歌侦探 ⇒ 罚 8',
    fEarth(sEarthEmpty, [{ type: 'ACTIVATE', amuletIndex: 0 }, { type: 'PLAY_CARD', cardId: '11034110' }]), BASE - 8);
  const sLalaLow = {
    turn: 5,
    me: { health: 20, maxHealth: 20, hand: [{ cardId: '10734110', cost: 6 }], board: [], amulets: [{ cardId: '10031210', stack: 1 }], emblems: [] },
    opponent: { health: 20, board: [] },
  };
  eq('T5 手握 6 费拉拉安瑟姆但仅 1 土 ⇒ 留土预警罚 10', fEarth(sLalaLow, []), BASE - 10);

  // 浅模拟 ACTIVATE 同步触发无聊顾问手牌减费，且迷歌侦探纹章 oncePerTurn 不重复回 PP
  const stAct = {
    turn: 5, mySeat: 'first', activePlayer: 'me',
    me: {
      health: 20, maxHealth: 20, resource: 3, maxResource: 5, epRemaining: 1, sepRemaining: 0,
      counters: { combo: 0 }, board: [],
      hand: [{ cardId: '11032110', name: '无聊顾问', cost: 4, originalCost: 4, type: 'follower', attack: 2, health: 2 }],
      amulets: [
        { uid: 'a1', cardId: '10031210', name: '魔女的炼金炉', stack: 2, hasActivatedThisTurn: false },
        { uid: 'a2', cardId: '10031210', name: '魔女的炼金炉', stack: 1, hasActivatedThisTurn: false },
      ],
      emblems: [{ name: '迷歌侦探·诺茵华薇儿', expired: false, effects: { oncePerTurn: true, onAllyActivate: { ally: { restore: [{ what: 'pp', amount: 1 }] } } } }],
    },
    opponent: { health: 20, maxHealth: 20, board: [], amulets: [], emblems: [] },
  };
  const afterAct1 = applyActionLocally(stAct, { type: 'ACTIVATE', amuletIndex: 0 }, ruleset);
  eq('第 1 次 ACTIVATE 触发无聊顾问手牌减费 4→3', afterAct1.me.hand[0].cost, 3);
  eq('第 1 次 ACTIVATE 触发迷歌侦探纹章回 1 PP（3-1+1=3）', afterAct1.me.resource, 3);
  const afterAct2 = applyActionLocally(afterAct1, { type: 'ACTIVATE', amuletIndex: 1 }, ruleset);
  eq('第 2 次 ACTIVATE 触发无聊顾问再减费 3→2', afterAct2.me.hand[0].cost, 2);
  eq('第 2 次 ACTIVATE 不再重复触发 oncePerTurn 纹章（3-1=2）', afterAct2.me.resource, 2);

  // 7. teProfileForDeck 按卡组自动隔离回归（142 连击妖 / 63 证据土法 / 51 拉拉土法 / 129 证据皇 / 29 兔教）
  const decks = loadDecks().decks;
  const p142 = teProfileForDeck(decks[142]);
  const p63 = teProfileForDeck(decks[63]);
  const p51 = teProfileForDeck(decks[51]);
  const p129 = teProfileForDeck(decks[129]);
  const p29 = teProfileForDeck(decks[29]);
  eq('teProfileForDeck(142) 识别为连击妖（emblemTrigW=32, comboGateW=18）', p142.emblemTrigW, 32);
  eq('teProfileForDeck(142) extraPpEarlyAnaW=28', p142.extraPpEarlyAnaW, 28);
  eq('teProfileForDeck(63) 识别为证据土法（comboW=0, wasteSpellW=24）', p63.comboW, 0);
  eq('teProfileForDeck(63) wasteSpellW=24', p63.wasteSpellW, 24);
  eq('teProfileForDeck(51) 识别为拉拉土法（extraPpEarlyUntil=5, anaCardId=10734110）', p51.extraPpEarlyUntil, 5);
  eq('teProfileForDeck(51) sigilReserveW=10', p51.sigilReserveW, 10);
  eq('teProfileForDeck(129) 识别为证据皇家（reserveSuperMultiW=28, controlHealW=3）', p129.reserveSuperMultiW, 28);
  eq('teProfileForDeck(129) activateBeforeQuestW=18', p129.activateBeforeQuestW, 18);
  eq('teProfileForDeck(29) 识别为含泰瑞莎兔教（faceW=1.8, rabbitPlanW=10）', p29.faceW, 1.8);
  eq('teProfileForDeck(29) rabbitPlanW=10', p29.rabbitPlanW, 10);
  eq('teProfileForDeck(29) rabbitFodderGuardW=14', p29.rabbitFodderGuardW, 14);
  const pRabbitPlain = teProfileForDeck({ name: '纯兔教', class: '主教', cards: [{ id: '11064110', count: 3 }, { id: '11062310', count: 3 }] });
  eq('teProfileForDeck(纯兔教) 识别为默认兔教抢血档（faceW=4.5）', pRabbitPlain.faceW, 4.5);
  eq('teProfileForDeck(纯兔教) rabbitPressureW=6', pRabbitPlain.rabbitPressureW, 6);

  // 8. 证据皇家与兔教核心引擎/浅模拟/专有叶项回归
  const cardNL = cards.byId('11024110');
  const cardBreed = cards.byId('11062310');
  const cardQuest = cards.byId('11023310');
  const stRoyal = {
    turn: 9,
    me: {
      health: 12, maxHealth: 20, resource: 10, maxResource: 10, epRemaining: 0, sepRemaining: 1,
      counters: { combo: 0 }, board: [],
      hand: [
        { ...cardNL, cardId: '11024110', attack: 5, health: 6, cost: 9, originalCost: 9, type: 'follower' },
        { ...cardQuest, cardId: '11023310', cost: 1, originalCost: 1, type: 'spell' },
      ],
      amulets: [{ uid: 'ev1', cardId: '90001210', name: '神域的物证', tribe: ['证据'], cost: 1, hasActivatedThisTurn: false }],
      emblems: [],
    },
    opponent: { health: 20, maxHealth: 20, board: [], amulets: [], emblems: [] },
  };
  const stAfterEvAct = applyActionLocally(stRoyal, { type: 'ACTIVATE', amuletIndex: 0 }, ruleset);
  ok('浅模拟启动证据护符：手牌诺·莱芙 5/6 翻转并+1/+0 变为 7/5', stAfterEvAct.me.hand[0].attack === 7 && stAfterEvAct.me.hand[0].health === 5);
  const stAfterNLCharge = applyActionLocally(stAfterEvAct, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  ok('诺·莱芙 7/5（攻>血）登场：本体获疾驰可打脸', stAfterNLCharge.me.board[0].grants.includes('canHitLeader'));
  ok('诺·莱芙 7/5（攻>血）登场：复制体继承 7/5 且获守护', stAfterNLCharge.me.board[1].attack === 7 && stAfterNLCharge.me.board[1].grants.includes('guard'));
  const stAfterNLDrain = applyActionLocally(stRoyal, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  ok('诺·莱芙 5/6（攻<血）登场：本体获虹吸且无疾驰', stAfterNLDrain.me.board[0].grants.includes('drain') && !stAfterNLDrain.me.board[0].grants.includes('canHitLeader'));
  ok('诺·莱芙 5/6（攻<血）登场：复制体获毁灭', stAfterNLDrain.me.board[1].grants.includes('bane'));

  // 10861120 勤劳的女祭司·泰瑞莎：本体无疾驰，召唤的 5/3 治愈的修女有守护+疾驰
  const cardTeresa = cards.byId('10861120');
  const stTeresa = {
    turn: 7, mySeat: 'first', activePlayer: 'me',
    me: {
      health: 20, maxHealth: 20, resource: 7, maxResource: 7, epRemaining: 1, sepRemaining: 1,
      counters: { combo: 0 }, board: [],
      hand: [{ ...cardTeresa, cardId: '10861120', type: 'follower', attack: 3, health: 3, cost: 7, originalCost: 7 }],
      amulets: [], emblems: [],
    },
    opponent: { health: 20, maxHealth: 20, board: [], amulets: [], emblems: [] },
  };
  const stAfterTeresa = applyActionLocally(stTeresa, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  ok('勤劳的女祭司·泰瑞莎(3/3)本体无疾驰且不能当回合攻击', !stAfterTeresa.me.board[0].grants.includes('canHitLeader') && stAfterTeresa.me.board[0].canAttack === false);
  ok('泰瑞莎召唤的治愈的修女为 5/3 守护+疾驰且可立即打脸', stAfterTeresa.me.board[1].attack === 5 && stAfterTeresa.me.board[1].health === 3 && stAfterTeresa.me.board[1].canAttack === true && stAfterTeresa.me.board[1].grants.includes('canHitLeader') && stAfterTeresa.me.board[1].grants.includes('guard'));
  // 全库清理本体误挂战斗关键词回归
  ok('根延潜伏者(10912110)本体无毁灭', !unitGrantsFor(cards.byId('10912110'), ruleset, { counters: {} }).includes('bane'));
  ok('幽冥中尉(10951120)本体无突进', !unitGrantsFor(cards.byId('10951120'), ruleset, { counters: {} }).includes('rush'));
  ok('伽罗塔德对泽特(10954120)本体无默认疾驰/守护', !unitGrantsFor(cards.byId('10954120'), ruleset, { counters: {} }).includes('canHitLeader') && !unitGrantsFor(cards.byId('10954120'), ruleset, { counters: {} }).includes('guard'));
  ok('残思侦探·诺克坦(11054110)本体无毁灭/守护', !unitGrantsFor(cards.byId('11054110'), ruleset, { counters: {} }).includes('bane') && !unitGrantsFor(cards.byId('11054110'), ruleset, { counters: {} }).includes('guard'));

  const stRabbit = {
    turn: 8,
    me: {
      health: 20, maxHealth: 20, resource: 8, maxResource: 8, epRemaining: 0, sepRemaining: 0,
      counters: { combo: 0 }, board: [],
      hand: [
        { ...cardBreed, cardId: '11062310', cost: 5, originalCost: 5, type: 'spell' },
        { cardId: '90001210', name: '神域的物证', cost: 1, originalCost: 1, type: 'amulet' },
        { cardId: '90001210', name: '神域的物证', cost: 1, originalCost: 1, type: 'amulet' },
        { cardId: '90001210', name: '神域的物证', cost: 1, originalCost: 1, type: 'amulet' },
        { cardId: '90001210', name: '神域的物证', cost: 1, originalCost: 1, type: 'amulet' },
      ],
      amulets: [], emblems: [],
    },
    opponent: { health: 20, maxHealth: 20, board: [], amulets: [], emblems: [] },
  };
  const stAfterBreed8 = applyActionLocally(stRabbit, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  eq('荒废的繁殖 8 费爆能强化召唤 4 只地害之兔', stAfterBreed8.me.board.length, 4);
  ok('召唤出的地害之兔全部自动进化成 3/3 突进', stAfterBreed8.me.board.every((u) => u.evolved === true && u.attack === 3 && u.health === 3 && u.canAttack === true));
  eq('4 只地害之兔依次消失 4 张 1 费物证替死鬼', stAfterBreed8.me.hand.length, 0);

  // 证据皇家叶项 ㉑/㉒/㉓ & 兔教叶项 ㉔/㉖
  const fnRoyal = buildTeLeaf(base, {
    reserveSuperMultiW: 28, controlHealW: 3, activateBeforeQuestW: 18,
    root: { myHp: () => 10, superEp: () => 1, hasMultiAtk: () => true },
  });
  eq('证据皇家：手握武皇且仅剩1超进化却超进化杂兵 ⇒ 罚 28',
    fnRoyal({ me: { health: 10, superEvolvePoints: 0, board: [{ cardId: '11021110', attack: 5, health: 4, superEvolved: true }] }, opponent: { board: [] } }, [{ type: 'EVOLVE', unitIndex: 0, superEvolve: true }]),
    -18);
  eq('证据皇家：先打问答再启动证据护符 ⇒ 罚 18',
    fnRoyal({ me: { health: 10, superEvolvePoints: 1, board: [] }, opponent: { board: [] } }, [{ type: 'PLAY_CARD', cardId: 11023310 }, { type: 'ACTIVATE', amuletIndex: 0 }]),
    -8);
  eq('证据皇家：残血10点回4血 ⇒ 奖励 4×3×1.5=18',
    fnRoyal({ me: { health: 14, superEvolvePoints: 1, board: [] }, opponent: { board: [] } }, []),
    28);
  const fnRabbit = buildTeLeaf(base, {
    rabbitPressureW: 6, rabbitFodderGuardW: 14,
    root: { highCoreCount: () => 2 },
  });
  eq('兔教：场上2只地害之兔且未丢高费核心牌 ⇒ +12',
    fnRabbit({ me: { board: [{ cardId: '90061140', attack: 3, health: 3 }, { cardId: '90061140', attack: 3, health: 3 }], hand: [{ cardId: '11064110' }, { cardId: '11062310' }] }, opponent: { board: [] } }, []),
    22);
  eq('兔教：未打出高费核心牌却令1张拉碧妲赫特被兔子消失 ⇒ 罚 14',
    fnRabbit({ me: { board: [], hand: [{ cardId: '11062310' }] }, opponent: { board: [] } }, [{ type: 'PLAY_CARD', cardId: 11063310 }]),
    -4);

  // 大游戏世界浅模拟倒计数-1 + 余费抽牌信息期权(drawOptionW) + 爆护符豁免 cheapNoClearHoldBias
  const cardWorld = cards.cards.find((c) => String(c.id) === '10503210');
  const cardSprout = cards.cards.find((c) => String(c.id) === '10911110');
  const stWorldPop = {
    turn: 4, mySeat: 'first', activePlayer: 'me',
    me: {
      health: 16, maxHealth: 20, resource: 4, maxResource: 4, deckCount: 30,
      board: [],
      hand: [{ ...cardSprout, cardId: '10911110', cost: 1, originalCost: 1, type: 'follower', attack: 1, health: 1 }],
      amulets: [{ ...cardWorld, uid: 'a1', cardId: '10503210', cost: 1, originalCost: 1, type: 'amulet', countdown: 1 }],
      emblems: [], counters: { combo: 0 },
    },
    opponent: { health: 20, maxHealth: 20, board: [{ uid: 'e1', cardId: '11062110', name: '图书室的魔女·莉莉尤姆', attack: 2, health: 1, maxHealth: 1, cost: 2, originalCost: 2 }], amulets: [], emblems: [] },
  };
  const stAfterSprout = applyActionLocally(stWorldPop, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  eq('浅模拟：场上有大游戏世界[1]时打 1 费发芽组员 ⇒ 立刻破坏大游戏世界', stAfterSprout.me.amulets.length, 0);
  eq('浅模拟：爆大游戏世界触发谢幕曲抽 2 张（deckCount 30→28）', stAfterSprout.me.deckCount, 28);

  const fnDrawOpt = buildTeLeaf(base, {
    drawOptionW: 2.5, cheapNoClearHoldBias: -8, cheapNoClearThreatMax: 2, cheapNoClearCards: [10911110],
    root: { foeTopThreat: () => 2, me: { deckCount: () => 30 } },
  });
  eq('余费抽牌期权：爆大游戏抽2且剩3PP ⇒ +15 且豁免无威胁1费罚',
    fnDrawOpt({ me: { resource: 3, deckCount: 28, hand: [{}, {}, {}, {}] }, opponent: { board: [] } }, [{ type: 'PLAY_CARD', cardId: 10911110 }]),
    25);
  eq('余费抽牌期权：花光PP(remPP=0)抽1 ⇒ 不加余费期权分',
    fnDrawOpt({ me: { resource: 0, deckCount: 29, hand: [{}, {}, {}, {}] }, opponent: { board: [] } }, [{ type: 'PLAY_CARD', cardId: 10913310 }]),
    10);
  eq('无抽牌时打1费发芽组员且敌最大威胁≤2 ⇒ 仍正常罚 8',
    fnDrawOpt({ me: { resource: 3, deckCount: 30, hand: [{}, {}, {}, {}] }, opponent: { board: [] } }, [{ type: 'PLAY_CARD', cardId: 10911110 }]),
    2);

  // 证据皇家 8 张核心卡规则锁死测试（剑王多档爆能7/8、塞扎尔双3/5守护、相伴日常≥2全发动、卖报人爆能4继承身材、枪击双4伤）
  const cardKing = cards.cards.find((c) => String(c.id) === '10624110');
  const stKing7 = {
    turn: 7, mySeat: 'first', activePlayer: 'me',
    me: { health: 20, maxHealth: 20, resource: 7, maxResource: 7, board: [], hand: [{ ...cardKing, cardId: '10624110', cost: 6, originalCost: 6, type: 'follower', attack: 4, health: 5 }], amulets: [], emblems: [] },
    opponent: { health: 20, maxHealth: 20, board: [], amulets: [], emblems: [] },
  };
  const stAfterKing7 = applyActionLocally(stKing7, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  eq('惨烈的剑王 7 费爆能：本体+毁灭士兵+虹吸士兵共 3 随从', stAfterKing7.me.board.length, 3);
  ok('惨烈的剑王 7 费爆能：含【虹吸】勇烈士兵', stAfterKing7.me.board.some((u) => (u.keywords || []).includes('虹吸')));

  const stKing8 = { ...stKing7, me: { ...stKing7.me, resource: 8, maxResource: 8 } };
  const stAfterKing8 = applyActionLocally(stKing8, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  eq('惨烈的剑王 8 费爆能：本体+毁灭+虹吸+疾驰共 4 随从', stAfterKing8.me.board.length, 4);
  ok('惨烈的剑王 8 费爆能：同时含【虹吸】与【疾驰】士兵',
    stAfterKing8.me.board.some((u) => (u.keywords || []).includes('虹吸')) &&
    stAfterKing8.me.board.some((u) => (u.keywords || []).includes('疾驰')));

  const cardCaesar = cards.cards.find((c) => String(c.id) === '10724120');
  const stCaesar = {
    turn: 7, mySeat: 'first', activePlayer: 'me',
    me: { health: 20, maxHealth: 20, resource: 7, maxResource: 7, board: [], hand: [{ ...cardCaesar, cardId: '10724120', cost: 7, originalCost: 7, type: 'follower', attack: 5, health: 7 }], amulets: [], emblems: [] },
    opponent: { health: 20, maxHealth: 20, board: [], amulets: [], emblems: [] },
  };
  const stAfterCaesar = applyActionLocally(stCaesar, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  eq('宽严的音帅·塞扎尔：召唤 2 个 3/5 守护铁甲骑士共 3 堵墙',
    stAfterCaesar.me.board.filter((u) => (u.keywords || []).includes('守护')).length, 3);
  ok('塞扎尔召唤的铁甲骑士身材为 3/5',
    stAfterCaesar.me.board.filter((u) => String(u.cardId) === '90021120').every((u) => u.attack === 3 && u.health === 5));

  const cardDaily = cards.cards.find((c) => String(c.id) === '10823310');
  const stDaily2 = {
    turn: 4, mySeat: 'first', activePlayer: 'me',
    me: { health: 14, maxHealth: 20, resource: 4, maxResource: 4, board: [{ uid: 'm1', cardId: '10021110', attack: 1, health: 1 }], amulets: [{ uid: 'a1', cardId: '90001210' }], hand: [{ ...cardDaily, cardId: '10823310', cost: 2, originalCost: 2, type: 'spell' }], emblems: [] },
    opponent: { health: 20, maxHealth: 20, board: [{ uid: 'e1', cardId: '90021120', name: '铁甲骑士', attack: 2, health: 2, maxHealth: 2 }], amulets: [], emblems: [] },
  };
  const actsDaily = enumerateActions(stDaily2, ruleset).filter((a) => a.type === 'PLAY_CARD');
  ok('相伴相随的日常：己方场上≥2张卡牌时自动合并为全选模式 [0,1]',
    actsDaily.length === 1 && Array.isArray(actsDaily[0].modeIndexes) && actsDaily[0].modeIndexes.length === 2);
  const stAfterDaily = applyActionLocally(stDaily2, actsDaily[0], ruleset);
  eq('相伴相随的日常全选结算：回 2 血（14→16）且随机打 4 杀敌怪', stAfterDaily.me.health, 16);
  eq('相伴相随的日常全选结算：敌方随从死亡', stAfterDaily.opponent.board.length, 0);

  // 召唤复制体全状态复制测试：
  // 1) 真理的团结者超进化：召唤「超进化前」状态（3/1 突进，不带超进化状态与+3/+3，但保留超进化前已有词条）
  const cardTruth = cards.cards.find((c) => String(c.id) === '10333110');
  const stTruthSev = {
    turn: 7, mySeat: 'first', activePlayer: 'me',
    me: {
      health: 20, maxHealth: 20, resource: 7, maxResource: 7,
      epRemaining: 0, sepRemaining: 1, superEvolveUnlocked: true, evolvedThisTurn: false,
      board: [{
        ...cardTruth, uid: 't1', cardId: '10333110', cost: 3, originalCost: 3,
        attack: 3, health: 1, maxHealth: 1, evolved: false, canAttack: false,
        grants: ['rush'], keywords: ['突进'], attacksPerTurn: 1, attacksLeft: 1,
      }],
      hand: [], amulets: [], emblems: [],
    },
    opponent: { health: 20, maxHealth: 20, board: [], amulets: [], emblems: [] },
  };
  const stAfterTruthSev = applyActionLocally(stTruthSev, { type: 'EVOLVE', attackerIndex: 0, mode: 'super' }, ruleset);
  eq('真理的团结者超进化召唤复制体：场上共 2 只', stAfterTruthSev.me.board.length, 2);
  const truthCopy = stAfterTruthSev.me.board[1];
  ok('真理的团结者超进化复制体为超进化前状态（3/1 突进，evolved=false, superEvolved=false）',
    truthCopy.attack === 3 && truthCopy.health === 1 && truthCopy.evolved === false && !truthCopy.superEvolved && (truthCopy.grants || []).includes('rush') && truthCopy.canAttack === true);

  // 2) 7费梦魇法术「“最强”的诱惑」：使敌方随从消失，并完整复制对方所有状态（含身材/受损上限/进化/超进化/词条/攻击次数）
  const cardTempt = cards.cards.find((c) => String(c.id) === '10652310');
  const stTempt = {
    turn: 7, mySeat: 'first', activePlayer: 'me',
    me: {
      health: 20, maxHealth: 20, resource: 7, maxResource: 7, board: [],
      hand: [{ ...cardTempt, cardId: '10652310', cost: 7, originalCost: 7, type: 'spell' }],
      amulets: [], emblems: [],
    },
    opponent: {
      health: 20, maxHealth: 20,
      board: [{
        uid: 'e9', cardId: '10924120', name: '武皇的变貌·贝尔铁佐', cost: 10, originalCost: 10, cls: '皇家',
        attack: 5, health: 11, maxHealth: 15, evolved: true, superEvolved: true, canAttack: false,
        grants: ['canHitLeader', 'rush', 'bane', 'guard'], tempGrants: ['barrier'],
        keywords: ['疾驰', '毁灭', '守护'], attacksPerTurn: 3, attacksLeft: 3,
      }],
      amulets: [], emblems: [],
    },
  };
  const stAfterTempt = applyActionLocally(stTempt, { type: 'PLAY_CARD', handIndex: 0, targetIndex: 0, targetZone: 'foe' }, ruleset);
  eq('最强的诱惑：敌方目标随从消失（对手场面归 0）', stAfterTempt.opponent.board.length, 0);
  eq('最强的诱惑：我方召唤 1 只复制随从', stAfterTempt.me.board.length, 1);
  const stolen = stAfterTempt.me.board[0];
  ok('最强的诱惑：完整复制身材 5/11(上限15)、进化/超进化状态',
    stolen.attack === 5 && stolen.health === 11 && stolen.maxHealth === 15 && stolen.evolved === true && stolen.superEvolved === true);
  ok('最强的诱惑：完整复制全部词条(疾驰/毁灭/守护/屏障)与攻击次数(3次)且当回合可攻',
    (stolen.grants || []).includes('canHitLeader') && (stolen.grants || []).includes('bane') && (stolen.grants || []).includes('guard') && (stolen.tempGrants || []).includes('barrier') && stolen.attacksPerTurn === 3 && stolen.canAttack === true);

  const cardNews = cards.cards.find((c) => String(c.id) === '11021110');
  const stNews4 = {
    turn: 4, mySeat: 'first', activePlayer: 'me',
    me: {
      health: 20, maxHealth: 20, resource: 4, maxResource: 4, board: [],
      hand: [{ ...cardNews, cardId: '11021110', cost: 2, originalCost: 2, type: 'follower', attack: 4, health: 5 }],
      amulets: [], emblems: [],
    },
    opponent: { health: 20, maxHealth: 20, board: [], amulets: [], emblems: [] },
  };
  const stAfterNews4 = applyActionLocally(stNews4, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  eq('纯真卖报人成长为4/5后爆能4：召唤复制体共 2 只', stAfterNews4.me.board.length, 2);
  ok('纯真卖报人爆能4复制体继承 4/5 身材与突进',
    stAfterNews4.me.board[1].attack === 4 && stAfterNews4.me.board[1].health === 5 && stAfterNews4.me.board[1].canAttack === true);

  // 进化召唤触发 onUnitEnter 回归单测（吉尔达利娅进化召唤 2 个铁甲骑士立刻获得突进且当回合可攻击）
  const cardGild = cards.cards.find((c) => String(c.id) === '10724110');
  const stGildEvo = {
    turn: 4, mySeat: 'second', activePlayer: 'me',
    me: {
      health: 20, maxHealth: 20, resource: 4, maxResource: 4,
      epRemaining: 2, sepRemaining: 2, evolvedThisTurn: false,
      board: [{ ...cardGild, uid: 'g1', cardId: '10724110', cost: 4, originalCost: 4, attack: 4, health: 4, maxHealth: 4, evolved: false, canAttack: false, grants: [] }],
      hand: [], amulets: [], emblems: [],
    },
    opponent: { health: 20, maxHealth: 20, board: [{ uid: 'e1', cardId: '90061140', name: '地害之兔', attack: 3, health: 3, maxHealth: 3 }], amulets: [], emblems: [] },
  };
  const stAfterGild = applyActionLocally(stGildEvo, { type: 'EVOLVE', attackerIndex: 0, mode: 'normal' }, ruleset);
  eq('吉尔达利娅进化召唤 2 个铁甲骑士共 3 随从', stAfterGild.me.board.length, 3);
  ok('吉尔达利娅进化召唤的 2 个铁甲骑士均触发 onUnitEnter 获得突进且当回合可攻',
    stAfterGild.me.board.slice(1).every((u) => (u.grants || []).includes('rush') && u.canAttack === true));

  // === 拉拉安瑟姆土法 6 大卡牌/引擎机制回归单测 ===
  loadEmblems();
  rememberEffects(cards);

  // 1) 伟大之术 (90034320)：可选敌方随从或敌方主战者打 2 伤 + 我方回 1 血
  const cardMagna = cards.cards.find((c) => String(c.id) === '90034320');
  const stMagna = {
    turn: 4, mySeat: 'first', activePlayer: 'me',
    me: {
      health: 15, maxHealth: 20, resource: 1, maxResource: 4, board: [],
      hand: [{ cardId: '90034320', name: cardMagna.name, cost: 1, originalCost: 1, type: 'spell' }],
      amulets: [], emblems: [],
    },
    opponent: {
      health: 20, maxHealth: 20,
      board: [{ uid: 'm1', cardId: '90021120', name: '铁甲骑士', attack: 2, health: 2, maxHealth: 2, grants: [] }],
      amulets: [], emblems: [],
    },
  };
  const magnaActs = enumerateActions(stMagna, ruleset).filter((a) => a.type === 'PLAY_CARD');
  eq('伟大之术在敌场 1 随从时枚举出 2 种目标（随从 + 敌主战者）', magnaActs.length, 2);
  const stMagnaFace = applyActionLocally(stMagna, { type: 'PLAY_CARD', handIndex: 0, targetIndex: 0, targetZone: 'foeLeader' }, ruleset);
  eq('伟大之术指定敌主战者：敌血 20→18', stMagnaFace.opponent.health, 18);
  eq('伟大之术指定敌主战者：敌随从满血存活 & 我方回血 15→16', stMagnaFace.opponent.board.length + stMagnaFace.me.health, 1 + 16);
  const stMagnaUnit = applyActionLocally(stMagna, { type: 'PLAY_CARD', handIndex: 0, targetIndex: 0 }, ruleset);
  eq('伟大之术指定敌随从：敌 2/2 被打死 & 敌血仍为 20', stMagnaUnit.opponent.board.length + stMagnaUnit.opponent.health, 0 + 20);

  // 2) 解谜旋律 (11032310)：启动任意护符（含魔女的炼金炉）后触发随机打 3
  const stMelody = {
    turn: 2, mySeat: 'first', activePlayer: 'me',
    me: {
      health: 20, maxHealth: 20, resource: 2, maxResource: 2, board: [],
      hand: [{ cardId: '11032310', name: '解谜旋律', cost: 1, originalCost: 1, type: 'spell' }],
      amulets: [{ uid: 'caul1', cardId: '10031210', name: '魔女的炼金炉', cardType: 'amulet', tribe: ['土之印'], keywords: ['土之印', '启动'], stack: 1, cost: 1, hasActivatedThisTurn: false, grants: [] }],
      emblems: [],
    },
    opponent: {
      health: 20, maxHealth: 20,
      board: [{ uid: 'e2', cardId: '90021120', name: '铁甲骑士', attack: 2, health: 3, maxHealth: 3, grants: [] }],
      amulets: [], emblems: [],
    },
  };
  const stMelodyNoAct = applyActionLocally(stMelody, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  eq('解谜旋律未启动护符先打出：不触发随机打 3（敌怪仍在）', stMelodyNoAct.opponent.board.length, 1);
  const stMelodyAct1 = applyActionLocally(stMelody, { type: 'ACTIVATE', amuletIndex: 0 }, ruleset);
  const stMelodyAct2 = applyActionLocally(stMelodyAct1, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  eq('先启动炼金炉再打解谜旋律：触发随机打 3 秒杀 2/3 敌怪且召唤物证', stMelodyAct2.opponent.board.length * 10 + stMelodyAct2.me.amulets.length, 2);

  // 3) 歌剧助手 (11033110) + 碎心勤务员 (11031110)：进化回 1PP 启动护符 → 随机打 5 + 勤务员 +1/+1
  const stOpera = {
    turn: 5, mySeat: 'second', activePlayer: 'me',
    me: {
      health: 20, maxHealth: 20, resource: 5, maxResource: 5,
      epRemaining: 2, sepRemaining: 2, evolvedThisTurn: false,
      board: [],
      hand: [{ cardId: '11033110', name: '歌剧助手', cost: 5, originalCost: 5, type: 'follower', attack: 5, health: 5 }],
      amulets: [{ uid: 'ev1', cardId: '90001210', name: '神域的物证', cardType: 'amulet', tribe: ['证据'], keywords: ['证据', '启动'], cost: 1, hasActivatedThisTurn: false, grants: [] }],
      emblems: [],
    },
    opponent: {
      health: 20, maxHealth: 20,
      board: [{ uid: 'big5', cardId: '90021120', name: '大怪', attack: 5, health: 5, maxHealth: 5, grants: [] }],
      amulets: [], emblems: [],
    },
  };
  let stOp = applyActionLocally(stOpera, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  stOp = applyActionLocally(stOp, { type: 'EVOLVE', attackerIndex: 0, mode: 'normal' }, ruleset);
  eq('歌剧助手入场召碎心勤务员且进化回复 1PP', stOp.me.board.length * 10 + stOp.me.resource, 21);
  stOp = applyActionLocally(stOp, { type: 'ACTIVATE', amuletIndex: 0 }, ruleset);
  eq('启动护符触发歌剧助手随机打 5 秒杀 5/5 大怪', stOp.opponent.board.length, 0);
  ok('启动护符触发碎心勤务员 +1/+1 变为 4/4', stOp.me.board[1].attack === 4 && stOp.me.board[1].health === 4);

  // 4) 万食的安纳提玛·拉拉安瑟姆 (10734110)：入场拿纹章 + 进化秘术减费手牌饕餮魔咒 + END_TURN 纹章召唤 6/6 进化灵气拉拉
  const stLala = {
    turn: 6, mySeat: 'first', activePlayer: 'me',
    me: {
      health: 20, maxHealth: 20, resource: 6, maxResource: 6,
      epRemaining: 2, sepRemaining: 2, evolvedThisTurn: false,
      board: [],
      hand: [
        { cardId: '10734110', name: '万食的安纳提玛·拉拉安瑟姆', cost: 6, originalCost: 6, type: 'follower', attack: 4, health: 4, keywords: ['入场曲', '灵气'] },
        { cardId: '10733310', name: '饕餮魔咒', cost: 4, originalCost: 4, type: 'spell', keywords: ['土之秘术'] },
      ],
      amulets: [{ uid: 'sig2', cardId: '90031210', name: '大地之魔片', cardType: 'amulet', tribe: ['土之印'], keywords: ['土之印', '启动'], stack: 2, cost: 1, grants: [] }],
      emblems: [],
    },
    opponent: {
      health: 20, maxHealth: 20,
      board: [{ uid: 'eb1', cardId: '90021120', name: '巨盾怪', attack: 6, health: 8, maxHealth: 8, grants: [] }],
      amulets: [], emblems: [],
    },
  };
  let stL = applyActionLocally(stLala, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  eq('万食拉拉入场消耗 1 土获得纹章，手牌饕餮魔咒减至 3 费', stL.me.emblems.length * 10 + stL.me.hand[0].cost, 13);
  stL = applyActionLocally(stL, { type: 'EVOLVE', attackerIndex: 0, mode: 'normal' }, ruleset);
  eq('万食拉拉进化再消耗 1 土破坏敌大怪，手牌饕餮魔咒再减至 2 费', stL.opponent.board.length * 10 + stL.me.hand[0].cost, 2);
  stL = applyActionLocally(stL, { type: 'END_TURN' }, ruleset);
  eq('END_TURN 结算拉拉纹章 onOpponentTurnEnd：场上共 2 只 6/6 进化灵气拉拉且均可攻击', stL.me.board.filter((u) => u.cardId === '10734110' && u.evolved && u.attack === 6 && u.canAttack).length, 2);

  // === 愚者增幅巫师（deck 154）核心引擎与 A7 策略回归单测 ===
  // 1) 8 弹重印暴风破 (10831310)：cardX = 2 + spellboost 正常造成单体伤害
  const stStorm8 = {
    turn: 4, mySeat: 'first', activePlayer: 'me',
    me: {
      health: 20, maxHealth: 20, resource: 4, maxResource: 4, board: [], amulets: [], emblems: [],
      hand: [{ cardId: '10831310', name: '暴风破', cost: 1, originalCost: 1, type: 'spell', counters: { spellboost: 4 } }],
    },
    opponent: {
      health: 20, maxHealth: 20,
      board: [{ uid: 'e6', cardId: '90021120', name: '木桩', attack: 2, health: 6, maxHealth: 6, grants: [] }],
      amulets: [], emblems: [],
    },
  };
  const stAfterStorm8 = applyActionLocally(stStorm8, { type: 'PLAY_CARD', handIndex: 0, targetIndex: 0 }, ruleset);
  eq('8 弹重印暴风破(10831310) sb=4：造成 6 点伤害击杀 6 血怪', stAfterStorm8.opponent.board.length, 0);

  // 2) 钢铁的小憩 (10833310)：sb=5 触发 cardX gate，回 2 血 + 回 2 PP（净耗 1 PP）+ 抽 2 牌
  const stNap = {
    turn: 5, mySeat: 'first', activePlayer: 'me',
    me: {
      health: 15, maxHealth: 20, resource: 5, maxResource: 5, deckCount: 25, board: [], amulets: [], emblems: [],
      hand: [{ cardId: '10833310', name: '钢铁的小憩', cost: 3, originalCost: 3, type: 'spell', counters: { spellboost: 5 } }],
    },
    opponent: { health: 20, maxHealth: 20, board: [], amulets: [], emblems: [] },
  };
  const stAfterNap = applyActionLocally(stNap, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  eq('钢铁的小憩(10833310) sb=5：回 2 血(15→17)且回 2 PP(5→4)且牌库抽 2(25→23)',
    stAfterNap.me.health * 1000 + stAfterNap.me.resource * 100 + stAfterNap.me.deckCount, 17423);

  // 3) 恩爱的大地·坦忒拉&拉缇卡 (10834110)：浅模拟 selfUnit 保留 x，sb=10 入苍奏之四、sb=20 双入
  const stTatra20 = {
    turn: 8, mySeat: 'first', activePlayer: 'me',
    me: {
      health: 20, maxHealth: 20, resource: 8, maxResource: 8, board: [], amulets: [], emblems: [],
      hand: [{ cardId: '10834110', name: '恩爱的大地·坦忒拉&拉缇卡', cost: 6, originalCost: 6, type: 'follower', attack: 5, health: 5, counters: { spellboost: 20 } }],
    },
    opponent: { health: 20, maxHealth: 20, board: [], amulets: [], emblems: [] },
  };
  const stAfterTatra20 = applyActionLocally(stTatra20, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  ok('坦忒拉&拉缇卡(10834110) sb=20：浅模拟同时获得苍奏之四(90034340)与宏大的回归(90034350)',
    stAfterTatra20.me.hand.some((c) => String(c.cardId) === '90034340') &&
    stAfterTatra20.me.hand.some((c) => String(c.cardId) === '90034350'));

  // 4) 愚者纹章削减对手生命上限至 0 直接击杀（不再错误锁血 1/1）
  const stFoolKill = {
    turn: 9, mySeat: 'first', activePlayer: 'me',
    me: {
      health: 15, maxHealth: 20, resource: 3, maxResource: 9, board: [], amulets: [], emblems: [],
      hand: [
        { cardId: '10534110', name: '漫步的《愚者》·琳库露', cost: 1, originalCost: 1, type: 'follower', attack: 1, health: 1 },
        { cardId: '10534110', name: '漫步的《愚者》·琳库露', cost: 1, originalCost: 1, type: 'follower', attack: 1, health: 1 },
      ],
    },
    opponent: { health: 2, maxHealth: 2, board: [], amulets: [], emblems: [] },
  };
  const stFoolEmb = applyActionLocally(stFoolKill, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  const stAfterFoolKill = applyActionLocally(stFoolEmb, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  eq('愚者纹章削减敌方最大血量 2→0 直接判死（不锁血 1/1）', stAfterFoolKill.opponent.maxHealth * 10 + stAfterFoolKill.opponent.health, 0);

  // 5) teProfileForDeck(154) 与愚者专有 A7 留牌/留超进化/两阶段控牌/琪可普通进化分工/爆牌护栏回归
  const prof154 = teProfileForDeck(decks[154]);
  eq('teProfileForDeck(154) 识别愚者增幅（v5：foolSuperEvoW=90, foolPreWashHoldW=42, foolPostWashDrawW=52, foolSevoBeforeDrawW=80）',
    prof154.foolSuperEvoW * 1000000 + prof154.foolPreWashHoldW * 10000 + prof154.foolPostWashDrawW * 100 + prof154.foolSevoBeforeDrawW, 90425280);
  const profFoolCauldron = teProfileForDeck({ cards: [{ id: '10534110', count: 3 }, { id: '10031210', count: 2 }] });
  eq('外挂魔女的炼金炉(10031210)的愚者增幅仍优先识别为愚者增幅（不误判土法）', profFoolCauldron.foolSuperEvoW, 90);
  const fnFool = buildTeLeaf(base, {
    foolHoldForSuperW: 26, foolReserveSuperW: 40, foolPreWashHoldW: 52, foolPostWashDrawW: 24, foolSevoBeforeDrawW: 36, foolSuperEvoW: 90, emblemW: 26, ticoEvoBonusW: 26, foolOverdrawW: 38,
    root: { foolWashed: () => false, foolInHand: () => 1, hand: () => 6, emblemNames: () => new Set(), superEp: () => 2, ticoNormalEvolved: () => 0, foolNormalEvolved: () => 0, me: { deckCount: () => 25 } },
  });
  eq('愚者增幅：先手T6即便无纹章也严禁卖光最后1张琳库露 ⇒ 罚 26',
    fnFool({ turn: 6, mySeat: 'first', me: { health: 20, deckCount: 25, hand: [], board: [] }, opponent: { board: [] } }, [{ type: 'PLAY_CARD', cardId: 10534110 }]),
    -16);
  eq('愚者增幅：未洗10张且手握琳库露时，有2点超进化也严禁先超进非琳库露 ⇒ 1.5倍罚 60',
    fnFool({ turn: 7, mySeat: 'first', me: { health: 20, deckCount: 25, sepRemaining: 1, hand: [{ cardId: '10534110' }], board: [{ cardId: '10833110', superEvolved: true, attack: 6, health: 5 }] }, opponent: { board: [] } }, [{ type: 'EVOLVE', attackerIndex: 0, mode: 'super' }]),
    -50);
  eq('愚者增幅：普通进化琪可(10833110)解场刷增幅 ⇒ 奖励 +26',
    fnFool({ turn: 5, mySeat: 'first', me: { health: 20, deckCount: 25, hand: [{ cardId: '10534110' }], board: [{ cardId: '10833110', evolved: true, superEvolved: false, attack: 5, health: 4 }] }, opponent: { board: [] } }, [{ type: 'EVOLVE', attackerIndex: 0, mode: 'normal' }]),
    36);
  eq('愚者增幅：非必死时把普通进化浪费在琳库露(10534110)上 ⇒ 罚 26',
    fnFool({ turn: 5, mySeat: 'first', me: { health: 20, deckCount: 25, hand: [{ cardId: '10534110' }], board: [{ cardId: '10534110', evolved: true, superEvolved: false, attack: 3, health: 3 }] }, opponent: { board: [] } }, [{ type: 'EVOLVE', attackerIndex: 0, mode: 'normal' }]),
    -16);
  eq('愚者增幅：洗牌前手握琳库露且无大压力却提前打612余韵/小憩 ⇒ 罚 52',
    fnFool({ turn: 5, mySeat: 'first', me: { health: 20, deckCount: 24, hand: [{ cardId: '10534110' }], board: [] }, opponent: { board: [] } }, [{ type: 'PLAY_CARD', cardId: 10532120 }]),
    -42);
  eq('愚者增幅：琪可超进化打脸纹章不吃愚者核心 emblemW=26 加分',
    fnFool({ turn: 7, mySeat: 'first', me: { health: 20, deckCount: 25, hand: [{ cardId: '10534110' }], board: [], emblems: [{ name: '玛纳利亚文书官·琪可', expired: false }] }, opponent: { board: [] } }, []),
    10);
  const fnFoolPost = buildTeLeaf(base, {
    foolPostWashDrawW: 24, foolOverdrawW: 38,
    root: { foolWashed: () => true, me: { deckCount: () => 30 } },
  });
  eq('愚者增幅：洗入10张琳库露后安全抽2张牌（预计手牌6≤9）⇒ 奖励 +48',
    fnFoolPost({ turn: 8, mySeat: 'first', me: { health: 20, deckCount: 28, hand: [{}, {}, {}, {}], board: [] }, opponent: { board: [] } }, [{ type: 'PLAY_CARD', cardId: 10832110 }]),
    58);
  eq('愚者增幅：洗入10张琳库露后满手牌强抽2张（handNow=8 + deckCut=2 → 爆1张且下回合自然抽再爆1张）⇒ 安全+24、即时爆-38、次回合爆-21 = -25',
    fnFoolPost({ turn: 8, mySeat: 'first', me: { health: 20, deckCount: 28, hand: [{}, {}, {}, {}, {}, {}, {}, {}], board: [] }, opponent: { board: [] } }, [{ type: 'PLAY_CARD', cardId: 10832110 }]),
    -25);
  const fnFoolExtra = buildTeLeaf(base, {
    evolveWasteW: 48, ticoEvoBonusW: 26, foolInheritHoldW: 44, foolAroHoldW: 56, foolPostWashDrawW: 52, foolOverdrawW: 95,
    root: { foeTopThreat: () => 0, foeMaxHp: () => 20, foolWashed: () => false, foolInHand: () => 0, hand: () => 8, emblems: () => 0, ticoNormalEvolved: () => 0, foolNormalEvolved: () => 0, me: { deckCount: () => 20 } },
  });
  eq('愚者增幅：普通进化琪可豁免 evolveWasteW=48 且获 ticoEvoBonusW=+26',
    fnFoolExtra({ turn: 5, mySeat: 'first', me: { health: 20, evolvedThisTurn: true, deckCount: 20, hand: [], board: [{ cardId: '10833110', evolved: true, superEvolved: false, attack: 5, health: 4 }], emblems: [] }, opponent: { board: [] } }, [{ type: 'EVOLVE', attackerIndex: 0, mode: 'normal' }]),
    36);
  eq('愚者增幅：低压力无削上限空扔传承的意志 ⇒ 罚 44',
    fnFoolExtra({ turn: 4, mySeat: 'first', me: { health: 20, deckCount: 20, hand: [], board: [] }, opponent: { maxHealth: 20, board: [] } }, [{ type: 'PLAY_CARD', cardId: 10803310 }]),
    -34);
  eq('愚者增幅：低压力裸拍打光最后1张明越花·阿罗 ⇒ 罚 56',
    fnFoolExtra({ turn: 7, mySeat: 'first', me: { health: 20, deckCount: 20, hand: [{}, {}, {}], board: [] }, opponent: { maxHealth: 20, board: [] } }, [{ type: 'PLAY_CARD', cardId: 10534120 }]),
    -46);
  eq('愚者增幅：T7超进化已解禁却无愚者(紧急寻愚者模式)满手牌抽2张免爆牌重罚且获紧急寻核奖励',
    fnFoolExtra({ turn: 7, mySeat: 'first', me: { health: 20, deckCount: 18, hand: [{}, {}, {}, {}, {}, {}, {}, {}], board: [] }, opponent: { maxHealth: 20, board: [] } }, [{ type: 'PLAY_CARD', cardId: 10832110 }]),
    104);
  // 6) 浅模拟防跨分支魔力增幅穿透回归（legality.js forkSide 必须深拷贝 hand[i].counters）
  const stLeak = {
    turn: 6, mySeat: 'first', activePlayer: 'me',
    me: {
      health: 20, maxHealth: 20, resource: 6, maxResource: 6, deckCount: 25, board: [], amulets: [], emblems: [],
      hand: [
        { cardId: '10031310', name: '智慧光辉', cost: 1, originalCost: 1, type: 'spell', counters: {} },
        { cardId: '10834110', name: '恩爱的大地·坦忒拉&拉缇卡', cost: 6, originalCost: 6, type: 'follower', attack: 5, health: 5, counters: { spellboost: 5 } },
      ],
    },
    opponent: { health: 20, maxHealth: 20, board: [], amulets: [], emblems: [] },
  };
  const stLeakAfter = applyActionLocally(stLeak, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
  eq('浅模拟打法术后：子分支坦忒拉增幅 5→6，且绝不穿透污染原状态(仍为5)',
    stLeakAfter.me.hand[0].counters.spellboost * 10 + stLeak.me.hand[1].counters.spellboost, 65);
  const fnFoolWash20 = buildTeLeaf(base, {
    foolSuperEvoW: 90, foolReserveSuperW: 72,
    root: { foolWashed: () => true, foolAddedCount: () => 10, foolInHand: () => 0, me: { deckCount: () => 25 } },
  });
  eq('愚者增幅：已洗10张后第2颗超进化交给琳库露洗满20张 ⇒ 奖励 +81',
    fnFoolWash20({ turn: 8, mySeat: 'first', me: { health: 20, deckCount: 25, hand: [], board: [{ cardId: '10534110', superEvolved: true, attack: 4, health: 4 }] }, opponent: { board: [] } }, [{ type: 'EVOLVE', attackerIndex: 0, mode: 'super' }]),
    91);
  eq('愚者增幅：已洗10张但未洗满20张前，非必死时把第2颗超进化交给余韵/琪可 ⇒ 罚 72',
    fnFoolWash20({ turn: 8, mySeat: 'first', me: { health: 20, deckCount: 25, hand: [], board: [{ cardId: '10532120', superEvolved: true, attack: 5, health: 4 }] }, opponent: { board: [] } }, [{ type: 'EVOLVE', attackerIndex: 0, mode: 'super' }]),
    -62);

  // 7) v5 反空过 / 防爆牌 / 刷满增幅 0-1 费过牌规划 / 明越花&暴风破解大怪 专项回归
  const fnFoolV5 = buildTeLeaf(base, {
    foolPassPenaltyW: 84, foolPreWashHoldW: 42, foolOverdrawW: 110,
    foolAroHoldW: 48, foolBigClearW: 36, foolRestGateW: 34,
    foolPostWashDrawW: 52, foolCheapDrawPlanW: 28, foolHoldBigOnly: 1,
    root: {
      pp: () => 4, hasPlayable: () => true, foeBoardCount: () => 1,
      foeTopThreat: () => 4, foeBigUnits: () => 1,
      foolWashed: () => false, foolInHand: () => 1, hand: () => 5,
      restMaxSb: () => 2,
      me: { deckCount: () => 24 },
    },
  });
  eq('愚者增幅v5：T4 有牌可打且敌方站场时纯空过重罚 84+29=113',
    fnFoolV5({ turn: 4, mySeat: 'first', me: { health: 20, resource: 4, deckCount: 24, hand: [{ cardId: '10534110' }], board: [] }, opponent: { board: [{ attack: 4, health: 4 }] } }, []),
    -103);
  eq('愚者增幅v5：洗牌前手牌8张+抽1达9张(下回合自然抽必爆1张)防爆罚 61',
    fnFoolV5({ turn: 5, mySeat: 'first', me: { health: 20, resource: 0, deckCount: 23, hand: [{}, {}, {}, {}, {}, {}, {}, {}], board: [] }, opponent: { board: [] } }, [{ type: 'PLAY_CARD', cardId: 10031310 }]),
    -51);
  eq('愚者增幅v5：明越花·阿罗点杀 4/4 大怪豁免憋牌罚分并获解大怪奖励 +36',
    fnFoolV5({ turn: 6, mySeat: 'first', me: { health: 20, resource: 0, deckCount: 24, hand: [], board: [{ cardId: '10534120' }] }, opponent: { board: [] } }, [{ type: 'PLAY_CARD', cardId: 10534120 }]),
    46);
  const fnFoolV5Post = buildTeLeaf(base, {
    foolPostWashDrawW: 52, foolCheapDrawPlanW: 28, foolOverdrawW: 110,
    root: {
      pp: () => 6, hasPlayable: () => true, foolWashed: () => true,
      hand: () => 4, cheapBoostDrawReady: (cid) => (Number(cid) === 10833310 ? 1 : 0),
      me: { deckCount: () => 30 },
    },
  });
  eq('愚者增幅v5：洗牌后不爆牌打出刷满5增幅1费小憩(抽2)获安全抽+104及规划奖励+28',
    fnFoolV5Post({ turn: 8, mySeat: 'first', me: { health: 20, resource: 4, deckCount: 28, hand: [{}, {}, {}, {}], board: [] }, opponent: { board: [] } }, [{ type: 'PLAY_CARD', cardId: 10833310 }]),
    142);
  // 8) v5.1 动态减费识别与苍奏之四清大怪专项回归
  const tlDyn = makeTeLeaf(base, {
    comboW: 0, comboGateW: 0, drawW: 0, drawLowW: 0, drawOptionW: 0, cheapNoClearHoldBias: 0,
    foolPostWashDrawW: 52, foolCheapDrawPlanW: 28, foolOverdrawW: 110,
  });
  tlDyn.refresh({
    turn: 8, mySeat: 'first',
    me: { resource: 4, deckCount: 28, deckAddedCount: 10, hand: [{ cardId: '10832110', cost: 5, counters: { spellboost: 0 } }], board: [], amulets: [], emblems: [] },
    opponent: { board: [], maxHealth: 20, health: 20 },
  });
  const sSammyAfter = { turn: 8, mySeat: 'first', me: { health: 20, resource: 3, deckCount: 26, hand: [{}, {}, {}], board: [] }, opponent: { board: [] } };
  const valNoDiscount = tlDyn.valueFn(sSammyAfter, [{ type: 'PLAY_CARD', cardId: 10832110 }]);
  tlDyn.refresh({
    turn: 8, mySeat: 'first',
    me: { resource: 4, deckCount: 28, deckAddedCount: 10, hand: [{ cardId: '10832110', cost: 5, counters: { spellboost: 4 } }], board: [], amulets: [], emblems: [] },
    opponent: { board: [], maxHealth: 20, health: 20 },
  });
  const valWithDiscount = tlDyn.valueFn(sSammyAfter, [{ type: 'PLAY_CARD', cardId: 10832110 }]);
  eq('愚者增幅v5.1：makeTeLeaf 通过 counters.spellboost 识别已刷到1费的萨米&玛莉并触发 +28 规划奖励',
    valWithDiscount - valNoDiscount,
    28);
  const fnTatraClear = buildTeLeaf(base, {
    foolBigClearW: 36,
    root: { foeBigUnits: () => 2, me: { deckCount: () => 24 } },
  });
  eq('愚者增幅v5.1：苍奏之四(90034340)扫清敌方2只大怪获大怪清场奖励 +36',
    fnTatraClear({ turn: 7, mySeat: 'first', me: { health: 20, deckCount: 24, hand: [], board: [] }, opponent: { board: [] } }, [{ type: 'PLAY_CARD', cardId: 90034340 }]),
    46);

  // === 2026-12-03 拉拉土决策调优回归单测 ===
  // 1) applyDestroyOp 未指定目标时对敌方随从按威胁度选最大目标（6/6 优先于 1/4）
  {
    const selfSide = { board: [], amulets: [], emblems: [] };
    const foeSide = {
      board: [
        { uid: 'f14', name: '骸骨士兵', attack: 1, health: 4, maxHealth: 4, grants: [] },
        { uid: 'f66', name: '禁约恶魔', attack: 6, health: 6, maxHealth: 6, grants: [] },
      ],
      amulets: [],
      emblems: [],
    };
    const resDestroy = applyDamageOps(
      selfSide,
      foeSide,
      [{ op: 'destroy', to: 'enemyFollowerChosen', count: 1 }],
      null,
      ruleset,
    );
    eq('applyDestroyOp 无 chosenTarget 破坏敌方随从：优先破坏 6/6 而非 1/4',
      (resDestroy.foeDeaths[0]?.name === '禁约恶魔' ? 10 : 0) + foeSide.board.length,
      11);
  }

  // 2) drawFirstW：终局面完全相同下，先触发牌库抽牌（如魔女的炼金炉）得分严格高于后抽牌
  {
    const fnDrawFirst = buildTeLeaf(base, {
      drawFirstW: 1.5,
      root: { me: { deckCount: () => 25 } },
    });
    const endState = {
      turn: 5, mySeat: 'second',
      me: { health: 20, deckCount: 24, hand: [], board: [] },
      opponent: { health: 20, board: [] },
    };
    const drawFirstMove = [{ type: 'PLAY_CARD', cardId: '10031210' }, { type: 'PLAY_CARD', cardId: '10732110' }];
    const drawSecondMove = [{ type: 'PLAY_CARD', cardId: '10732110' }, { type: 'PLAY_CARD', cardId: '10031210' }];
    const vFirst = fnDrawFirst(endState, drawFirstMove);
    const vSecond = fnDrawFirst(endState, drawSecondMove);
    gt('drawFirstW：先抽牌再打其他牌 > 先打其他牌再抽牌', vFirst, vSecond);
    eq('drawFirstW：先抽牌正好加 1.5 分', vFirst - vSecond, 1.5);
  }

  // 3) sepSaveW：有 EP 时不对无 onSuperEvolve 单位浪费 SEP（含场上已有旧超进化单位时的增量判定）
  {
    const fnSepSave = buildTeLeaf(base, {
      sepSaveW: 16,
      root: { ep: () => 2, superEp: () => 2, superEvolvedEffectUnits: () => 1 },
    });
    const stOldSuper = {
      turn: 7, mySeat: 'second',
      me: {
        health: 20, epRemaining: 2, sepRemaining: 1, evolvedThisTurn: true,
        hand: [],
        board: [
          { cardId: '10732110', attack: 4, health: 2, superEvolved: true }, // 存量误标带超进化的旧单位（迷人怪兽无 onSuperEvolve，但测试已有带 onSuperEvolve 存量场景用真卡）
          { cardId: '10734110', attack: 6, health: 6, superEvolved: true }, // 本回合新超进化拉拉（仅 onEvolve 无 onSuperEvolve）
        ],
      },
      opponent: { board: [] },
    };
    // 测试存量有 onSuperEvolve（例如 10534110 琳库露）+ 本回合超进化拉拉（10734110）
    const stWithOldEff = {
      ...stOldSuper,
      me: {
        ...stOldSuper.me,
        board: [
          { cardId: '10534110', attack: 4, health: 4, superEvolved: true },
          { cardId: '10734110', attack: 6, health: 6, superEvolved: true },
        ],
      },
    };
    eq('sepSaveW：ep0=2 且场上已有 1 个旧 onSuperEvolve 超进化单位时，超进化拉拉依然触发罚 16',
      fnSepSave(stWithOldEff, [{ type: 'EVOLVE', attackerIndex: 1, cardId: '10734110', mode: 'super' }]),
      -6);
    const fnSepSaveNoEp = buildTeLeaf(base, {
      sepSaveW: 16,
      root: { ep: () => 0, superEp: () => 2, superEvolvedEffectUnits: () => 0 },
    });
    eq('sepSaveW：ep0=0 时不罚超进化拉拉',
      fnSepSaveNoEp(stOldSuper, [{ type: 'EVOLVE', attackerIndex: 1, cardId: '10734110', mode: 'super' }]),
      10);
  }

  // 4) epOverflowW：满 EP>=2 且挂 2 段审讯时，本回合交 SEP 而不交 EP 仍罚 0.5*epOverflowW
  {
    const fnEpOv = buildTeLeaf(base, {
      epOverflowW: 20,
      root: { emblems: () => 1, superEp: () => 2 },
    });
    const stSepBypass = {
      turn: 6, mySeat: 'second',
      me: {
        health: 20, epRemaining: 2, sepRemaining: 1, evolvedThisTurn: true,
        hand: [], board: [{ cardId: '10732110', attack: 7, health: 5, superEvolved: true }],
        emblems: [{ name: '诺茵华薇儿的审讯', expired: false, unfired: ['draw1', 'heal2'] }],
      },
      opponent: { board: [] },
    };
    eq('epOverflowW：满 EP=2 + 审讯 2 段，交 SEP 绕过普通进化仍罚半额 10',
      fnEpOv(stSepBypass, [{ type: 'EVOLVE', attackerIndex: 0, mode: 'super' }]),
      0);
  }

  // 5) lalaLowResDrawW 与 lalaDetectiveEmbW：T6+ 断资源缺核态触发，非缺核态不触发
  {
    const fnLowResOn = buildTeLeaf(base, {
      lalaLowResDrawW: 8, lalaDetectiveEmbW: 12,
      root: { lalaLowResNoCore: () => true, emblemNames: () => new Set(), me: { deckCount: () => 25 } },
    });
    const fnLowResOff = buildTeLeaf(base, {
      lalaLowResDrawW: 8, lalaDetectiveEmbW: 12,
      root: { lalaLowResNoCore: () => false, emblemNames: () => new Set(), me: { deckCount: () => 25 } },
    });
    const stDet = {
      turn: 6, mySeat: 'second',
      me: {
        health: 7, deckCount: 23, hand: [], board: [{ cardId: '11034110', evolved: true }],
        emblems: [{ name: '迷歌侦探·诺茵华薇儿', expired: false }],
      },
      opponent: { board: [] },
    };
    eq('lalaLowResDrawW(8) + lalaDetectiveEmbW(12)：缺核态抽 2 + 挂侦探纹章 ⇒ +28',
      fnLowResOn(stDet, []), 38);
    eq('lalaLowResDrawW / lalaDetectiveEmbW：非缺核态完全不触发 ⇒ 10',
      fnLowResOff(stDet, []), 10);
  }

  // 6) turn-ends.js 去重顺序隔离：先启动物证再打解谜旋律不被先打旋律废路 seen 碰撞剪掉
  {
    const stActOrder = {
      turn: 4, mySeat: 'second', activePlayer: 'me',
      me: {
        health: 20, maxHealth: 20, resource: 2, maxResource: 4,
        deckCount: 25, epRemaining: 0, sepRemaining: 0, evolvedThisTurn: true,
        board: [],
        hand: [
          { uid: 'h0', cardId: '11032310', name: '解谜旋律', cost: 1, originalCost: 1, type: 'spell', cardType: 'spell' },
        ],
        amulets: [
          { uid: 'a0', cardId: '90001210', name: '神域的物证', cardType: 'amulet', tribe: ['证据'], keywords: ['证据', '启动'], cost: 1, hasActivatedThisTurn: false, grants: [] },
        ],
        emblems: [],
      },
      opponent: {
        health: 20, maxHealth: 20,
        board: [
          { uid: 'f0', cardId: '90021120', name: '敌怪', attack: 2, health: 3, maxHealth: 3, grants: [] },
        ],
        amulets: [], emblems: [],
      },
    };
    const rootActOrder = {
      foeTopThreat: () => 3,
      hand: () => 1,
      emblems: () => 0,
      emblemNames: () => new Set(),
      me: { deckCount: () => 25 },
    };
    const valFnOrder = buildTeLeaf(
      (s) => 20 - (s.opponent?.board?.reduce((acc, u) => acc + (u.health > 0 ? u.attack : 0), 0) || 0),
      { activateBeforeQuestW: 16, root: rootActOrder },
    );
    const resOrder = enumerateTurnEnds(stActOrder, ruleset, {
      dedupe: 1,
      nodeCap: 5000,
      valueFn: valFnOrder,
      activateBeforeQuestW: 16,
    });
    const firstIsAct = resOrder.moves?.[0]?.type === 'ACTIVATE';
    ok('turn-ends 去重隔离：activateBeforeQuestW 下首步选 ACTIVATE(物证) 且接解谜旋律击杀敌怪(v=20)',
      firstIsAct && resOrder.value === 20 && resOrder.moves.some((m) => m.type === 'PLAY_CARD' && String(m.cardId) === '11032310'),
      `moves=${(resOrder.moves || []).map((m) => `${m.type}:${m.cardId ?? ''}`).join('->')} v=${resOrder.value}`);
  }

  // 7) 元素支配者(10533110)：2 土召唤两只 5/5 守护者巨像并进化 → 超进化元素支配者赋予 1 号位巨像【疾驰】且可直击主战者
  {
    const govCard = cards.byId('10533110');
    const stGov0 = {
      turn: 7, mySeat: 'first', activePlayer: 'me',
      me: {
        health: 20, maxHealth: 20, resource: 7, maxResource: 7,
        epRemaining: 2, sepRemaining: 2, evolvedThisTurn: false,
        board: [],
        hand: [{ ...govCard, cardId: '10533110', type: 'follower', cardType: 'follower', attack: 4, health: 4 }],
        amulets: [{ uid: 'sigGov', cardId: '90031210', name: '大地之魔片', cardType: 'amulet', tribe: ['土之印'], keywords: ['土之印'], stack: 2, cost: 1, grants: [] }],
        emblems: [],
      },
      opponent: { health: 20, maxHealth: 20, board: [], amulets: [], emblems: [] },
    };
    const stGov1 = applyActionLocally(stGov0, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
    const stGov2 = applyActionLocally(stGov1, { type: 'EVOLVE', attackerIndex: 0, mode: 'super' }, ruleset);
    const colossus1 = stGov2.me.board[1];
    const leaderAtk = enumerateActions(stGov2, ruleset).find(
      (a) => a.type === 'ATTACK' && a.attackerIndex === 1 && a.targetKind === 'LEADER',
    );
    const stGov3 = leaderAtk ? applyActionLocally(stGov2, leaderAtk, ruleset) : stGov2;
    ok('元素支配者超进化：1号位 5/5 守护者巨像获疾驰(canHitLeader)且可打脸 5 伤',
      stGov1.me.board.length === 3
      && colossus1?.evolved === true
      && (colossus1?.grants || []).includes('canHitLeader')
      && canHitLeader(colossus1)
      && Boolean(leaderAtk)
      && stGov3.opponent.health === 15,
      `hp=${stGov3.opponent.health}`);
  }

  // 8) epGainW：净赚 EP（审讯第 3 段回 1 EP）获 +10；满 EP 溢出不获分
  {
    const fnEpGain = buildTeLeaf(base, {
      epGainW: 10,
      root: { ep: () => 1 },
    });
    eq('epGainW：起手 EP=1 进化耗 1 并通过审讯回 1（终局 EP=1 > expected 0）⇒ +10',
      fnEpGain(
        { turn: 6, mySeat: 'second', me: { health: 20, epRemaining: 1, board: [{ evolved: true }] }, opponent: { board: [] } },
        [{ type: 'ACTIVATE', amuletIndex: 1 }, { type: 'EVOLVE', attackerIndex: 0, mode: 'normal' }],
      ),
      20);
    const fnEpGainFull = buildTeLeaf(base, {
      epGainW: 10,
      root: { ep: () => 2 },
    });
    eq('epGainW：起手 EP=2 未消耗进化溢出（终局 EP=2 === expected 2）⇒ 不给分(10)',
      fnEpGainFull(
        { turn: 6, mySeat: 'second', me: { health: 20, epRemaining: 2, board: [] }, opponent: { board: [] } },
        [{ type: 'ACTIVATE', amuletIndex: 1 }],
      ),
      10);
  }

  // 9) freeActivateW：迷歌侦探纹章 0 费首次启动获 +10，真实抽牌且手牌 < 8 额外 +Math.round(10*0.35)=+4；未启动得 0
  {
    const fnFreeAct = buildTeLeaf(base, {
      freeActivateW: 10,
      root: { emblemNames: () => new Set(['迷歌侦探·诺茵华薇儿']), me: { deckCount: () => 28 } },
    });
    const stActDraw = {
      turn: 6, mySeat: 'second',
      me: {
        health: 20, deckCount: 27, hand: [{}, {}, {}], board: [],
        emblems: [{ name: '迷歌侦探·诺茵华薇儿', expired: false }],
      },
      opponent: { board: [] },
    };
    eq('freeActivateW：挂侦探纹章启动抽 1（hand<8）⇒ +14',
      fnFreeAct(stActDraw, [{ type: 'ACTIVATE', amuletIndex: 1 }]),
      24);
    eq('freeActivateW：挂侦探纹章但未启动 ⇒ 0 增量(10)',
      fnFreeAct({ ...stActDraw, me: { ...stActDraw.me, deckCount: 28 } }, [{ type: 'PLAY_CARD', handIndex: 0 }]),
      10);
  }

  // 10) phiVector x.myEmblemCount 对消耗型审讯纹章按 0.25 计权、永久纹章按 1.0 计权
  {
    const embIdx = PHI_VECTOR_NAMES.indexOf('x.myEmblemCount');
    const pv = phiVector({
      turn: 6,
      me: {
        health: 20, maxHealth: 20, hand: [], board: [], amulets: [],
        emblems: [
          { name: '诺茵华薇儿的审讯', expired: false },
          { name: '迷歌侦探·诺茵华薇儿', expired: false },
        ],
      },
      opponent: { health: 20, maxHealth: 20, board: [], amulets: [], emblems: [] },
    });
    eq('phiVector x.myEmblemCount：审讯(0.25) + 侦探(1.0) = 1.25', pv[embIdx], 1.25);
  }

  // 11) 守方【毁灭/必杀】反杀：4/6 撞 2/1 destroy 同样阵亡；带 immuneDestroy 时存活
  {
    const stClashNormal = {
      turn: 5, mySeat: 'first', activePlayer: 'me',
      me: {
        health: 20, maxHealth: 20, resource: 0, maxResource: 5,
        board: [{ uid: 'a0', name: '迷歌侦探', type: 'follower', cardType: 'follower', attack: 4, health: 6, maxHealth: 6, canAttack: true, grants: [], tempGrants: [] }],
        hand: [], amulets: [], emblems: [],
      },
      opponent: {
        health: 20, maxHealth: 20,
        board: [{ uid: 'd0', name: '干练的死神·蜜诺', type: 'follower', cardType: 'follower', attack: 2, health: 1, maxHealth: 1, grants: ['destroy'] }],
        amulets: [], emblems: [],
      },
    };
    const resDead = applyActionLocally(stClashNormal, { type: 'ATTACK', attackerIndex: 0, targetKind: 'UNIT', targetIndex: 0 }, ruleset);
    eq('守方【毁灭/必杀】反杀：4/6 撞 2/1[destroy] 双方同时阵亡', resDead.me.board.length * 10 + resDead.opponent.board.length, 0);

    const stClashImmune = {
      ...stClashNormal,
      me: {
        ...stClashNormal.me,
        board: [{ uid: 'a0', name: '迷歌侦探', type: 'follower', cardType: 'follower', attack: 4, health: 6, maxHealth: 6, canAttack: true, superEvolved: true, grants: [], tempGrants: ['immuneDestroy'] }],
      },
    };
    const resSurv = applyActionLocally(stClashImmune, { type: 'ATTACK', attackerIndex: 0, targetKind: 'UNIT', targetIndex: 0 }, ruleset);
    eq('守方【毁灭/必杀】遇超进化免破坏：攻击方 4/4 存活且敌死', resSurv.me.board.length * 10 + resSurv.opponent.board.length, 10);
  }
}

console.log('\n=== 回合末伤害投影（冰界鹿王 10714120）===');
{
  const deer = u(6, 5, { cardId: 10714120 });
  eq('deerEotPool：存活鹿王攻击力之和', deerEotPool([deer, deer]), 12);
  eq('被沉默的鹿王不产池', deerEotPool([{ ...deer, silenced: true }]), 0);
  eq('已死鹿王不产池', deerEotPool([u(6, 0, { cardId: 10714120 })]), 0);

  const foe = [u(4, 4), u(2, 2)];
  const hp = projectEotFoeHealth(foe, 6);
  ok('6 点按登场顺序扫掉 4/4 与 2/2', Array.isArray(hp) && hp.join(',') === '0,0',
    `hp=[${hp}]`);
  eq('投影后敌场攻 = 0', projectedFoeAtk(foe, 6), 0);
  eq('无伤害时不投影（返回 null）', projectEotFoeHealth(foe, 0), null);

  const bar = [u(6, 6, { grants: ['barrier'] })];
  ok('屏障白挡一点：6/6 只吃 5 点剩 1', projectEotFoeHealth(bar, 6).join(',') === '1');
  const imm = [u(6, 3, { grants: ['immuneDamage'] })];
  ok('免伤单位吞掉整池伤害', projectEotFoeHealth(imm, 6).join(',') === '3');

  // ①/⑬：有鹿王的路线按「回合末扫完之后」的场面计价。
  const root = { bigCount: () => 2, hand: () => 0, foeHp: () => 20 };
  const f = buildTeLeaf(base, { bigLeftW: 1, halfClearW: 8, root });
  const withDeer = { ...st({ foeBoard: foe, meBoard: [deer] }), activePlayer: 'me' };
  const noDeer = { ...st({ foeBoard: foe, meBoard: [] }), activePlayer: 'me' };
  const vDeer = f(withDeer);
  const vNoDeer = f(noDeer);
  gt('鹿王扫场后 ①/①-b 不再罚（叶值更高）', vDeer, vNoDeer, `（${vDeer} vs ${vNoDeer}）`);

  // 已翻面（END_TURN 早结算过）时不能重复投影。
  const after = { ...withDeer, activePlayer: 'opponent' };
  eq('翻面后不再投影（与无鹿王同分）', f(after), vNoDeer);

  // opponentSwing：鹿王扫场后不再被判必死。
  const risky = { ...st({ foeBoard: foe, meBoard: [deer], meHp: 5 }), activePlayer: 'me' };
  const sw = opponentSwing(risky);
  ok('opponentSwing：鹿王扫场后不判必死', sw.lethal === false, `gain=${sw.gain}`);
  ok('没有 activePlayer 时退回原始场面（6 攻打 5 血必死）',
    opponentSwing({ ...risky, activePlayer: undefined }).lethal === true);
}

console.log('\n=== 全关时必须原样返回 baseFn（A7 逐位不变）===');
{
  ok('全参为 0 ⇒ 返回同一函数引用', buildTeLeaf(base, {}) === base);
  ok('threat 参数不算「开」（只调阈值不应改变 A7）',
    buildTeLeaf(base, { minThreat: 99, persistMul: 5 }) === base);
}

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：通过 ${pass}，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
