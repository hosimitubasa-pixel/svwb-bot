// 影之诗卡库构建：原始 JSON → 清洗后的结构化数据。
//
// 数据来源（公开 API，本脚本不联网，只读本地原始档）：
//   https://shadowverse-portal.com/api/v1/cards?format=json&lang=zh-tw
// 原始档：data/cards/raw/sv-cards-raw.json（14 MB，5933 条）
//
// 用法：node tools/build-cards.js

import fs from 'node:fs';

const RAW = new URL('../data/cards/raw/sv-cards-raw.json', import.meta.url);
const OUT = new URL('../data/cards/sv-cards.json', import.meta.url);

// clan → 职业。
// 确认依据见 tools/probe-cards2.js 的「各 clan 传说卡名」输出：
//   clan 4 全是龙族卡（幼龍 / 鋼甲龍騎士 / 龍帝 / 焦熱龍翼）→ 龙
//   clan 6 含「吸血鬼」「血紅獠牙」→ 吸血鬼
//   clan 5 含「友魂少女‧露娜」「王者屍術」→ 死灵
//   clan 7 含「聖女的號令」「獅子的祝福」→ 主教
//   clan 8 含「破壞召來者」系列 → 复仇者
//   clan 2 含「革命槍擊」「乙姬近衛隊」→ 皇家
//   clan 3 含「言靈之術」「永生的大魔女」→ 巫师
//   clan 1 含「妖精龍」「森羅的憤怒」→ 精灵
//   clan 0 含「撒旦的凝視」等中立卡 → 中立
// 注意：clan 才是职业，char_type 不是（char_type 只有 4 个值，是卡牌类型）。
const CLASS_BY_CLAN = {
  0: '中立',
  1: '精灵',
  2: '皇家',
  3: '巫师',
  4: '龙',
  5: '死灵',
  6: '吸血鬼',
  7: '主教',
  8: '复仇者',
};

// char_type → 卡牌类型。
// 实测：1 全部带攻血 = 从者；4 = 「XX的技巧」这类法术。
// 2（164 张）与 3（308 张）都是无攻血的场上永久物，效果文本里会自称「這個護符」、
// 带「謝幕曲」（离场触发），所以两者都是护符，只是官方内部还分了子类。
// 子类区别尚未确认，暂统一记为 amulet，同时保留 typeId 原值以便日后细分。
const TYPE_BY_CHAR = { 1: 'minion', 2: 'amulet', 3: 'amulet', 4: 'spell' };

// 关键词在富文本里被颜色码包裹，形如 [u][ffcd45]疾馳[-][/u]。
// 坑：ffcd45 本身就是完整的 6 位色码，写成 /\[ff[0-9a-f]{6}\]/ 会要求 8 位十六进制，
// 结果是「一个关键词都提不出来」而不报错。下面的自检就是防这个。
const KEYWORD_RE = /\[u\]\[[0-9a-f]{6}\](.+?)\[-\]\[\/u\]|\[[0-9a-f]{6}\](.+?)\[-\]/g;

function extractKeywords(...texts) {
  const found = new Set();
  for (const t of texts) {
    if (!t) continue;
    for (const m of String(t).matchAll(KEYWORD_RE)) {
      const word = (m[1] ?? m[2] ?? '').trim();
      if (word) found.add(word);
    }
  }
  return [...found];
}

// 自检：正则必须能从已知样例提取出关键词，否则说明标记格式已变，直接中断而不是产出空结果。
const SELF_TEST = '給予1個自己的從者[u][ffcd45]疾馳[-][/u] 效果。';
if (extractKeywords(SELF_TEST)[0] !== '疾馳') {
  throw new Error('关键词正则自检失败：org_skill_disc 的富文本标记格式可能已变，请重新探察');
}

// 极少数卡（实测 2 张）的效果文本是官方未渲染的模板表达式，形如 ${me.inplay.class.count}。
// 这类文本喂给 LLM 也读不懂，标记出来让上层知道该卡需要另行处理。
const TPL_RE = /\$\{|<\$|\{[a-z_]+\.[a-z_.]/i;

/** 去 HTML 标签；<br> 转成换行，便于喂给 LLM 时阅读。 */
function cleanText(s) {
  if (!s) return '';
  return String(s)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .trim();
}

const raw = JSON.parse(fs.readFileSync(RAW, 'utf8'));
const src = raw.data.cards;

const cards = src.map((c) => ({
  id: c.card_id,
  baseId: c.base_card_id,
  name: c.card_name ?? '', // 原始档里有 385 条 name 为 null，是从者衍生物
  isToken: !c.card_name,
  cls: CLASS_BY_CLAN[c.clan] ?? `未知clan${c.clan}`,
  clsId: c.clan,
  type: TYPE_BY_CHAR[c.char_type] ?? `未知type${c.char_type}`,
  typeId: c.char_type,
  cost: c.cost,
  atk: c.atk,
  life: c.life,
  evoAtk: c.evo_atk, // 进化后数值，影之诗特有
  evoLife: c.evo_life,
  tribe: c.tribe_name === '-' ? null : c.tribe_name,
  rarity: c.rarity,
  setId: c.card_set_id,
  restricted: c.restricted_count, // 构筑张数上限，可用于卡组合法性校验
  format: c.format_type,
  rotation: c.is_ts_rotation,
  tags: String(c.skill ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s !== 'none'),
  text: cleanText(c.skill_disc),
  evoText: cleanText(c.evo_skill_disc),
  keywords: extractKeywords(c.org_skill_disc, c.org_evo_skill_disc),
  hasTemplate: TPL_RE.test(c.skill_disc ?? '') || TPL_RE.test(c.evo_skill_disc ?? ''),
}));

fs.writeFileSync(OUT, JSON.stringify(cards), 'utf8');

// ——— 统计报告：用于核对清洗结果，也供 README 引用 ———
function tally(keyFn) {
  const m = new Map();
  for (const c of cards) {
    const k = keyFn(c);
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

console.log(`清洗条目: ${cards.length}（原始 ${src.length}）`);
console.log(`产物体积: ${(fs.statSync(OUT).size / 1024 / 1024).toFixed(2)} MB`);
console.log(`无名（衍生物）: ${cards.filter((c) => c.isToken).length}`);

console.log('\n[职业分布]');
for (const [k, n] of tally((c) => c.cls)) console.log(`  ${k}: ${n}`);

console.log('\n[卡牌类型]');
for (const [k, n] of tally((c) => c.type)) console.log(`  ${k}: ${n}`);

const withKw = cards.filter((c) => c.keywords.length > 0);
console.log(`\n[关键词] 有标注的卡: ${withKw.length} / ${cards.length}`);
const kw = new Map();
for (const c of cards) for (const w of c.keywords) kw.set(w, (kw.get(w) ?? 0) + 1);
console.log(
  '  前 20: ' +
    [...kw.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([w, n]) => `${w}:${n}`)
      .join('  ')
);

// 数值健全性：cost 存在哨兵值，必须点名，避免下游当成真实费用使用
const weirdCost = cards.filter((c) => c.cost < 0);
console.log(`\n[哨兵值] cost < 0 的卡: ${weirdCost.length} 张（${[...new Set(weirdCost.map((c) => c.cost))].join(', ')}）`);
for (const c of weirdCost.slice(0, 3)) {
  console.log(`  ${c.id} | ${c.name} | ${c.cls} | cost=${c.cost} | ${c.text.slice(0, 50)}`);
}
