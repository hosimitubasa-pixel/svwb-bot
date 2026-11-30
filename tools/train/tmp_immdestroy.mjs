// 定向验证：【超进化当回合免破坏】标记 immuneDestroy 是否真的挡住效果破坏。
//
// 只测一个收口点（core/damage.js 的 applyDestroyOp），因为另外两处（必杀判定
// mock-game.js L2182 / legality.js L1500）读的是同一个 hasGrant(grants ∪ tempGrants)，
// 只要标记存在就同口径生效。
//
// 用法：node tools/train/tmp_immdestroy.mjs
import { applyDamageOps } from '../../src/core/damage.js';
import { SUPER_EVOLVE_IMMUNE } from '../../src/core/states.js';

const mk = (name, tempGrants) => ({
  id: name,
  name,
  attack: 2,
  health: 2,
  maxHealth: 2,
  grants: [],
  tempGrants,
  evolved: true,
  superEvolved: true,
});

const run = (label, tempGrants) => {
  const plain = mk('普通妖精', []);
  const imm = mk('超进化鹿王', tempGrants);
  const self = { board: [], amulets: [], hand: [], leader: { hp: 20 } };
  const foe = { board: [plain, imm], amulets: [], hand: [], leader: { hp: 20 } };
  applyDamageOps(self, foe, [{ op: 'destroy', to: 'enemyFollowerAll' }], null, null, {});
  const alive = foe.board.filter((u) => (Number(u.health) || 0) > 0 && u.destroyed !== true);
  const names = alive.map((u) => u.name).join(',') || '(无)';
  console.log(`${label}: 存活 = ${names}`);
  return alive.length;
};

console.log(`SUPER_EVOLVE_IMMUNE = ${SUPER_EVOLVE_IMMUNE}`);
const n1 = run('对照组 普通妖精            ', []);
const n2 = run('实验组 超进化(免伤+免破坏)', ['immuneDamage', 'immuneDestroy']);
const n3 = run('旧行为 超进化(仅免伤)     ', ['immuneDamage']);

const ok = n1 === 0 && n2 === 1 && (SUPER_EVOLVE_IMMUNE ? n3 === 0 : n3 === 0);
console.log(ok ? '\n✓ 免破坏生效：普通随从被破坏，超进化随从存活' : '\n✗ 结果不符预期');
