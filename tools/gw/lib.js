// gamewith（シャドバ攻略）抓取工具的共享部分。
//
// 背景：官方 API 只有中文卡名，而官方大赛的卡表以日文出现在 gamewith 的卡组页：
//      - 卡表明细：每项给出日文名 + 费用 + 攻/体，图片 URL 里的 s<NNN>.png 是 gamewith 内部 id
//      - data-deck 属性：40 个 gamewith 内部 id（含重复）
//      本库卡表已通过 lang 头合并 nameJa，因此日文名可直接精确对齐回官方 card_id。
//
// 纪律：只联网 + 原样落盘；解析与合并交给 build-*。

export const GW = 'https://gamewith.jp/shadowverse-wb';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function gwHeaders() {
  return { 'user-agent': UA, 'accept-language': 'ja,en;q=0.9' };
}

/** 站点偶发 5xx，带退避重试。相对路径自动补 GW 前缀。 */
export async function gwGet(url, { retries = 3 } = {}) {
  const full = url.startsWith('http') ? url : GW + url;
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      const r = await fetch(full, { headers: gwHeaders(), signal: AbortSignal.timeout(60_000) });
      if (!r.ok) throw new Error(`http_${r.status}`);
      return await r.text();
    } catch (e) {
      lastErr = e;
      if (i < retries) await sleep(600 * (i + 1));
    }
  }
  throw lastErr;
}

// 卡表明细。注意真实标记：
//   <a href='…' ><img … data-original='…/gacha/s500.png' … alt='大遊戯世界'>
//     <noscript><img … alt='大遊戯世界' /></noscript>大遊戯世界</a>×3
//   <div class="_right"><div class="cost">1</div></div>
// 属性用单引号；法术/护符没有 atk/life 两个 div，故整组可选。
const CARD_RE =
  /<a[^>]*>\s*<img[^>]*data-original='[^']*\/s(\d+)\.png[^>]*alt='([^']*)'[^>]*>[\s\S]*?<\/a>×(\d+)<div class="_right"><div class="cost">(\d+)<\/div>(?:<div class="atk">(\d+)<\/div><div class="life">(\d+)<\/div>)?/g;

const toItem = (m) => ({
  gwId: Number(m[1]),
  ja: m[2].trim(),
  count: Number(m[3]),
  cost: Number(m[4]),
  atk: m[5] === undefined ? null : Number(m[5]),
  life: m[6] === undefined ? null : Number(m[6]),
});

// 卡表容器。一个页面可能同时给出多套卡表（如「最新版」+「旧版」），
// 必须靠 data-deck 挑出当前那一套，否则两套会被混成 80 张。
const BLOCK_RE = /<ol class="card_in_the_deck">([\s\S]*?)<\/ol>/g;

/** 卡组页的卡表明细：每种卡一项（含张数）。多套卡表时按 data-deck 选出当前一套。 */
export function parseCardList(html) {
  const blocks = [...html.matchAll(BLOCK_RE)].map((m) => m[1]);
  const sets = (blocks.length ? blocks : [html]).map((t) => [...t.matchAll(CARD_RE)].map(toItem));
  if (sets.length === 1) return sets[0];

  const attrIds = new Set(parseDeckAttr(html));
  const hit = sets.find((items) => {
    const ids = new Set(items.map((i) => i.gwId));
    return ids.size === attrIds.size && [...ids].every((x) => attrIds.has(x));
  });
  return hit ?? sets[0];
}

/** 卡组页的 data-deck 属性：40 个 gamewith 内部卡牌 id（含重复）。 */
export function parseDeckAttr(html) {
  const m = html.match(/data-deck="([^"]*)"/);
  if (!m) return [];
  return m[1]
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n));
}

/** 卡组名：标题形如「【シャドバ ビヨンド】コンボエルフのローテーションデッキレシピと立ち回り｜…」→ コンボエルフ。 */
export function deckNameFromTitle(html) {
  const m = html.match(/<title>([\s\S]*?)<\/title>/);
  if (!m) return null;
  // 先剥掉「【シャドバ ビヨンド】」这类站名前缀，再取「〜のデッキ」之前的部分
  const stripped = m[1]
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:【[^】]*】\s*)+/, '')
    .trim();
  const n = stripped.match(/^(.*?)の(?:ローテーションデッキ|アンリミテッドデッキ|デッキ)/);
  return (n ? n[1] : stripped.split(/[｜|]/)[0]).trim();
}
