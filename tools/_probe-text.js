// 检查环境口径内卡牌的数据完整性：LLM 决策要靠效果文本，缺文本等于卡不可用。
import fs from 'node:fs';

const raw = JSON.parse(fs.readFileSync('data/cards/sv-cards.json', 'utf8'));
const arr = Array.isArray(raw) ? raw : raw.cards;
console.log('卡库字段：', Object.keys(arr[0]).join(', '));
console.log();

const ENV_SETS = new Set([10000, 10004, 10005, 10006, 10007, 10008, 10009]);
const env = arr.filter((c) => ENV_SETS.has(c.setId));
console.log(`环境口径卡数 ${env.length}`);

// 找出所有可能承载效果文本的字段
const textFields = Object.keys(arr[0]).filter((k) => /text|skill|effect|desc|abil/i.test(k));
console.log('疑似文本字段：', textFields.join(', ') || '（无）');
console.log();

for (const f of textFields) {
  const missing = env.filter((c) => !c[f] || (typeof c[f] === 'string' && !c[f].trim()));
  console.log(`${f.padEnd(16)} 有值 ${env.length - missing.length}/${env.length}   缺失 ${missing.length}`);
}

// 按卡包看文本覆盖
console.log();
console.log('按卡包：');
for (const setId of [...ENV_SETS].sort((a, b) => a - b)) {
  const g = arr.filter((c) => c.setId === setId);
  if (!g.length) continue;
  const f = textFields[0];
  const withText = g.filter((c) => {
    const v = c[f];
    return Array.isArray(v) ? v.length > 0 : Boolean(v && String(v).trim());
  }).length;
  console.log(
    `  ${setId} ${String(g[0].set).padEnd(12)} ${String(g.length).padStart(3)} 张，有 ${f} 的 ${withText}`,
  );
}

// 抽一张 10009 的卡看全貌
const sample = arr.find((c) => c.setId === 10009 && Array.isArray(c.keywords) && c.keywords.length);
console.log();
console.log('10009 样本（带关键词）：');
console.log(JSON.stringify(sample, null, 1).slice(0, 900));
