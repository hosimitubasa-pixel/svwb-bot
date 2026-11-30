// 字段级 effects 合并：**只增不删**，用来把提取器的新产出安全落进卡库。
//
// 为什么需要它：`extract-effects.js --write` 与 `tools/wb/build-cards.js` 都是整对象覆盖，
// 一次重跑就抹掉 55 个手写字段（见 logs/_build-drift.txt）。在那条路修好之前，
// 卡库实际上没有安全的数据落盘通道——补了句式也进不去。
//
// 本脚本的契约很窄，故意窄：
//   1. 只做**键级**判断。目标卡已有该键 ⇒ 整键跳过，绝不深合并、绝不覆盖。
//      所以它不可能改坏任何已有数据，最坏情况是"少补"。
//   2. 默认 dry-run。只有显式 --apply 才写盘，写盘前先备份带时间戳的副本。
//   3. 输出逐卡逐键的 + 行，人工审查过再 --apply。
//
// 用法：
//   node tools\wb\merge-effects.js                    # dry，全书扫描
//   node tools\wb\merge-effects.js --only=10663210    # dry，只看指定卡
//   node tools\wb\merge-effects.js --apply --only=10663210
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractAll } from './extract-effects.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const cardsUrl = path.resolve(here, '../../data/cards/sv-cards.json');

const argv = process.argv.slice(2);
const apply = argv.includes('--apply');
const onlyArg = argv.find((a) => a.startsWith('--only='));
const only = onlyArg ? new Set(onlyArg.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean)) : null;
const verbose = argv.includes('--verbose');

const raw = fs.readFileSync(cardsUrl, 'utf8');
const cards = JSON.parse(raw);
if (!Array.isArray(cards)) throw new Error('sv-cards.json 顶层不是数组，拒绝继续');

const { annotated } = extractAll(cards);
const byId = new Map(annotated.map((a) => [String(a.card.id), a]));

const added = []; // { id, name, keys: [] }
const skipped = []; // { id, name, keys: [] }
let touchedCards = 0;

for (const card of cards) {
  const id = String(card.id);
  if (only && !only.has(id)) continue;
  const a = byId.get(id);
  if (!a || !a.effects) continue;

  const have = card.effects ?? {};
  const keys = Object.keys(a.effects);
  const toAdd = keys.filter((k) => !(k in have));
  const already = keys.filter((k) => k in have);

  if (already.length) skipped.push({ id, name: card.name, keys: already });
  if (!toAdd.length) continue;

  added.push({ id, name: card.name, keys: toAdd });
  touchedCards++;
  if (apply) {
    // 保序：已有键原样在前，新增键按提取器顺序追加，便于 diff 阅读。
    const next = { ...have };
    for (const k of toAdd) next[k] = a.effects[k];
    card.effects = next;
  }
}

console.log(`卡库 ${cards.length} 张${only ? `（限定 ${only.size} 张）` : ''}`);
console.log(`${apply ? 'APPLY' : 'DRY-RUN'}：可新增 ${added.length} 张卡 / ${added.reduce((n, x) => n + x.keys.length, 0)} 个键；已有键跳过 ${skipped.length} 张卡`);

if (added.length) {
  console.log('\n--- 将新增 ---');
  for (const x of added) {
    console.log(`  + ${x.id} ${x.name}  ${x.keys.join(',')}`);
    if (verbose) {
      const a = byId.get(x.id);
      for (const k of x.keys) console.log(`      ${k} = ${JSON.stringify(a.effects[k])}`);
    }
  }
}
if (skipped.length) {
  console.log('\n--- 已有键、不动 ---');
  for (const x of skipped) console.log(`  = ${x.id} ${x.name}  ${x.keys.join(',')}`);
}

if (!apply) {
  console.log('\n（dry-run，未写盘。审查无误后加 --apply）');
  process.exit(0);
}

if (!touchedCards) {
  console.log('\n没有需要写入的卡，未写盘。');
  process.exit(0);
}

// 写盘：备份 → 序列化 → 校验格式 → 落盘
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backup = `${cardsUrl}.bak-merge-${stamp}`;
fs.copyFileSync(cardsUrl, backup);
console.log(`\n已备份 → ${path.basename(backup)}`);

const text = `${JSON.stringify(cards, null, 2)}\n`;
if (text.includes('\r')) throw new Error('序列化结果含 \\r，拒绝写盘（卡库只允许 LF）');
fs.writeFileSync(cardsUrl, text, 'utf8');
// 报字节数而不是字符数：中文占 3 字节，用 length 会显示成"文件变小了"。
const kb = (Buffer.byteLength(text, 'utf8') / 1024).toFixed(0);
console.log(`已写入 ${cardsUrl}（${kb} KB）`);
