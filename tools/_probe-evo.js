// 核实进化 / 超进化的真实效果：普通进化是否给突进、免疫的持续时间与范围。
import fs from 'node:fs';

const urls = [
  'https://game8.jp/shadowverse-beyond/696356',
  'https://gamewith.jp/shadowverse-wb/497248',
];

const dir = new URL('../data/cards/raw/evo/', import.meta.url);
fs.mkdirSync(dir, { recursive: true });

for (const [i, url] of urls.entries()) {
  const r = await fetch(url, {
    headers: {
      'user-agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'accept-language': 'ja,en;q=0.9',
    },
  });
  const html = await r.text();
  fs.writeFileSync(new URL(`p${i}.html`, dir), html, 'utf8');

  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ');

  console.log(`\n===== ${url}  HTTP ${r.status}  ${html.length} 字符 =====`);
  for (const kw of ['突進', '破壊されない', 'ダメージを受けない', '自分のターン', '相手のターン', '進化時']) {
    const hits = [...text.matchAll(new RegExp(kw, 'g'))];
    console.log(`  「${kw}」${hits.length} 次`);
    for (const h of hits.slice(0, 2)) {
      console.log(`     …${text.slice(Math.max(0, h.index - 160), h.index + 160)}…`);
    }
  }
}
