// 审计 ANATHEMA_COMBO_GAIN 表：严格判定「自带 combo counter op」+ 按 count 展开 token。
// 背景：combo 是 ruleset 里 scope:'turn' / inc.on:'PLAY_CARD' 的自动计数（打 1 张 = 1 点），
// 唯一能多拿的是卡自带 counter:[{name:'combo',amount:N}] op。任何 `{counter:'combo'}` 形式的
// **引用**（spec/gate）不是产能，宽松 includes('"counter"') 会误判，这里用严格结构匹配。
import fs from 'node:fs';

const j = JSON.parse(fs.readFileSync('data/cards/sv-cards.json', 'utf8'));
const arr = Array.isArray(j) ? j : j.cards;
const m = new Map(arr.map((c) => [String(c.id), c]));

/** 深度遍历 effects，收集真正的 op：{op:'counter', name:'combo', amount:N}。 */
function collectComboOps(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const x of node) collectComboOps(x, out); return out; }
  if (node.name === 'combo' && Number.isFinite(Number(node.amount))) out.push(Number(node.amount));
  for (const v of Object.values(node)) collectComboOps(v, out);
  return out;
}

/** 卡片效果的 key 路径里，op 数组的容器名（onPlay/toHand/summon…）→ 收集 cardId+count。 */
function collectTokens(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const x of node) collectTokens(x, out); return out; }
  if (node.cardId) out.push({ id: String(node.cardId), count: Number(node.count ?? 1) });
  for (const v of Object.values(node)) collectTokens(v, out);
  return out;
}

const TARGETS = [10714110, 10814110, 10912110, 10514120, 10714120, 10913110,
  10911110, 10503210, 90011110, 90011310];

// gain(表) 与 表内注释，用于对照
const TABLE = new Map([[10714110, 2], [10814110, 1], [10912110, 2], [10514120, 2],
  [10714120, 3], [10913110, 1], [10911110, 1], [10503210, 1], [90011110, 1], [90011310, 1]]);

console.log('id | 卡名 | cost | 自带comboOp | token(按count) | 真实gain | 表内gain | 一致');
console.log('-'.repeat(110));
for (const id of TARGETS) {
  const c = m.get(String(id));
  if (!c) { console.log(id, 'NOT FOUND'); continue; }
  const ops = collectComboOps(c.effects ?? {});
  const opSum = ops.reduce((s, x) => s + x, 0);
  const toks = collectTokens(c.effects ?? {});
  // token 只算能实际打出凑数的手牌/召唤物（护符也占一次打出，同样 +1）
  const tokPlays = toks.reduce((s, t) => s + (t.count || 1), 0);
  const real = 1 + opSum + tokPlays;
  const tbl = TABLE.get(id);
  const ok = real === tbl ? 'OK' : `** ${tbl} -> ${real} **`;
  const tokDesc = toks.length
    ? toks.map((t) => `${m.get(t.id)?.nameJa ?? t.id}(${m.get(t.id)?.cost ?? '?'}费)x${t.count}`).join(' ')
    : '-';
  console.log(`${id} | ${c.nameJa} | ${c.cost} | ${opSum ? `+${opSum}` : '-'} | ${tokDesc} | ${real} | ${tbl} | ${ok}`);
}

console.log('\n--- 全库自带 combo counter op 的卡（严格结构匹配）---');
let hit = 0;
for (const c of arr) {
  const ops = collectComboOps(c.effects ?? {});
  if (!ops.length) continue;
  hit += 1;
  console.log(`  ${c.id} | ${c.nameJa} | cost ${c.cost} | +${ops.reduce((s, x) => s + x, 0)}`);
}
console.log(`共 ${hit} 张（另有 1 点来自 inc.on:PLAY_CARD 的自动计数，每张牌都有）`);
