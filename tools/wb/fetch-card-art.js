#!/usr/bin/env node
/**
 * 从影之诗 Worlds Beyond 官网抓取全量卡图（经典卡面、进化卡面、全部异画/联动风格卡面及基础替换卡面）。
 *
 * 数据源：
 *   1. 卡表：GET /web/CardList/cardList?offset=N（与官网 cardslist 相同，覆盖全职业 0..7 与全费用 0..10）
 *      失败或指定 --offline-raw 时自动回退到 data/cards/raw/sv-wb-cards-raw.json。
 *   2. 卡图：https://shadowverse-wb.com/uploads/card_image/chs/card/<hash>.png (530x687 RGBA PNG)
 *
 * 用法：
 *   node tools/wb/fetch-card-art.js [--offline-raw] [--concurrency=10] [--limit=N]
 *
 * 输出：
 *   - data/cards/art/raw-cardlist.json
 *   - data/cards/art/official/<hash>.png
 *   - data/cards/art/manifest.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE, getJSON, headers, sleep } from './lib.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const ART_DIR = path.join(ROOT, 'data', 'cards', 'art');
const OFFICIAL_DIR = path.join(ART_DIR, 'official');
const RAW_FALLBACK_PATH = path.join(ROOT, 'data', 'cards', 'raw', 'sv-wb-cards-raw.json');
const RAW_CARDLIST_OUT = path.join(ART_DIR, 'raw-cardlist.json');
const MANIFEST_OUT = path.join(ART_DIR, 'manifest.json');

const CLASS_BY_ID = {
  0: '中立',
  1: '精灵',
  2: '皇家',
  3: '巫师',
  4: '龙',
  5: '梦魇',
  6: '主教',
  7: '复仇者',
};

const TYPE_BY_ID = {
  1: 'follower',
  2: 'amulet',
  3: 'amulet',
  4: 'spell',
};

function parseArgs(argv) {
  const opts = {
    offlineRaw: false,
    concurrency: 10,
    limit: 0,
  };
  for (const arg of argv) {
    if (arg === '--offline-raw') opts.offlineRaw = true;
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Math.max(1, Math.min(32, Number(arg.split('=')[1]) || 10));
    else if (arg.startsWith('--limit=')) opts.limit = Math.max(0, Number(arg.split('=')[1]) || 0);
  }
  return opts;
}

function isValidPngFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (st.size <= 4096) return false;
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(8);
      const n = fs.readSync(fd, buf, 0, 8, 0);
      if (n < 8) return false;
      return (
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47 &&
        buf[4] === 0x0d &&
        buf[5] === 0x0a &&
        buf[6] === 0x1a &&
        buf[7] === 0x0a
      );
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

async function fetchCardListFromWeb() {
  const STEP = 30;
  const MAX_OFFSET = 1800;
  const MIN_CARDS = 500;
  const cards = new Map();
  let emptyStreak = 0;

  console.log('[1/3] 正在从官网拉取全量卡表 (/web/CardList/cardList)...');
  for (let off = 0; off < MAX_OFFSET; off += STEP) {
    const j = await getJSON(`${BASE}/web/CardList/cardList?offset=${off}`, { lang: 'chs' });
    const details = j?.data?.card_details ?? {};
    const keys = Object.keys(details);
    const before = cards.size;
    for (const k of keys) cards.set(k, details[k]);
    const added = cards.size - before;
    if (off % 150 === 0 || added === 0) {
      console.log(`  offset=${String(off).padStart(4)} 返回=${String(keys.length).padStart(3)} 新增=${String(added).padStart(3)} 累计=${cards.size}`);
    }
    if (keys.length === 0 || added === 0) {
      if (++emptyStreak >= 2) break;
    } else {
      emptyStreak = 0;
    }
    await sleep(160);
  }

  if (cards.size < MIN_CARDS) {
    throw new Error(`官网返回卡牌过少 (${cards.size} < ${MIN_CARDS})`);
  }
  const list = [...cards.values()].sort((a, b) => Number(a.common.card_id) - Number(b.common.card_id));
  fs.mkdirSync(ART_DIR, { recursive: true });
  fs.writeFileSync(RAW_CARDLIST_OUT, JSON.stringify(list), 'utf8');
  console.log(`  官网卡表拉取成功：${list.length} 张卡 -> ${RAW_CARDLIST_OUT}`);
  return list;
}

async function loadRawCardList(offlineRaw) {
  if (!offlineRaw) {
    try {
      return await fetchCardListFromWeb();
    } catch (err) {
      console.warn(`  官网卡表拉取失败 (${err.message})，回退到本地 raw 档案...`);
    }
  }
  const fallback = fs.existsSync(RAW_FALLBACK_PATH) ? RAW_FALLBACK_PATH : RAW_CARDLIST_OUT;
  if (!fs.existsSync(fallback)) {
    throw new Error(`找不到本地原始卡表文件: ${RAW_FALLBACK_PATH}`);
  }
  const list = JSON.parse(fs.readFileSync(fallback, 'utf8'));
  console.log(`[1/3] 已加载本地卡表：${list.length} 张卡 (${fallback})`);
  return list;
}

function collectArtEntries(rawCards) {
  const byHash = new Map();
  const styleAliases = [];
  const aliasSeen = new Set();

  function addItem(hash, cardMeta, extra) {
    const cleanHash = String(hash || '').trim();
    if (!cleanHash) return;
    if (byHash.has(cleanHash)) return;
    byHash.set(cleanHash, {
      hash: cleanHash,
      cardId: cardMeta.cardId,
      baseName: cardMeta.baseName,
      styleName: extra.styleName || cardMeta.baseName,
      variant: extra.variant,
      isEvo: Boolean(extra.isEvo),
      type: cardMeta.type,
      cost: cardMeta.cost,
      cls: cardMeta.cls,
      atk: cardMeta.atk,
      life: cardMeta.life,
      path: `official/${cleanHash}.png`,
    });
  }

  for (const c of rawCards) {
    const cm = c?.common ?? {};
    const cardId = String(cm.card_id || '').trim();
    const baseName = String(cm.name || '').trim();
    if (!cardId || !baseName) continue;

    const cardMeta = {
      cardId,
      baseName,
      type: TYPE_BY_ID[Number(cm.type)] || 'follower',
      cost: Number(cm.cost ?? 0),
      cls: CLASS_BY_ID[Number(cm.class)] || '中立',
      atk: Number(cm.atk ?? 0),
      life: Number(cm.life ?? 0),
    };

    addItem(cm.card_image_hash, cardMeta, { variant: 'base', isEvo: false, styleName: baseName });
    addItem(c?.evo?.card_image_hash, cardMeta, { variant: 'evo', isEvo: true, styleName: baseName });

    for (const s of (c?.style_card_list || [])) {
      const sName = String(s?.name || '').trim() || baseName;
      addItem(s?.hash, cardMeta, { variant: 'style', isEvo: false, styleName: sName });
      addItem(s?.evo_hash, cardMeta, { variant: 'style_evo', isEvo: true, styleName: sName });
      if (sName && sName !== baseName) {
        const key = `${cardId}::${sName}::${s?.hash || ''}::${s?.evo_hash || ''}`;
        if (!aliasSeen.has(key)) {
          aliasSeen.add(key);
          styleAliases.push({
            styleName: sName,
            cardId,
            baseName,
            hash: String(s?.hash || '').trim(),
            evoHash: String(s?.evo_hash || '').trim(),
          });
        }
      }
    }

    const sc = cm.starter_card;
    if (sc && typeof sc === 'object') {
      const scName = String(sc.name || '').trim() || baseName;
      addItem(sc.card_image_hash, cardMeta, { variant: 'starter', isEvo: false, styleName: scName });
      addItem(sc?.evo?.card_image_hash, cardMeta, { variant: 'starter_evo', isEvo: true, styleName: scName });
      if (scName && scName !== baseName) {
        const key = `${cardId}::${scName}::${sc.card_image_hash || ''}`;
        if (!aliasSeen.has(key)) {
          aliasSeen.add(key);
          styleAliases.push({
            styleName: scName,
            cardId,
            baseName,
            hash: String(sc.card_image_hash || '').trim(),
            evoHash: String(sc?.evo?.card_image_hash || '').trim(),
          });
        }
      }
    }
  }

  return {
    items: [...byHash.values()],
    styleAliases,
  };
}

async function downloadOneImage(hash, outPath, retries = 3) {
  if (isValidPngFile(outPath)) {
    return { ok: true, skipped: true };
  }
  const url = `${BASE}/uploads/card_image/chs/card/${hash}.png`;
  const hdrs = headers(`${BASE}/chs/deck/cardslist/`, 'chs');
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: hdrs,
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        throw new Error(`http_${res.status}`);
      }
      const ab = await res.arrayBuffer();
      const buf = Buffer.from(ab);
      if (buf.length <= 4096 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
        throw new Error(`invalid_png_${buf.length}`);
      }
      const tmpPath = `${outPath}.tmp`;
      fs.writeFileSync(tmpPath, buf);
      fs.renameSync(tmpPath, outPath);
      return { ok: true, skipped: false };
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await sleep(500 * (attempt + 1));
      }
    }
  }
  return { ok: false, error: lastErr?.message || 'unknown_error' };
}

async function downloadAll(items, concurrency) {
  fs.mkdirSync(OFFICIAL_DIR, { recursive: true });
  let cursor = 0;
  let done = 0;
  let skipped = 0;
  let downloaded = 0;
  const failedHashes = [];
  const total = items.length;
  const startMs = Date.now();

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= total) break;
      const item = items[idx];
      const outPath = path.join(OFFICIAL_DIR, `${item.hash}.png`);
      const res = await downloadOneImage(item.hash, outPath, 3);
      done++;
      if (res.ok) {
        if (res.skipped) skipped++;
        else downloaded++;
      } else {
        failedHashes.push({ hash: item.hash, cardId: item.cardId, baseName: item.baseName, error: res.error });
      }
      if (done % 100 === 0 || done === total) {
        const sec = ((Date.now() - startMs) / 1000).toFixed(1);
        console.log(`  进度 ${done}/${total} (新下载=${downloaded}, 已缓存=${skipped}, 失败=${failedHashes.length}, 耗时=${sec}s)`);
      }
    }
  }

  const workers = Array.from({ length: concurrency }, () => worker());
  await Promise.all(workers);
  return { downloaded, skipped, failedHashes };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const rawCards = await loadRawCardList(opts.offlineRaw);
  const { items: allItems, styleAliases } = collectArtEntries(rawCards);
  const items = opts.limit > 0 ? allItems.slice(0, opts.limit) : allItems;

  console.log(`[2/3] 收集到唯一卡图 ${allItems.length} 张（异画改名别名 ${styleAliases.length} 条），本次处理 ${items.length} 张，并发=${opts.concurrency}...`);
  const { downloaded, skipped, failedHashes } = await downloadAll(items, opts.concurrency);

  const failedSet = new Set(failedHashes.map((f) => f.hash));
  const okItems = items.filter((it) => !failedSet.has(it.hash));

  const manifest = {
    generatedAt: new Date().toISOString(),
    totalCards: rawCards.length,
    totalImages: items.length,
    downloadedCount: okItems.length,
    newlyDownloaded: downloaded,
    cachedSkipped: skipped,
    failedCount: failedHashes.length,
    failedHashes,
    styleAliases,
    items: okItems,
  };

  fs.mkdirSync(ART_DIR, { recursive: true });
  const tmpManifest = `${MANIFEST_OUT}.tmp`;
  fs.writeFileSync(tmpManifest, JSON.stringify(manifest, null, 2), 'utf8');
  fs.renameSync(tmpManifest, MANIFEST_OUT);

  console.log(`[3/3] 完成！已写入 ${MANIFEST_OUT}`);
  console.log(`      总计=${items.length}，可用=${okItems.length}，失败=${failedHashes.length}`);
  if (failedHashes.length > 0) {
    console.log('      失败样例:', failedHashes.slice(0, 10));
  }
}

main().catch((err) => {
  console.error('fetch-card-art 失败:', err);
  process.exit(1);
});
