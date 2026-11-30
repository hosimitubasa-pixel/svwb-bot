// 逐张核对融合/启动的提取结果：只打印「文本说了什么 → 提取出了什么」，
// 人工比对用，不写盘。
import { readFileSync } from 'node:fs';
import { extractEffects } from './extract-effects.js';

const raw = JSON.parse(readFileSync(new URL('../../data/cards/sv-cards.json', import.meta.url), 'utf8'));
const cards = raw.cards ?? raw;
const byName = new Map();
for (const c of cards) if (c?.name && !byName.has(c.name)) byName.set(c.name, c);
const ctx = { byName };

const show = (label, re) => {
  const rows = [];
  for (const c of cards) {
    if (!re.test(c.text ?? '')) continue;
    const r = extractEffects(c, ctx);
    const f = r?.effects?.fusion;
    const a = r?.effects?.activate;
    if (!f && !a) continue;
    rows.push({ c, f, a });
  }
  console.log(`\n===== ${label}：${rows.length} 张 =====`);
  for (const { c, f, a } of rows) {
    console.log(`${c.id} ${c.name} (${c.type})`);
    console.log(`  文本 ${(c.text ?? '').replace(/\s+/g, ' ').slice(0, 96)}`);
    if (f) console.log(`  融合 ${JSON.stringify(f)}`);
    if (a) console.log(`  启动 ${JSON.stringify(a)}`);
  }
};

show('融合', /【融合】/);
show('启动', /【启动】/);
