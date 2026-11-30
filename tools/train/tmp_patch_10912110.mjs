// 给卡库里的 10912110 根延潜伏者补上「【连击_3】使其获得【毁灭】」。
//
// 原状：effects.onPlay.toHand 只有一条普通妖精，连击效果整段缺失（引擎保真度缺口）。
// 目标：拆成两条互斥的 toHand —— 连击≤2 给普通妖精，连击≥3 给带【毁灭】的妖精。
// 依赖 core/dynamic.js 的 counter gate 支持 max（本次一起补的）。
//
// 用法：
//   node tools/train/tmp_patch_10912110.mjs          # 只打印将要做的改动（dry run）
//   node tools/train/tmp_patch_10912110.mjs --apply  # 真正写回
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const APPLY = process.argv.includes('--apply');
const file = resolve('data/cards/sv-cards.json');
const text = readFileSync(file, 'utf8');

const cardAt = text.indexOf('"id": "10912110"');
if (cardAt < 0) throw new Error('找不到 10912110');
const effAt = text.indexOf('"effects"', cardAt);
if (effAt < 0) throw new Error('找不到 10912110 的 effects');

// 从 effects 起点往后扫括号，取出完整的对象文本。
const objStart = text.indexOf('{', effAt);
let depth = 0;
let objEnd = -1;
for (let i = objStart; i < text.length; i += 1) {
  const ch = text[i];
  if (ch === '"') {           // 跳过字符串，避免字符串里的括号干扰
    i += 1;
    while (i < text.length) {
      if (text[i] === '\\') { i += 2; continue; }
      if (text[i] === '"') break;
      i += 1;
    }
    continue;
  }
  if (ch === '{') depth += 1;
  else if (ch === '}') {
    depth -= 1;
    if (depth === 0) { objEnd = i; break; }
  }
}
if (objEnd < 0) throw new Error('effects 对象没有闭合');

const oldObj = text.slice(objStart, objEnd + 1);
console.log('=== 现有 effects ===');
console.log(oldObj);

const FAIRY = {
  cardId: '90011110',
  name: '妖精',
  type: 'minion',
  cost: 1,
  attack: 1,
  health: 1,
  keywords: ['突进'],
  count: 1,
};
const newObj = JSON.stringify(
  {
    onPlay: {
      toHand: [
        { ...FAIRY, gate: { src: 'counter', key: 'combo', max: 2 } },
        {
          ...FAIRY,
          keywords: ['突进'],
          handKeyword: '毁灭',
          gate: { src: 'counter', key: 'combo', min: 3 },
        },
      ],
    },
  },
  null,
  2,
).replace(/\n/g, '\n' + ' '.repeat(4));

console.log('\n=== 新 effects ===');
console.log(newObj);

if (!APPLY) {
  console.log('\n[dry run] 没有写回。加 --apply 才落盘。');
  process.exit(0);
}
const out = text.slice(0, objStart) + newObj + text.slice(objEnd + 1);
writeFileSync(file, out, 'utf8');
console.log('\n已写回 ' + file);
