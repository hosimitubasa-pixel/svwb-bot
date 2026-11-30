// 卡名 → cardId 查询器（写新卡组 json 时用）。
// 用法：node tools/train/tmp_card_lookup.mjs --names "日文名1,日文名2" [--peek]
// 匹配口径：抹掉『・』『空格』和 <rub> 之类标签后全等；全等未命中时给模糊候选。
import fs from 'node:fs';

const arg = (n, d) => {
  const i = process.argv.indexOf('--' + n);
  return i > 0 ? process.argv[i + 1] : d;
};

const DB_PATH = arg('db', 'data/cards/sv-cards.json');
const db = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
const list = Array.isArray(db) ? db : (db.cards ?? Object.values(db)[0]);

if (process.argv.includes('--peek')) {
  process.stdout.write(`db: ${DB_PATH}  ${Array.isArray(db) ? 'array len=' + db.length : 'obj keys=' + Object.keys(db).join(',')}\n`);
  process.stdout.write(`card keys: ${Object.keys(list[0]).join(',')}\n`);
  process.stdout.write(`sample: ${JSON.stringify(list[0]).slice(0, 600)}\n`);
  process.exit(0);
}

const norm = (s) => String(s ?? '')
  .replace(/<[^>]*>/g, '')
  .replace(/[・\s　=]/g, '')
  .trim();

const pick = (c, keys) => {
  for (const k of keys) if (c[k] !== undefined && c[k] !== null) return c[k];
  return '-';
};

const idx = new Map();
for (const c of list) {
  const k = norm(pick(c, ['nameJa', 'name_jpn', 'nameJpn']));
  if (!k) continue;
  if (!idx.has(k)) idx.set(k, []);
  idx.get(k).push(c);
}
const keysAll = [...idx.keys()];

const names = String(arg('names', '')).split(',').map((s) => s.trim()).filter(Boolean);

const findSub = arg('find', '');
if (findSub) {
  const f = norm(findSub);
  for (const c of list) {
    if (!norm(pick(c, ['nameJa', 'name_jpn', 'nameJpn'])).includes(f)) continue;
    process.stdout.write([
      `FIND  ${pick(c, ['id', 'card_id'])}`,
      `nameJa=${pick(c, ['nameJa'])}`,
      `chs=${pick(c, ['name', 'name_chs'])}`,
      `cost=${pick(c, ['cost'])}`,
      `atk=${pick(c, ['atk'])}`,
      `life=${pick(c, ['life'])}`,
      `cls=${pick(c, ['cls'])}`,
      `type=${pick(c, ['type'])}`,
    ].join('\t') + '\n');
  }
  process.exit(0);
}

for (const nm of names) {
  const k = norm(nm);
  const hits = idx.get(k) ?? [];
  if (!hits.length) {
    const fuzzy = keysAll.filter((x) => x.includes(k) || k.includes(x)).slice(0, 6);
    process.stdout.write(`MISS  ${nm}   模糊=[${fuzzy.join(' | ')}]\n`);
    continue;
  }
  for (const c of hits) {
    const id = pick(c, ['id', 'card_id', 'cardId']);
    const line = [
      `HIT   ${nm}`,
      `id=${id}`,
      `cost=${pick(c, ['cost'])}`,
      `atk=${pick(c, ['atk', 'attack'])}`,
      `life=${pick(c, ['life', 'health', 'hp'])}`,
      `cls=${pick(c, ['cls', 'class', 'class_name'])}`,
      `type=${pick(c, ['type', 'card_type', 'cardType'])}`,
      `evo=${pick(c, ['evolvesTo', 'evolves_to'])}`,
      `chs=${pick(c, ['name_chs', 'nameChs'])}`,
    ].join('\t');
    process.stdout.write(line + '\n');
  }
}
