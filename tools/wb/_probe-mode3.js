// 打断点：这几张【模式】卡为什么提不出 effects。
import fs from 'node:fs';
import { extractEffects, extractAll } from './extract-effects.js';

const raw = JSON.parse(fs.readFileSync('data/cards/sv-cards.json', 'utf8'));
const cards = raw.cards ?? raw;
const byName = new Map(cards.map((c) => [c.name, c]));
const ctx = { byName, cards };

for (const n of ['虫风花·魅禄', '阿尔比昂巴哈姆特', '真王之刃·黄金骑士', '禁牙的变貌·诺玛格达拉', '能量外溢']) {
  const c = byName.get(n);
  if (!c) {
    console.log(`${n}: 卡库里没有这张卡`);
    continue;
  }
  const r = extractEffects(c, ctx);
  if (!r) {
    console.log(`### ${n}: 提取器返回 null（hits 为空）`);
    continue;
  }
  console.log(`### ${n} (${c.type} ${c.cost}费)`);
  console.log('  hits:', JSON.stringify(r.hits));
  console.log('  modes:', JSON.stringify(r.effects?.onPlay?.modes ?? null));
}

// 顺便确认 token 卡是否在库里（『妖精』查不到会让 toHand 直接放弃）
for (const n of ['妖精', '解析的创造物', '铁甲骑士', '骑士']) {
  console.log(`库里是否有「${n}」: ${byName.has(n)}`);
}

const all = extractAll(cards);
console.log(`\n全库标注 ${all.total} 张，模式_打出时 = ${all.byRule.get('模式_打出时')}`);
