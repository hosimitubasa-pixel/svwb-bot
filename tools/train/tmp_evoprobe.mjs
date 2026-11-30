// ⑨/⑩ 单元级探针：直接喂构造状态给 `buildTeLeaf`，看「进化目标质量」这一项是否真的给分。
//
// 为什么不用棋谱验证：A7 与 A4 的赢负差异是基线就有的（原 8-seed 里 A4≠A7 的局本来就有），
// 跑 `tmp_pairdiff` 看到「差异局 2 局」**证明不了** ⑨ 生效——那是 A7 本身就有的分叉。
// 真正的证据只能是把叶值函数单独拎出来、固定状态、只改目标单位，看 d 有没有动。
//
// 用法：node tools/train/tmp_evoprobe.mjs
import { buildTeLeaf } from '../../src/decide/te-leaf.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { makeLeaderHealNames, foeHealScore } from '../../src/decide/evolve-target.js';

const cards = loadCards();
// 卡名 → 卡，用来反查「这张卡的 onEvolve 是什么」，顺便确认探针用的 id 真存在。
const byId = new Map();
for (const c of cards.cards ?? []) {
  const id = c?.id ?? c?.cardId;
  if (id != null) byId.set(String(id), c);
}

const unit = (cardId, { evolved = false, superEvolved = false, atk = 3, health = 3, keywords = [] } = {}) => ({
  cardId, evolved, superEvolved, atk, health, maxHealth: health, keywords: [...keywords],
});

// 探针用到的四只（全部来自 deck 142，全部在卡表里存在）：
//   10714110 操量的安纳提玛·达斯特迪兹 —— `onEvolve`（换纹章）
//   10914110 烟管的罪人·曲千代        —— 疾驰 + `onSuperEvolve`
//   10912110 根延潜伏者                —— 白板（连击门槛不是进化效果）
//   90011110 妖精                      —— 1/1 突进 token
const ID = { 安纳提玛: '10714110', 曲千代: '10914110', 根延潜伏者: '10912110', 妖精: '90011110' };
for (const [k, id] of Object.entries(ID)) {
  const c = byId.get(id);
  console.log(`  卡表校验 ${k} ${id} ⇒ ${c ? `存在「${c.name}」` : '**缺失**'}`);
}

/** 造一个最小 state：我方场上只有 `board`，其余按「T5、敌血 20、无敌场」摆。 */
const mkState = (board, { evolvedThisTurn = true, turn = 5 } = {}) => ({
  turn,
  me: {
    board,
    hand: [],
    deckCount: 30,
    health: 20,
    evolvedThisTurn,
    epRemaining: 1,
    counters: { combo: 1 },
    emblems: [],
    extraPp: { uses: 0 },
  },
  opponent: { board: [], health: 20, cemetery: { names: [] } },
});

/**
 * 跑一对：`evolveTargetW=0`（关）与 `=w`（开），返回两次叶值。
 * `root.evolvedUnits` 固定返 0 ⇒ 「起点场上 0 只已进化」，于是本次 `evolved===true` 的单位
 * 全被算成「本回合新增」——正是 ⑨ 想认的那种局面。
 */
function probe(label, board, { w = 4, foeHealPivot = 1, foeHealNames = null, foeCemetery = [] } = {}) {
  const st = mkState(board);
  st.opponent.cemetery.names = [...foeCemetery];
  const tbl = foeHealNames ?? healNames;
  const mk = (evolveTargetW) => buildTeLeaf(() => 0, {
    evolveTargetW,
    foeHealPivot,
    foeHealNames: tbl,
    // 只留下 ⑨ 需要的项：其余权重全 0，保证差值只可能来自 ⑨。
    lethal: 1000,
    root: { evolvedUnits: () => 0, me: { deckCount: () => 30 } },
  });
  const off = mk(0)(st, []);
  const on = mk(w)(st, []);
  const heal = foeHealScore(st.opponent, tbl);
  // 叶值返回 `v - d`，⑨ 是奖励（d 为负）⇒ 奖励分 = on - off。
  console.log(
    `${label.padEnd(40)} off=${off.toFixed(2)} on=${on.toFixed(2)} 奖励=${(on - off).toFixed(2)}`
    + `  foeHeal=${heal.toFixed(2)}`,
  );
  return on - off;
}

console.log('\n=== ⑨ 进化目标质量 ===');
const healNames = makeLeaderHealNames(cards.cards);
console.log(`回血表 ${healNames.size} 张：${[...healNames].map(([n, w]) => `${n}×${w}`).join('、') || '（空）'}\n`);

const A = probe('进化 安纳提玛（onEvolve）', [unit(ID.安纳提玛, { evolved: true })]);
const B = probe('进化 根延潜伏者（白板）', [unit(ID.根延潜伏者, { evolved: true })]);
const C = probe('进化 曲千代（疾驰+SEVO，对手无回血）', [unit(ID.曲千代, { evolved: true, keywords: ['疾驰'] })]);
const D = probe('进化 妖精（突进，对手无回血）', [unit(ID.妖精, { evolved: true, atk: 1, health: 1, keywords: ['突进'] })]);
// ⑩：同一只曲千代，把对手墓地塞满回血卡（deck 39 的「转动的《命运之轮》·斯洛士」×2 ⇒ 权重 1/3 各一，
// 再补洞 86/81 的真回血卡凑到 pivot 以上），看疾驰项是否被清零。
const HEAL_PILE = ['转动的《命运之轮》·斯洛士', '转动的《命运之轮》·斯洛士',
  '骁勇骑士', '真王之刃·黄金骑士'];
const E = probe('进化 曲千代（对手回血多）', [unit(ID.曲千代, { evolved: true, keywords: ['疾驰'] })],
  { foeCemetery: HEAL_PILE });
const F = probe('进化 安纳提玛（对手回血多）', [unit(ID.安纳提玛, { evolved: true })],
  { foeCemetery: HEAL_PILE });

console.log('\n=== 判定 ===');
const ok = [
  ['A>0 安纳提玛进化学到分', A > 0],
  ['B=0 白板学历到 0 分', B === 0],
  ['C>0 无回血时疾驰加分', C > 0],
  ['D>0 无回血时突进加分', D > 0],
  ['E<C 回血多时疾驰降权', E < C],
  ['F=A 回血多不影响 onEvolve 项', Math.abs(F - A) < 1e-9],
  ['C>A 疾驰+超进化双效果 > 只有进化效果', C > A],
];
for (const [k, v] of ok) console.log(`  ${v ? '✓' : '✗'} ${k}`);
const bad = ok.filter(([, v]) => !v);
console.log(bad.length ? `\n${bad.length} 项未过` : '\n全部通过');
process.exitCode = bad.length ? 1 : 0;
