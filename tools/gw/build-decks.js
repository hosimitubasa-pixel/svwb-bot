// 把 data/cards/raw/gw/*.html 解析成标准卡组 JSON（官方 card_id）。
//
// 用法：node tools/gw/build-decks.js [--write]
//
// 离线脚本：不联网。
//
// 对齐方式：gamewith 日文名 → 本地 nameJa（去掉分隔符后精确匹配）。
//          匹配不上就整条报错，绝不用数值相似度去猜——比赛卡组抄错一张就失去意义。
// 交叉校验：data-deck（40 个 gamewith 内部 id）与卡表明细必须给出同一个集合，
//          两者独立出现，互为佐证。

import fs from 'node:fs';
import { loadCards } from '../../src/knowledge/cards.js';
import { parseCardList, parseDeckAttr, deckNameFromTitle } from './lib.js';

const rawDir = new URL('../../data/cards/raw/gw/', import.meta.url);
const outDir = new URL('../../data/decks/tournament/', import.meta.url);
const WRITE = process.argv.includes('--write');

// 人工整理的中文译名（日文卡组名 → 中文）。文件缺失或缺条目时 nameZh 为 null，不影响构建。
const namesFile = new URL('_names.json', outDir);
const ZH = fs.existsSync(namesFile) ? (JSON.parse(fs.readFileSync(namesFile, 'utf8')).names ?? {}) : {};

/** 两站在「・」「&」等分隔符上写法不同（官方 旧き天槍・ササニド / gamewith 旧き天槍ササニド）。 */
const norm = (s) => (s ?? '').replace(/[・·\s　&＆]/g, '').toLowerCase();

const lib = loadCards();
const byJa = new Map();
for (const c of lib.cards) if (c.nameJa) byJa.set(norm(c.nameJa), c);

const files = fs.readdirSync(rawDir).filter((f) => f.endsWith('.html')).sort();
console.log(`待解析 ${files.length} 个页面\n`);

const results = [];
let bad = 0;

for (const f of files) {
  const html = fs.readFileSync(new URL(f, rawDir), 'utf8');
  const gwId = Number(f.replace(/\.html$/, ''));
  const nameJa = deckNameFromTitle(html);
  const items = parseCardList(html);
  const attr = parseDeckAttr(html);

  const total = items.reduce((s, i) => s + i.count, 0);
  const itemIds = new Set(items.map((i) => i.gwId));
  const attrIds = new Set(attr);
  const consistent =
    attr.length === 0 || (attrIds.size === itemIds.size && [...attrIds].every((x) => itemIds.has(x)));

  const decklist = [];
  const unmatched = [];
  for (const it of items) {
    const c = byJa.get(norm(it.ja));
    if (c) decklist.push({ card: c, count: it.count, ja: it.ja, gwId: it.gwId });
    else unmatched.push(it);
  }

  const problems = [];
  if (total !== 40) problems.push(`共 ${total} 张（应为 40）`);
  if (!items.length) problems.push('未解析到卡表');
  if (!consistent) problems.push('data-deck 与卡表不一致');
  if (unmatched.length) problems.push(`未匹配日文名：${unmatched.map((u) => u.ja).join('、')}`);
  if (problems.length) bad++;

  const cls = [...new Set(decklist.map((d) => d.card.cls))];
  console.log(
    `${problems.length ? '✗' : '✓'} gw${String(gwId).padStart(6)}  ${(nameJa ?? '?').padEnd(16)} ` +
      `${items.length}项/${total}张  data-deck=${attr.length}  职业=${cls.join('/')}` +
      (problems.length ? `\n      ${problems.join('；')}` : ''),
  );

  results.push({
    gwId,
    nameJa,
    name: nameJa,
    decklist,
    attr,
    problems,
  });
}

console.log(`\n${results.length - bad}/${results.length} 个页面通过校验`);

if (WRITE) {
  fs.mkdirSync(outDir, { recursive: true });
  let n = 0;
  for (const r of results) {
    if (r.problems.length) continue;
    const out = {
      id: `gw-${r.gwId}`,
      name: r.name,
      nameJa: r.nameJa,
      nameZh: ZH[r.nameJa] ?? null,
      source: { site: 'gamewith', gwId: r.gwId, url: `https://gamewith.jp/shadowverse-wb/${r.gwId}` },
      cls: [...new Set(r.decklist.map((d) => d.card.cls))].join('/'),
      clsId: r.decklist[0]?.card.clsId ?? null,
      totalCards: r.decklist.reduce((s, d) => s + d.count, 0),
      decklist: r.decklist
        .map((d) => ({
          id: d.card.id,
          name: d.card.name,
          nameJa: d.card.nameJa,
          cls: d.card.cls,
          cost: d.card.cost,
          atk: d.card.atk,
          life: d.card.life,
          type: d.card.type,
          setId: d.card.setId,
          count: d.count,
        }))
        .sort((a, b) => a.cost - b.cost || a.name.localeCompare(b.name)),
    };
    fs.writeFileSync(new URL(`${r.gwId}-${r.nameJa}.json`, outDir), JSON.stringify(out, null, 2) + '\n', 'utf8');
    n++;
  }
  console.log(`已写出 ${n} 个卡组 → data/decks/tournament/`);
}

if (bad) process.exitCode = 1;
