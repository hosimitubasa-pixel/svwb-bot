// 动作空间审计：哪些「未实现的动作类型」有数据支撑，哪些只是空壳。
//
// 目的：P0（补完动作空间）不能凭空造动作。枚举出一个分支却没有真实结算，
// 只会让候选表变长、评分变成噪声。所以先量清楚：每一类动作背后，
// 卡库到底提供了多少可执行的声明。
import { loadCards } from '../src/knowledge/cards.js';

const { cards } = await loadCards();
const kwOf = (c) => new Set(c.keywords ?? []);
const hasEff = (c) => Boolean(c.effects && Object.keys(c.effects).length > 0);

const probes = ['融合', '启动', '模式', '爆能强化', '土之秘术', '吟唱', '入场曲', '进化时', '谢幕曲', '连击', '奥义'];
console.log('关键词\t卡数\t有effects\t有evoText\t类型分布');
for (const k of probes) {
  const hit = cards.filter((c) => kwOf(c).has(k));
  const types = [...new Set(hit.map((c) => c.type))].join('/') || '-';
  const evo = hit.filter((c) => c.evoText).length;
  console.log(`${k}\t${hit.length}\t${hit.filter(hasEff).length}\t${evo}\t${types}`);
}

// effects 的第一层键 & onPlay 里的 target 形状
const onPlayTargets = new Map();
let onPlayCards = 0;
for (const c of cards) {
  const dmg = c.effects?.onPlay?.damage;
  if (!dmg) continue;
  onPlayCards += 1;
  const arr = Array.isArray(dmg) ? dmg : [dmg];
  for (const x of arr) {
    const t = typeof x === 'object' && x !== null ? (x.target ?? x.to ?? '?') : `scalar:${x}`;
    const cnt = typeof x === 'object' && x !== null ? (x.count ?? '-') : '-';
    const key = `${t}  count=${cnt}`;
    onPlayTargets.set(key, (onPlayTargets.get(key) ?? 0) + 1);
  }
}
console.log(`\nonPlay.damage 卡数 ${onPlayCards}，target 分布：`);
for (const [k, n] of [...onPlayTargets].sort((a, b) => b[1] - a[1])) console.log(`${String(n).padStart(4)}  ${k}`);

// 需要「选目标」的动作能派生多少个分支：count>1 的卡才是密度来源
const needChoice = cards.filter((c) => {
  const arr = [].concat(c.effects?.onPlay?.damage ?? []);
  return arr.some((x) => x && typeof x === 'object' && ['enemyFollowerChosen', 'enemyFollowerRandom'].includes(x.target) && (x.count ?? 1) > 1);
});
console.log(`\n「选 N 个目标」可派生多分支的卡：${needChoice.length} 张`);

// 卡库字段清单（确认没有 onActivate / fusion / mode 这类声明位）
const keyBag = new Map();
for (const c of cards) for (const k of Object.keys(c)) keyBag.set(k, (keyBag.get(k) ?? 0) + 1);
console.log('\n卡库顶层字段：');
console.log([...keyBag].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}:${n}`).join('  '));

const effKeyBag = new Map();
for (const c of cards) for (const k of Object.keys(c.effects ?? {})) effKeyBag.set(k, (effKeyBag.get(k) ?? 0) + 1);
console.log('\neffects 顶层键：', [...effKeyBag].map(([k, n]) => `${k}:${n}`).join('  ') || '(无)');

// 融合 / 启动 / 模式的卡，现有 effects 长什么样
for (const k of ['融合', '启动', '模式', '爆能强化', '土之秘术']) {
  const hit = cards.filter((c) => kwOf(c).has(k)).slice(0, 3);
  console.log(`\n【${k}】样本：`);
  for (const c of hit) {
    console.log(`  ${c.name} cost=${c.cost} type=${c.type} effects=${JSON.stringify(c.effects ?? null).slice(0, 120)}`);
    console.log(`     text=${(c.text ?? '').slice(0, 90)}`);
  }
}
