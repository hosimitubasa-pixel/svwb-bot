// 将 cardbot sv-cards.json 中 swb-rl 缺失的卡转换为 swb-rl 卡格式，
// 合并输出 904 卡 shadowverse_cards.json（原 826 卡先备份到 data/backups/）。
//
// 字段映射与格式对齐 swb-rl import_cards.py 的约定：
// - 关键词必须写成 <color=Keyword>X</color>，参数在标签外（连击_3 -> <color=Keyword>连击</color>_3）
// - 技能块之间用 <hr> 分隔，进化时文本用 <ev>...</ev> 包裹
// - type 字符串(minion/amulet/spell) -> 1/2/3；class(clsId)/rarity 数字一致
// - is_evolution 恒为 false，不填 evolves_to（引擎运行时处理进化形态）
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const CARDBOT_JSON = join(ROOT, 'data', 'cards', 'sv-cards.json');
const SWB_SRC = join(ROOT, 'data', 'cards', 'raw', 'swb-rl', 'src');
const SWB_JSON = join(SWB_SRC, 'shadowverse_cards.json');
const BACKUP = join(SWB_SRC, 'data', 'backups', 'shadowverse_cards_826.json.bak');

const cardbot = JSON.parse(readFileSync(CARDBOT_JSON, 'utf8'));
const swb = JSON.parse(readFileSync(SWB_JSON, 'utf8'));

const swbIds = new Set(swb.map((c) => c.card_id));
const missing = cardbot.filter((c) => !swbIds.has(parseInt(c.id, 10)));

const TYPE_MAP = { minion: 1, amulet: 2, spell: 3 };
// 主动触发关键词（仅用于 skills 表粗略生成；引擎不读 skills 表）
const ACTIVE = new Set([
  '入场曲', '谢幕曲', '进化时', '超进化时', '攻击时', '交战时',
  '爆能强化', '激奏', '结晶', '融合', '瞬念召唤', '模式', '策动', '奥义',
]);

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 给【关键词】或【关键词_N】加 color 标签，参数移到标签外；连续换行 -> <hr>
function addTags(text, keywords) {
  if (!text) return '';
  let t = text;
  const kws = [...new Set(keywords || [])].sort((a, b) => b.length - a.length);
  for (const kw of kws) {
    const re = new RegExp(`【(${esc(kw)})(_\\d+)?】`, 'g');
    t = t.replace(re, '【<color=Keyword>$1</color>$2】');
  }
  return t.replace(/\n\n+/g, '<hr>');
}

function convert(c) {
  const cardId = parseInt(c.id, 10);
  const base = parseInt(c.baseId || c.id, 10) || cardId;
  const keywords = c.keywords || [];
  const evoKeywords = c.evoKeywords || [];

  const baseText = addTags(c.text, keywords);
  let evoText = addTags(c.evoText, evoKeywords);
  if (evoText) evoText = `<ev>${evoText}</ev>`;

  const parts = [];
  if (baseText) parts.push(baseText);
  if (evoText) parts.push(evoText);

  const skillTexts = parts.map((t, i) => ({
    key: `SD_${c.id}_${String(i + 1).padStart(2, '0')}`,
    text_chs: t,
    text_cht: '',
    text_eng: '',
    text_jpn: '',
    text_kor: '',
  }));

  const allKeywords = [...new Set([...keywords, ...evoKeywords])];
  const skills = allKeywords.map((kw, i) => ({
    skill_id: cardId * 10 + i,
    type: ACTIVE.has(kw) ? 2 : 0,
    subtype: ACTIVE.has(kw) ? 0 : 1,
  }));

  return {
    card_id: cardId,
    base_card_id: base,
    card_set_id: c.setId,
    tribe: c.tribeIds && c.tribeIds.length ? c.tribeIds[0] : 0,
    tribe_name: c.tribe && c.tribe.length ? c.tribe[0] : '',
    name_chs: c.name || '',
    name_eng: '',
    name_jpn: c.nameJa || '',
    name_kor: '',
    name_cht: '',
    name_romaji: '',
    name_pinyin: '',
    cost: c.cost,
    class: c.clsId,
    rarity: c.rarity,
    type: TYPE_MAP[c.type] || 1,
    atk: c.atk ?? 0,
    life: c.life ?? 0,
    is_evolution: false,
    skills,
    skill_texts: skillTexts,
    alt_modes: [],
    references: [],
    textures: {},
    skin_names: {},
    flavor_chs: c.flavour || '',
    flavor_eng: '',
    flavor_jpn: '',
    flavor_kor: '',
    flavor_cht: '',
    flavor_romaji: '',
    flavor_pinyin: '',
  };
}

const converted = missing.map(convert);

// 备份原 826 卡（幂等：每次运行前备份当前 json）
mkdirSync(dirname(BACKUP), { recursive: true });
copyFileSync(SWB_JSON, BACKUP);

const merged = [...swb, ...converted].sort((a, b) => a.card_id - b.card_id);
writeFileSync(SWB_JSON, JSON.stringify(merged, null, 2), 'utf8');

console.log(`cardbot: ${cardbot.length} 张`);
console.log(`swb 原: ${swb.length} 张`);
console.log(`only-in-cardbot: ${missing.length} 张`);
console.log(`合并后: ${merged.length} 张`);
console.log(`备份: ${BACKUP}`);
console.log('');
console.log('=== 新增卡清单（按职业） ===');
const byClass = {};
for (const c of converted) {
  (byClass[c.class] = byClass[c.class] || []).push(c);
}
for (const cls of Object.keys(byClass).map(Number).sort((a, b) => a - b)) {
  const list = byClass[cls];
  console.log(`class=${cls} (${list.length}):`);
  for (const c of list) {
    const setTag = c.card_set_id === 90000 ? ' [token]' : '';
    console.log(`  ${c.card_id} ${c.name_chs} type=${c.type} cost=${c.cost} atk=${c.atk} life=${c.life} rarity=${c.rarity}${setTag}`);
  }
}
