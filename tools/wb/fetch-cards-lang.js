// 抓取官方卡表的非中文语言名称（日文 / 英文），按 card_id 原样落盘。
//
// 用法：node tools/wb/fetch-cards-lang.js [ja|en]
//
// 纪律：fetch-* 只联网 + 落盘，不做业务解析；合并由 build-cards.js 负责。
//
// 背景：官方 API 的卡名语言由请求头 `lang` 决定（chs / ja / en），
//      用路径前缀（/ja/web/...）会 403。中文与日文共用同一套 card_id，
//      所以只要按 id 对齐即可，无需任何名称推断。

import { BASE, getJSON, sleep, saveRaw } from './lib.js';

const LANG = (process.argv[2] ?? 'ja').toLowerCase();
if (!['ja', 'en'].includes(LANG)) {
  console.error(`不支持的语言：${LANG}（只支持 ja / en）`);
  process.exit(1);
}

const STEP = 30;
const MAX_OFFSET = 1500;
const MIN_CARDS = 500;

/** @type {Record<string, {id:number, name:string|null, nameRuby:string|null}>} */
const byId = {};
let count = null;
let offset = 0;

while (offset < MAX_OFFSET) {
  const page = await getJSON(`${BASE}/web/CardList/cardList?offset=${offset}`, {
    lang: LANG,
    referer: `${BASE}/${LANG}/cards/`,
  });
  const d = page?.data ?? {};
  if (count === null) count = d.count ?? null;

  const ids = d.sort_card_id_list ?? [];
  if (ids.length === 0) break;

  for (const [id, c] of Object.entries(d.card_details ?? {})) {
    if (byId[id]) continue;
    const m = c?.common ?? {};
    byId[id] = { id: Number(id), name: m.name ?? null, nameRuby: m.name_ruby ?? null };
  }

  offset += STEP;
  process.stdout.write(
    `\r  ${LANG} offset=${offset}  累计 ${Object.keys(byId).length}${count ? '/' + count : ''}    `,
  );
  await sleep(220);
}

const cards = Object.values(byId).filter((c) => c.name).sort((a, b) => a.id - b.id);
console.log(`\n完成：${cards.length} 张（API count=${count}）`);

if (cards.length < MIN_CARDS) {
  console.error(`抓取数量异常（${cards.length} < ${MIN_CARDS}），不落盘`);
  process.exit(1);
}

const file = saveRaw(`sv-wb-cards-${LANG}-raw.json`, {
  lang: LANG,
  fetchedAt: new Date().toISOString(),
  count,
  cards,
});
console.log('已写入', decodeURIComponent(file.pathname).replace(/^\//, ''));
