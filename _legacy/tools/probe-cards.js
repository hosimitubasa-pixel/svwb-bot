// 卡库形态探察：回答「官方这份数据长什么样」，不产出任何文件。
//
// 用途有两条：
//   1. 官方字段或富文本标记换写法时，先跑这个看真实形态，
//      而不是对着旧假设改正则（上一层就是在这里静默失败过）；
//   2. 职业映射这类结论要留下可复现的取证过程，不能凭印象。
//
// 只读 data/cards/raw/，不联网。用法：node tools/probe-cards.js

import fs from 'node:fs';

const RAW = new URL('../data/cards/raw/sv-cards-raw.json', import.meta.url);
const raw = JSON.parse(fs.readFileSync(RAW, 'utf8'));
const cards = raw.data.cards;
const NAME = (c) => c.card_name ?? '(无名)';

console.log(`顶层键: ${Object.keys(raw).join(', ')}`);
console.log(`data 的键: ${Object.keys(raw.data).join(', ')}`);
console.log(`卡数: ${cards.length}`);
console.log(`字段: ${Object.keys(cards[0]).join(', ')}`);

// ——— clan 是职业、char_type 是卡牌类型 ———
// 取证方式：把每个 clan 里费用最高的卡名打出来，高费卡辨识度最高。
const byClan = new Map();
for (const c of cards) {
  if (!byClan.has(c.clan)) byClan.set(c.clan, []);
  byClan.get(c.clan).push(c);
}
console.log('\n[clan 分布与卡名取证] 用卡名反推 clan 对应的职业');
for (const clan of [...byClan.keys()].sort((a, b) => a - b)) {
  const list = byClan.get(clan);
  const samples = list
    .filter((c) => c.card_name && c.cost > 0)
    .sort((a, b) => b.cost - a.cost)
    .slice(0, 6)
    .map((c) => `${NAME(c)}(cost${c.cost})`);
  console.log(`  clan ${clan} — ${list.length} 张: ${samples.join(' / ')}`);
}

console.log('\n[char_type 分布] 判据是「有没有攻血」');
const byType = new Map();
for (const c of cards) {
  if (!byType.has(c.char_type)) byType.set(c.char_type, []);
  byType.get(c.char_type).push(c);
}
for (const t of [...byType.keys()].sort((a, b) => a - b)) {
  const list = byType.get(t);
  const withStats = list.filter((c) => c.atk > 0 || c.life > 0).length;
  const sample = list.filter((c) => c.card_name).slice(0, 3).map(NAME);
  console.log(`  char_type ${t} — ${list.length} 张，其中有攻血 ${withStats} 张: ${sample.join(' / ')}`);
}

console.log('\n[富文本标记] 关键词就藏在颜色码里，格式变了这里的计数会掉到 0');
const MARK_RE = /\[[0-9a-f]{6}\]/i;
const marked = cards.filter((c) => MARK_RE.test(c.org_skill_disc ?? '') || MARK_RE.test(c.org_evo_skill_disc ?? ''));
console.log(`  含颜色码标记的卡: ${marked.length}`);
for (const c of marked.slice(0, 3)) {
  const s = c.org_skill_disc || c.org_evo_skill_disc || '';
  console.log(`  ${c.card_id} ${NAME(c)}: ${JSON.stringify(s.slice(0, 90))}`);
}

console.log('\n[未渲染模板] 有些卡的效果文本是模板表达式，直接喂 LLM 会读不懂');
const TPL_RE = /\$\{|<\$|\{[a-z_]+\.[a-z_.]/i;
const tpl = cards.filter((c) => TPL_RE.test(c.skill_disc ?? '') || TPL_RE.test(c.evo_skill_disc ?? ''));
console.log(`  含模板表达式的卡: ${tpl.length} / ${cards.length}`);
for (const c of tpl.slice(0, 5)) {
  const s = TPL_RE.test(c.skill_disc ?? '') ? c.skill_disc : c.evo_skill_disc;
  console.log(`  ${c.card_id} ${NAME(c)}: ${JSON.stringify((s ?? '').slice(0, 110))}`);
}

// ——— 同名多印次：影响「对手出了这张牌」的识别，所以要看清规模 ———
const groups = new Map();
for (const c of cards) {
  const k = c.base_card_id;
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(c);
}
const dup = [...groups.values()].filter((g) => g.length > 1);
console.log('\n[同名多印次]');
console.log(
  `  base_card_id 归并出 ${groups.size} 组；多印次 ${dup.length} 组，覆盖 ${dup.reduce((s, g) => s + g.length, 0)} 行`
);
const biggest = dup.sort((a, b) => b.length - a.length)[0];
if (biggest) {
  console.log(`  最多印次的一张: ${NAME(biggest[0])} 共 ${biggest.length} 版 → id ${biggest.map((c) => c.card_id).join(', ')}`);
}
