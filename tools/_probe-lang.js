// 取官方多语言的卡包名，用于搜索对应环境的赛事。
// 注意：必须用 lib.js 的默认 referer，自定义 referer 会被 403。
import { getJSON } from './wb/lib.js';

for (const lang of ['', 'ja', 'en', 'zhs', 'zht', 'ko']) {
  const tag = lang || '(default)';
  const url = `https://shadowverse-wb.com/${lang ? lang + '/' : ''}web/CardList/cardList?offset=0`;
  try {
    const j = await getJSON(url);
    const names = j?.data?.card_set_names ?? {};
    const keys = Object.keys(names);
    if (!keys.length) {
      console.log(`[${tag}] 无 card_set_names（data keys: ${Object.keys(j?.data ?? {}).join(',')}）`);
      continue;
    }
    console.log(`[${tag}]`);
    for (const k of keys.sort((a, b) => Number(a) - Number(b))) {
      console.log(`  ${String(k).padEnd(7)} ${names[k]}`);
    }
  } catch (e) {
    console.log(`[${tag}] 失败: ${e.message}`);
  }
  await new Promise((r) => setTimeout(r, 300));
}
