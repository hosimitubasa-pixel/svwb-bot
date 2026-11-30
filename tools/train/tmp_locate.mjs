import fs from 'node:fs';
const txt = fs.readFileSync('data/cards/sv-cards.json', 'utf8');
const needle = '10811130';
const i = txt.indexOf(needle);
console.log('idx =', i);
if (i >= 0) {
  const seg = txt.slice(Math.max(0, i - 150), i + 700);
  console.log('--- 原始片段 ---');
  console.log(seg);
}
