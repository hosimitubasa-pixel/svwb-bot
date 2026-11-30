// 冒烟测试：「土之印+N」在无载体时必须生成一张土之印护符（用户裁定）。
// 覆盖四种情形：空场生成 / 已有时累加 / 堆叠被扣到 0 的残留护符 / 场地满时不生成。
import { readFileSync } from 'node:fs';
import { addEarthSigil, earthSigilTotal, earthSigilKeyword, consumeEarthSigil } from '../../src/core/dynamic.js';

const ruleset = JSON.parse(readFileSync(new URL('../../data/rulesets/svwb.json', import.meta.url), 'utf8'));
const kw = earthSigilKeyword(ruleset);
console.log('keyword =', kw, '| sigil 模板 =', JSON.stringify(ruleset.counters.earthRite.sigil));

const p = (extra = {}) => ({ board: [], amulets: [], ...extra });
let pass = 0;
let fail = 0;
const check = (label, got, want) => {
  const ok = got === want;
  if (ok) pass += 1; else fail += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: got=${got} want=${want}`);
};

// 1) 空场 +4 ⇒ 生成一张护符，stack=4
const a = p();
const r1 = addEarthSigil(a, 4, kw, ruleset);
check('空场生成护符数', a.amulets.length, 1);
check('空场生成 stack', a.amulets[0]?.stack, 4);
check('earthSigilTotal', earthSigilTotal(a, kw), 4);
check('生成物 cardId', a.amulets[0]?.cardId, '90031210');
check('生成物 cardType', a.amulets[0]?.cardType, 'amulet');
check('added 回报', r1.added, 4);

// 2) 已有载体再 +1 ⇒ 累加，不新铺
addEarthSigil(a, 1, kw, ruleset);
check('累加后护符数', a.amulets.length, 1);
check('累加后 total', earthSigilTotal(a, kw), 5);

// 3) 连续两次 delta:1（effects 里写成数组时的形态）⇒ 一张护符 stack=2
const b = p();
addEarthSigil(b, 1, kw, ruleset);
addEarthSigil(b, 1, kw, ruleset);
check('连续+1 护符数', b.amulets.length, 1);
check('连续+1 total', earthSigilTotal(b, kw), 2);

// 4) 堆叠被土之秘术消耗到 0 后残留的护符：应优先在它上面累加，而不是新铺
const c = p();
addEarthSigil(c, 2, kw, ruleset);
const consumed = consumeEarthSigil(c, 2, kw);
console.log('   消耗结果 =', JSON.stringify(consumed), '| 剩余护符 =', c.amulets.length);
const before = c.amulets.length;
addEarthSigil(c, 3, kw, ruleset);
check('消耗后再加：护符数不增加', c.amulets.length, Math.max(before, 1));
check('消耗后再加：total', earthSigilTotal(c, kw), 3);

// 5) 场地满（随从+护符 = 5）⇒ 不生成
const d = p({ board: [{ uid: 'u1' }, { uid: 'u2' }, { uid: 'u3' }, { uid: 'u4' }, { uid: 'u5' }] });
const r5 = addEarthSigil(d, 4, kw, ruleset);
check('场地满时护符数', d.amulets.length, 0);
check('场地满时 added', r5.added, 0);

// 6) 模板未声明 ⇒ 保留旧的空操作方向（不凭空造）
const rs2 = JSON.parse(JSON.stringify(ruleset));
delete rs2.counters.earthRite.sigil;
const e = p();
const r6 = addEarthSigil(e, 4, kw, rs2);
check('无模板时不生成', e.amulets.length, 0);
check('无模板时 added', r6.added, 0);

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
