// 影之诗 Worlds Beyond（二代）抓取工具的共享部分。
//
// 纪律：wb/ 下的 fetch-* 只负责联网并原样落盘到 data/cards/raw/，
//       build-* 只在本地解析，永远不碰网络。

import fs from 'node:fs';

export const BASE = 'https://shadowverse-wb.com';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** 站点只认这几个头；GET 查询不需要 csrf，POST 表单需要 X-Requested-With。
 *  lang 头决定返回的卡名语言：chs（简中）/ ja（日文）/ en（英文），路径前缀无效。 */
export function headers(referer, lang = 'chs') {
  return {
    'user-agent': UA,
    'accept-language': lang === 'chs' ? 'zh-CN,zh;q=0.9' : `${lang},en;q=0.9`,
    accept: '*/*',
    lang,
    referer: referer ?? BASE + `/${lang === 'chs' ? 'chs' : lang}/deck/cardslist/`,
  };
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 带重试的 GET，返回解析后的 JSON。lang 可切换卡名语言。 */
export async function getJSON(url, { referer, lang, retries = 3 } = {}) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      const r = await fetch(url, { headers: headers(referer, lang), signal: AbortSignal.timeout(60_000) });
      const t = await r.text();
      if (!r.ok) throw new Error(`http_${r.status}`);
      return JSON.parse(t);
    } catch (e) {
      lastErr = e;
      if (i < retries) await sleep(600 * (i + 1));
    }
  }
  throw lastErr;
}

/** 带重试的 POST urlencoded，返回解析后的 JSON。 */
export async function postForm(path, params, { referer, retries = 3 } = {}) {
  const body = new URLSearchParams(params).toString();
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      const r = await fetch(BASE + path, {
        method: 'POST',
        headers: {
          ...headers(referer ?? BASE + '/chs/deck/search/'),
          'content-type': 'application/x-www-form-urlencoded',
          'x-requested-with': 'XMLHttpRequest',
        },
        body,
        signal: AbortSignal.timeout(60_000),
      });
      const t = await r.text();
      if (!r.ok) throw new Error(`http_${r.status}`);
      return JSON.parse(t);
    } catch (e) {
      lastErr = e;
      if (i < retries) await sleep(600 * (i + 1));
    }
  }
  throw lastErr;
}

export const rawDir = new URL('../../data/cards/raw/', import.meta.url);

export function saveRaw(name, data) {
  fs.mkdirSync(rawDir, { recursive: true });
  const url = new URL(name, rawDir);
  fs.writeFileSync(url, typeof data === 'string' ? data : JSON.stringify(data), 'utf8');
  return url;
}
