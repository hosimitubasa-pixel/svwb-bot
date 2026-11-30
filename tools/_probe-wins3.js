// 在 shadowverse-wins 页面里找官方 deck hash（可反解出精确卡表）与推文正文。
import fs from 'node:fs';

const html = fs.readFileSync('data/cards/raw/wins/bishop-s69-topaz.html', 'utf8');

const hashes = [...new Set([...html.matchAll(/\b1\.\d\.[A-Za-z0-9_-]{6,}/g)].map((m) => m[0]))];
console.log(`deck hash 命中 ${hashes.length} 个`);
for (const h of hashes.slice(0, 8)) console.log(`   ${h}`);

const tweets = [...html.matchAll(/class="myTweet"[\s\S]{0,4000}?<\/div>\s*<\/div>/g)];
console.log(`\nmyTweet 块 ${tweets.length} 个\n`);

// 推文正文里的卡组名关键词
const NAMES = ['クキシロ', '進化', 'アミュレット', 'スペル', 'AF', 'ハイランダー', 'コンボ', 'ランプ', '海賊', 'ミッドレンジ', 'アグロ', 'セフィー', '魔手', '連携', '監獄', 'フェイス'];
const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
for (const n of NAMES) {
  const c = (text.match(new RegExp(n, 'g')) ?? []).length;
  if (c) console.log(`  ${n}: ${c}`);
}
