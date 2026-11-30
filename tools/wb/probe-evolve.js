import fs from 'node:fs';

const raw = JSON.parse(fs.readFileSync('data/cards/sv-cards.json', 'utf8'));
const cards = raw.cards ?? raw;

const has = (t, re) => re.test(t);
// 只统计「【进化时】之下、无额外条件标记」的句子，条件句和模式分支不算。
const clean = (s) =>
  !/^（\d+）/.test(s) && !/【(?!进化时)[^】]+】/.test(s.replace(/^【进化时】/, '')) && !/若|如果|则/.test(s);

const buckets = {
  '伤害': /对[^，。]*造成\d+点伤害/,
  '抽取': /抽取\d+张/,
  '召唤': /召唤\d+个/,
  '破坏': /破坏/,
  '消失': /消失/,
  '关键词授予': /获得【[^】]+】/,
  '身材增减': /[+＋]\d+\/[+＋]\d+/,
  '回复': /回复[^，。]*点生命值/,
  '其他': /./,
};

const stat = new Map();
const samples = [];
let evoCards = 0;

for (const c of cards) {
  const evo = c.evoText ?? '';
  if (!evo.includes('进化时')) continue;
  evoCards++;
  let matched = null;
  for (const sent of evo.split(/[。\n]/)) {
    const s = sent.trim();
    if (!s || !clean(s)) continue;
    for (const [k, re] of Object.entries(buckets)) {
      if (!has(s, re)) continue;
      if (!matched) matched = k;
      break;
    }
    if (samples.length < 10 && /对[^，。]*造成\d+点伤害|召唤\d+个/.test(s)) {
      samples.push(`  ${c.name} :: ${s.slice(0, 70)}`);
    }
    break; // 每张卡只取第一句有效句
  }
  stat.set(matched ?? '（无可提取句）', (stat.get(matched ?? '（无可提取句）') ?? 0) + 1);
}

console.log(`带【进化时】的卡：${evoCards} 张`);
console.log('\n=== 首句可提取形态分布 ===');
for (const [k, n] of [...stat].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(3)}  ${k}`);
console.log('\n=== 样例 ===');
for (const s of samples) console.log(s);
