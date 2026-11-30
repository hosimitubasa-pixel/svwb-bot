/**
 * 把 deck 142 每张卡的「解场手段」结构化拆出来，供人工排价值榜。
 *
 * 用法：node tools/train/tmp_clear_kit.mjs [--deck-file ...] [--only <id,id>]
 */
import { readFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt;
};
const DECK_FILE = arg('deck-file', 'data/decks/svwb-龟-连击妖-10.json');
const ONLY = String(arg('only', '')).trim();

const deck = JSON.parse(readFileSync(DECK_FILE, 'utf8'));
const raw = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
const cards = Array.isArray(raw) ? raw : Object.values(raw);
const byId = new Map();
for (const c of cards) if (c?.id != null) byId.set(String(c.id), c);

// deck 的 cards 只有中文名/日文名/费用/张数，没有 id ⇒ 按日文名回查卡表
const byName = new Map();
for (const c of cards) {
  for (const k of [c?.nameJa, c?.name, c?.nameEn]) {
    if (typeof k === 'string' && k) byName.set(k, c);
  }
}
const entries = deck.cards ?? [];
const rows = [];
for (const e of entries) {
  const c = byName.get(e?.nameJa) ?? byName.get(e?.name) ?? null;
  rows.push({ e, c });
}
const targets = ONLY
  ? ONLY.split(',').map((s) => s.trim())
  : rows.map((r) => r.c?.id != null ? String(r.c.id) : null).filter(Boolean);

console.log(`deck ${DECK_FILE}｜${rows.length} 种卡，命中卡表 ${targets.length} 种`
  + `｜共 ${entries.reduce((a, e) => a + (e.count ?? 0), 0)} 张\n`);

for (const r of rows) {
  if (r.c) continue;
  console.log(`!! ${r.e?.name} / ${r.e?.nameJa}  <卡表里找不到>`);
}

// 关键词类效果：能直接读出来的解场语义
const KEY = [
  ['destroy', /破坏|消灭|destroy/i],
  ['damage', /伤害|damage/i],
  ['distribute', /分配|distribute/i],
  ['random', /随机|random/i],
  ['allEnemy', /敌方全场|对方全场|敌全体|allEnemy|enemyAll/i],
  ['banish', /必杀|致死|bane|destroy/i],
  ['rush', /突进|rush/i],
  ['storm', /疾驰|storm/i],
  ['ward', /守护|ward/i],
  ['drain', /吸血|drain/i],
];

for (const id of targets) {
  const c = byId.get(id);
  if (!c) {
    console.log(`-- ${id}  <不在卡表里>`);
    continue;
  }
  const cnt = rows.find((r) => r.c && String(r.c.id) === id)?.e?.count ?? '?';
  const name = c.name ?? c.cardName ?? '?';
  const cost = c.cost ?? c.pp ?? '?';
  const atk = c.attack ?? c.atk ?? '?';
  const life = c.health ?? c.life ?? '?';
  const json = JSON.stringify(c.effects ?? c.abilities ?? []);
  const hits = KEY.filter(([, re]) => re.test(json)).map(([k]) => k);
  console.log(`${id}  ${String(name).padEnd(24)} ${String(cost).padStart(2)}费 ${atk}/${life}  x${cnt}  [${hits.join(',')}]`);
  console.log(`     effects: ${json.length > 1200 ? json.slice(0, 1200) + '…' : json}`);
  console.log('');
}
