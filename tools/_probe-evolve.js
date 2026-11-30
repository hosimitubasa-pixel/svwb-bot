// 验证进化 / 超进化的实际落地效果：突进、数值、回合门槛、每回合一次。
import { createMockState } from '../src/adapter/mock.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { enumerateActions, applyActionLocally } from '../src/core/legality.js';

const ruleset = await loadRuleset();
const evos = (s) => enumerateActions(s, ruleset).filter((a) => a.type === 'EVOLVE');
const show = (a) => `${a.mode}#${a.attackerIndex}`;
const marks = (names) => names.flatMap((n) => ruleset.grantsOf?.(n) ?? []);

// --- 1 / 2. T5 先攻：进化开放、超进化未开放 ---
let s = createMockState();
console.log(`[1] T5 先攻  EP=${s.me.epRemaining} SEP=${s.me.sepRemaining}`);
console.log(`    可枚举 EVOLVE：${evos(s).map(show).join(', ') || '（无）'}`);

const act = evos(s).find((a) => a.mode === 'normal');
const b1 = { ...s.me.board[act.attackerIndex] };
const s1 = applyActionLocally(s, act, ruleset);
const u1 = s1.me.board[act.attackerIndex];
console.log(`[2] 普通进化 ${b1.name}：${b1.attack}/${b1.health} → ${u1.attack}/${u1.health}`);
console.log(`    grants=${JSON.stringify(u1.grants)}  canAttack=${u1.canAttack}  evolved=${u1.evolved}`);
console.log(`    EP ${s.me.epRemaining} → ${s1.me.epRemaining}  本回合已进化=${s1.me.evolvedThisTurn}`);
console.log(`    进化后还能再 EVOLVE：${evos(s1).map(show).join(', ') || '（无，符合每回合 1 次）'}`);

// --- 3. T7 先攻：超进化开放 ---
let s2 = createMockState();
s2.turn = 7;
console.log(`\n[3] T7 先攻  可枚举 EVOLVE：${evos(s2).map(show).join(', ')}`);
const sup = evos(s2).find((a) => a.mode === 'super');
const b2 = { ...s2.me.board[sup.attackerIndex] };
const s2c = applyActionLocally(s2, sup, ruleset);
const u2 = s2c.me.board[sup.attackerIndex];
console.log(`    超进化 ${b2.name}：${b2.attack}/${b2.health} → ${u2.attack}/${u2.health}`);
console.log(`    grants=${JSON.stringify(u2.grants)}  canAttack=${u2.canAttack}`);
console.log(`    SEP ${s2.me.sepRemaining} → ${s2c.me.sepRemaining}`);

// --- 4. T4 先攻：进化未开放 ---
let s3 = createMockState();
s3.turn = 4;
console.log(`\n[4] T4 先攻  可枚举 EVOLVE：${evos(s3).map(show).join(', ') || '（无，符合先攻 T5 才开）'}`);

// --- 5. T6 后攻：超进化开放 ---
let s4 = createMockState();
s4.turn = 6;
s4.mySeat = 'second';
console.log(`[5] T6 后攻  可枚举 EVOLVE：${evos(s4).map(show).join(', ')}（后攻 T6 开超进化）`);

// --- 6. ruleset 声明 → 场面标记的翻译链 ---
const evo = ruleset.evolution;
console.log(`\n[6] ruleset 声明 → 场面标记：`);
console.log(`    进化    ${JSON.stringify(evo.evolve.grants)} → ${JSON.stringify(marks(evo.evolve.grants))}`);
console.log(`    超进化  ${JSON.stringify(evo.superEvolve.grants)} → ${JSON.stringify(marks(evo.superEvolve.grants))}`);
