/**
 * 斩杀窗口的**结构性不变性**验证：窗口外的局面，开关这个选项必须逐位相同。
 *
 * 依据是代码结构：`planClear` 把 `lethalWindow: cfg.lethalMode ? inLethalRange(...) : false`
 * 挂进 ctx，`clearPlanValue` 只在 `ctx?.lethalWindow` 为真时才碰那两项。
 * 所以对 `lethalMode=0` 与 `lethalMode=1 且不进窗口` 两种情形，叶值函数是**同一个函数**，
 * 输出必然逐位一致。这个脚本把「必然」变成可核查的数字。
 *
 * 用法：node tools/train/tmp_lethal_invariant.mjs [--file logs/scenes_all_vs39.json] [--node-cap 3000]
 */
import { readFileSync } from 'node:fs';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { inLethalRange } from '../../src/decide/lethal.js';
import { planClear, comboGateOfCard } from '../../src/decide/clear-plan.js';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
};
const FILE = arg('file', 'logs/scenes_all_vs39.json');
const NODE_CAP = Number(arg('node-cap', 3000)) || 3000;

const ruleset = await loadRuleset();
loadCards();
const cardsMod = await import('../../src/knowledge/cards.js');
const cardsArr = cardsMod.CARDS ?? cardsMod.default?.CARDS ?? [];
const cardsById = new Map();
for (const c of cardsArr) if (c?.id != null) cardsById.set(String(c.id), c);
if (cardsById.size === 0) {
  const raw = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
  for (const c of Array.isArray(raw) ? raw : Object.values(raw)) {
    if (c?.id != null) cardsById.set(String(c.id), c);
  }
}

const j = JSON.parse(readFileSync(FILE, 'utf8'));
const arr = Array.isArray(j) ? j : (j.scenes || j.items || []);
const items = arr.filter((x) => x?.state);

const inferGate = (st) => {
  let g = 0;
  for (const c of st?.me?.hand ?? []) {
    const v = Number(comboGateOfCard(cardsById.get(String(c?.cardId ?? c?.id))) ?? 0) || 0;
    if (v > g) g = v;
  }
  return g;
};

const sig = (p) => JSON.stringify({ i: p.index, m: p.moves, v: Math.round(p.value) });

let inWin = 0;
let outWin = 0;
let inChanged = 0;
let violations = 0;
let sameValue = 0;
const bad = [];
const changedIn = [];
for (const it of items) {
  const st = it.state;
  if (!st) continue;
  const gate = inferGate(st);
  const isWin = inLethalRange(st, ruleset, 0);
  let A;
  let B;
  try {
    A = planClear(st, ruleset, { gate, cardsById, plan: { nodeCap: NODE_CAP } });
    B = planClear(st, ruleset, {
      gate,
      cardsById,
      plan: { nodeCap: NODE_CAP, lethalMode: 1, lethalWinBonus: 5000, lethalFaceWeight: 0 },
    });
  } catch (e) {
    console.log(`${it.id} ERR ${e?.message}`);
    continue;
  }
  const same = sig(A) === sig(B);
  if (isWin) {
    inWin += 1;
    if (!same) {
      inChanged += 1;
      changedIn.push(it.id);
    } else {
      sameValue += 1;
    }
  } else {
    outWin += 1;
    if (!same) {
      violations += 1;
      bad.push({ id: it.id, a: sig(A), b: sig(B) });
    }
  }
}

console.log(`局面 ${items.length}  nodeCap ${NODE_CAP}`);
console.log(`窗口内 ${inWin}：输出变化 ${inChanged}，无变化 ${sameValue}`);
console.log(`窗口外 ${outWin}：输出变化 ${violations}  ${violations === 0 ? '✅ 结构性不变性成立' : '❌ 违约！'}`);
if (bad.length) {
  for (const b of bad.slice(0, 5)) console.log(`  ${b.id}\n    A ${b.a}\n    B ${b.b}`);
}
if (changedIn.length) console.log(`\n窗口内被改写的局面：${changedIn.join(' ')}`);
