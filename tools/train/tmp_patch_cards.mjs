// 幂等补丁：给 data/cards/sv-cards.json 的 3 张卡补上缺失的 effects 片段。
//
// 为什么不走 tools/wb/build-cards.js 重建：实测重建会让 200+ 张卡已提取的 effects
// 变回 null（10011120 流浪兽人、10021310 女仆的礼仪 等），因为当前 sv-cards.json
// 的提取结果比 build-cards 的输出更全。重建 = 破坏牌库，所以只做定点浅合并。
//
// 补的三张卡（卡面正文 vs 原 effects）：
//   11032110 无聊顾问   卡面「自己【启动】护符时，回复自己的主战者1点生命值」→ 缺 heal
//   11034110 迷歌侦探   卡面「自己【启动】护符时，对对手随机1个随从造成3点伤害」→ 缺 damage
//   10833310 钢铁的小憩 卡面「若X为5或以上，则回复主战者2点生命值。回复自己2点能量点」→ 缺 heal+restore
//   10131320 暴风破     卡面「选择对手的战场上的1个随从，对其造成X点伤害」→ 缺 onPlay.damage
//                        （只有 effects.x，所以引擎既不知道它要选目标、也不会造成伤害，
//                          结果 t1 空场照样被当 1 费空过打出去）
//
// 用法：node tools/train/tmp_patch_cards.mjs [--dry]
import fs from 'node:fs';

const P = 'data/cards/sv-cards.json';
const DRY = process.argv.includes('--dry');

const ALLY_ACTIVATE = {
  '11032110': { heal: [{ to: 'selfLeader', amount: 1 }] },
  '11034110': { damage: [{ to: 'enemyFollowerRandom', count: 1, amount: 3 }] },
};
const X5 = { src: 'counter', key: 'spellboost', min: 5 };

const raw = fs.readFileSync(P, 'utf8');
const arr = JSON.parse(raw);
const eol = raw.endsWith('\n') ? '\n' : '';

function patch(c) {
  const id = String(c.id);
  const e = c.effects ?? {};
  if (ALLY_ACTIVATE[id]) {
    const want = ALLY_ACTIVATE[id];
    const cur = e.onAllyActivate?.ally ?? {};
    // 幂等：目标 op 已存在且内容一致就原样返回
    if (JSON.stringify(cur) === JSON.stringify(want)) return null;
    return {
      ...e,
      onAllyActivate: { ...(e.onAllyActivate ?? {}), ally: want },
    };
  }
  if (id === '10131320') {
    // X 由 effects.x 声明（base 2，每 1 次【魔力增幅】+1）。法术没有 selfUnit，
    // 所以数值走 amountSpec 的 cardX，由结算期按这张牌自己的计数器现算
    // （见 core/damage.js 的 cardX 分支）。
    const want = [{ to: 'enemyFollowerChosen', count: 1, amountSpec: { ref: 'cardX' } }];
    if (JSON.stringify(e.onPlay?.damage) === JSON.stringify(want)) return null;
    return { ...e, onPlay: { ...(e.onPlay ?? {}), damage: want } };
  }
  if (id === '10833310') {
    const op = e.onPlay ?? {};
    if (op.heal && op.restore) return null;
    return {
      ...e,
      onPlay: {
        ...op,
        heal: [{ to: 'selfLeader', amount: 2, gate: { ...X5 } }],
        restore: [{ what: 'pp', amount: 2, gate: { ...X5 } }],
      },
    };
  }
  return null;
}

const touched = [];
for (const c of arr) {
  const next = patch(c);
  if (next) {
    c.effects = next;
    touched.push(`${c.id} ${c.name}`);
  }
}

if (touched.length === 0) {
  console.log('已是最新，无需补丁。');
  process.exit(0);
}

console.log(`将补丁 ${touched.length} 张：`);
for (const t of touched) console.log('  ' + t);

if (DRY) {
  console.log('（--dry，未写入）');
  process.exit(0);
}

const bak = P + '.bak-patch';
if (!fs.existsSync(bak)) {
  fs.copyFileSync(P, bak);
  console.log(`已备份 → ${bak}`);
}
fs.writeFileSync(P, JSON.stringify(arr, null, 2) + eol, 'utf8');
console.log(`已写入 ${P}（${arr.length} 张）`);
