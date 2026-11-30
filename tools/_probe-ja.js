// 探测官方 API 的语言切换方式：lang 请求头 vs 路径前缀。
import { BASE, sleep } from './wb/lib.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const combos = [
  ['ja', '/ja/deck/cardslist/'],
  ['ja', '/ja/cards/'],
  ['ja', null],
  ['jp', '/jp/deck/cardslist/'],
  ['jpn', null],
  ['en', '/en/deck/cardslist/'],
  ['chs', '/chs/deck/cardslist/'],
];

for (const [lang, ref] of combos) {
  const headers = {
    'user-agent': UA,
    'accept-language': `${lang},en;q=0.9`,
    accept: '*/*',
    lang,
    ...(ref ? { referer: BASE + ref } : {}),
  };
  try {
    const r = await fetch(`${BASE}/web/CardList/cardList?offset=0`, {
      headers,
      signal: AbortSignal.timeout(30_000),
    });
    const t = await r.text();
    let desc;
    try {
      const j = JSON.parse(t);
      const cd = j?.data?.card_details ?? [];
      const sets = j?.data?.card_set_names ?? {};
      desc = `cards=${cd.length} 首卡名=${cd[0]?.common?.name} 包名10009=${sets['10009'] ?? sets[10009] ?? '?'}`;
    } catch {
      desc = t.slice(0, 90).replace(/\s+/g, ' ');
    }
    console.log(`lang=${lang.padEnd(4)} referer=${String(ref).padEnd(24)} → ${r.status}  ${desc}`);
  } catch (e) {
    console.log(`lang=${lang.padEnd(4)} referer=${String(ref).padEnd(24)} → 错误 ${e.message}`);
  }
  await sleep(400);
}
