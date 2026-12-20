// 赛场环境卡组池、全 7 职业联赛阵容与确定性配对赛程生成器
//
// 支持三档对手池（weighted / uniform / strong）及 7 职业覆盖的 10 强初始联赛阵容。

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';

export const ALL_SEVEN_CLASSES = Object.freeze([
  '精灵', '皇家', '巫师', '龙', '梦魇', '主教', '复仇者',
]);

/** 按 data/decks/tournament/_tournaments.json 赛场出场频率标定的默认热度权重。 */
export const TOURNAMENT_WEIGHTS = Object.freeze({
  '559139-コンボエルフ': 16,
  '573928-ハイランダーネメシス': 15,
  '573927-海賊ロイヤル': 11,
  '546339-アミュレットビショップ': 11,
  '503022-ランプドラゴン': 9,
  '527318-スペルウィッチ': 8,
  'zzzz-meta-巫师-拉拉土4': 8,
  '503018-アグロナイトメア': 5,
  '503027-ミッドレンジナイトメア': 5,
  '565666-進化ビショップ': 3,
  '544862-進化ネメシス': 3,
  '546341-魔手ウィッチ': 3,
  '503019-AFネメシス': 1.5,
  '503021-フェイスドラゴン': 1.5,
  '537754-クキシロビショップ': 1.5,
  '559138-連携ロイヤル': 1.5,
  '573926-セフィーウィッチ': 1,
  '580404-監獄ビショップ': 1,
});

/** 纯轮换强对抗环境池（已淘汰低胜率沙包，按精英 14×14 automull 实测原始胜率赋权，0 张苍穹六龙及更早退环境卡）。 */
const STRONG_POOL_SPECS = Object.freeze([
  { path: 'data/decks/svwb-龟-证据皇家-01.json', key: 'svwb-龟-证据皇家-01', weight: 64.6 },
  { path: 'data/decks/zzzzz-meta-皇家-控制证据皇.json', key: 'zzzzz-meta-皇家-控制证据皇', weight: 62.3 },
  { path: 'data/decks/z-meta-精灵-连击妖终极4.json', key: 'z-meta-精灵-连击妖终极4', weight: 58.5 },
  { path: 'data/decks/svwb-皇家-16.json', key: 'svwb-皇家-16', weight: 55.6 },
  { path: 'data/decks/svwb-主教-17.json', key: 'svwb-主教-17', weight: 52.3 },
  { path: 'data/decks/zzzz-meta-巫师-拉拉土4.json', key: 'zzzz-meta-巫师-拉拉土4', weight: 51.9, isMirror: true },
  { path: 'data/decks/svwb-梦魇-16.json', key: 'svwb-梦魇-16', weight: 51.3 },
  { path: 'data/decks/zzzzz-meta-巫师-拉拉证据土.json', key: 'zzzzz-meta-巫师-拉拉证据土', weight: 51.3 },
  { path: 'data/decks/z-meta-主教-兔教2.json', key: 'z-meta-主教-兔教2', weight: 50.0 },
  { path: 'data/decks/svwb-主教-13.json', key: 'svwb-主教-13', weight: 47.7 },
  { path: 'data/decks/tournament/503021-フェイスドラゴン.json', key: '503021-フェイスドラゴン', weight: 46.2 },
  { path: 'data/decks/svwb-龙-13.json', key: 'svwb-龙-13', weight: 37.5 },
  { path: 'data/decks/svwb-复仇者-14.json', key: 'svwb-复仇者-14', weight: 36.2 },
  { path: 'data/decks/zzzzz-meta-精灵-异形连击妖.json', key: 'zzzzz-meta-精灵-异形连击妖', weight: 34.6 },
]);

/** 默认 10 强初始联赛阵容：严格纯轮换无沙包并覆盖全部 7 职业。 */
const TOP10_ROSTER_SPECS = Object.freeze([
  { path: 'data/decks/zzzzz-meta-皇家-控制证据皇.json', key: '控制证据皇' },
  { path: 'data/decks/svwb-龟-证据皇家-01.json', key: '证据皇2' },
  { path: 'data/decks/zzzz-meta-巫师-拉拉土4.json', key: '拉拉土4' },
  { path: 'data/decks/zzzzz-meta-巫师-拉拉证据土.json', key: '拉拉证据土' },
  { path: 'data/decks/svwb-主教-17.json', key: '进化兔教1' },
  { path: 'data/decks/z-meta-主教-兔教2.json', key: '兔教2' },
  { path: 'data/decks/z-meta-精灵-连击妖终极4.json', key: '连击妖终极4' },
  { path: 'data/decks/svwb-梦魇-16.json', key: '快攻梦魇1' },
  { path: 'data/decks/svwb-龙-13.json', key: '打脸龙1' },
  { path: 'data/decks/svwb-复仇者-14.json', key: '造物仇1' },
]);

/** 将卡组里的复合职业字面（如「中立/龙」「复仇者/中立」）规范成 7 职业精确名。 */
export function normalizeClassName(raw) {
  const s = String(raw?.class ?? raw?.cls ?? '');
  for (const c of ALL_SEVEN_CLASSES) {
    if (s.includes(c)) return c;
  }
  const list = raw?.cards ?? raw?.decklist ?? [];
  const counts = new Map();
  for (const e of list) {
    const ec = String(e?.cls ?? '');
    if (ALL_SEVEN_CLASSES.includes(ec)) {
      counts.set(ec, (counts.get(ec) ?? 0) + Number(e?.count ?? 1));
    }
  }
  let best = '';
  let bestN = -1;
  for (const [k, v] of counts) {
    if (v > bestN) {
      bestN = v;
      best = k;
    }
  }
  return best || s;
}

/** 懒加载卡库索引，自动补全仅含卡名的构筑条目的 id / cardId / cost。 */
let CARD_LOOKUP_CACHE = null;
function getCardLookup() {
  if (!CARD_LOOKUP_CACHE) {
    const abs = join(process.cwd(), 'data', 'cards', 'sv-cards.json');
    const raw = existsSync(abs) ? JSON.parse(readFileSync(abs, 'utf8')) : [];
    const list = Array.isArray(raw) ? raw : Object.values(raw);
    const byId = new Map();
    const byName = new Map();
    for (const c of list) {
      if (!c || typeof c !== 'object') continue;
      if (c.id != null) byId.set(String(c.id), c);
      if (c.name && !byName.has(String(c.name))) byName.set(String(c.name), c);
    }
    CARD_LOOKUP_CACHE = { byId, byName };
  }
  return CARD_LOOKUP_CACHE;
}

/** 将任意卡组 JSON 规范化为 mock-game / te-defaults 统一可读的结构。 */
export function normalizeDeck(raw, fallbackKey = '') {
  const srcList = Array.isArray(raw?.cards) && raw.cards.length > 0
    ? raw.cards
    : (Array.isArray(raw?.decklist) ? raw.decklist : []);
  const { byId, byName } = getCardLookup();
  const cards = srcList.map((e) => {
    const rawId = e.id != null ? String(e.id) : (e.cardId != null ? String(e.cardId) : '');
    const nm = String(e.name ?? '');
    const info = (rawId ? byId.get(rawId) : null) ?? (nm ? byName.get(nm) : null);
    const id = rawId || (info?.id != null ? String(info.id) : undefined);
    const cost = e.cost != null ? Number(e.cost) : (info?.cost != null ? Number(info.cost) : undefined);
    return {
      ...e,
      id,
      cardId: e.cardId != null ? String(e.cardId) : id,
      name: nm || String(info?.name ?? ''),
      ...(cost != null && Number.isFinite(cost) ? { cost } : {}),
      count: Math.max(0, Math.trunc(Number(e.count ?? 1))),
    };
  });
  const cls = normalizeClassName(raw);
  return {
    ...raw,
    id: raw?.id ?? fallbackKey,
    name: raw?.nameZh ?? raw?.name ?? fallbackKey,
    class: cls,
    cards,
    decklist: cards,
  };
}

/** 从文件读取并规范化卡组。 */
export function loadDeckFile(deckPath) {
  const raw = JSON.parse(readFileSync(deckPath, 'utf8'));
  return normalizeDeck(raw, basename(deckPath, '.json'));
}

/**
 * 加载环境对手池并归一化权重（Σ weight === 1）。
 * @param {{ profile?: 'weighted'|'uniform'|'strong', includeLalaMirror?: boolean }} [opts]
 */
export function loadMetaPool({ profile = 'weighted', includeLalaMirror = true } = {}) {
  const entries = [];

  if (profile === 'strong') {
    for (const spec of STRONG_POOL_SPECS) {
      if (!includeLalaMirror && spec.isMirror) continue;
      const abs = join(process.cwd(), spec.path);
      if (!existsSync(abs)) continue;
      const deck = loadDeckFile(abs);
      entries.push({
        key: spec.key,
        oppId: deck.id ?? spec.key,
        name: deck.name ?? spec.key,
        rawWeight: spec.weight,
        weight: spec.weight,
        deck,
      });
    }
  } else {
    const tourDir = join(process.cwd(), 'data', 'decks', 'tournament');
    const files = readdirSync(tourDir)
      .filter((f) => f.endsWith('.json') && !f.startsWith('_'))
      .sort();

    for (const f of files) {
      const key = f.replace(/\.json$/i, '');
      const raw = JSON.parse(readFileSync(join(tourDir, f), 'utf8'));
      const deck = normalizeDeck(raw, key);
      const rawW = profile === 'uniform' ? 1 : Number(TOURNAMENT_WEIGHTS[key] ?? 1);
      entries.push({
        key,
        oppId: deck.id ?? key,
        name: deck.nameZh ?? deck.name ?? key,
        rawWeight: rawW,
        weight: rawW,
        deck,
      });
    }

    const lalaPath = join(process.cwd(), 'data', 'decks', 'zzzz-meta-巫师-拉拉土4.json');
    if (includeLalaMirror && existsSync(lalaPath)) {
      const key = 'zzzz-meta-巫师-拉拉土4';
      const deck = loadDeckFile(lalaPath);
      const rawW = profile === 'uniform' ? 1 : Number(TOURNAMENT_WEIGHTS[key] ?? 8);
      entries.push({
        key,
        oppId: deck.id ?? key,
        name: deck.name ?? '拉拉土4',
        rawWeight: rawW,
        weight: rawW,
        deck,
      });
    }
  }

  const totalW = entries.reduce((acc, e) => acc + Math.max(0, e.rawWeight), 0) || 1;
  for (const e of entries) {
    e.weight = Math.max(0, e.rawWeight) / totalW;
  }
  return entries;
}

/**
 * 加载联赛候选阵容：
 * - mode='top10'：10 套（覆盖全 7 职业各至少 1 套最强 + 3 套顶流）
 * - mode='all22'：5 大满血主力 + 17 套大会卡组（供海选出全 7 职业最强 + Top 10）
 */
export function loadLeagueRoster({ mode = 'top10' } = {}) {
  if (mode === 'all22') {
    const list = [];
    const seenPath = new Set();
    for (const spec of TOP10_ROSTER_SPECS) {
      const abs = join(process.cwd(), spec.path);
      if (!existsSync(abs) || seenPath.has(spec.path)) continue;
      seenPath.add(spec.path);
      const deck = loadDeckFile(abs);
      list.push({ slot: list.length, key: spec.key, sourcePath: spec.path, deck });
    }
    const tourDir = join(process.cwd(), 'data', 'decks', 'tournament');
    for (const f of readdirSync(tourDir).filter((x) => x.endsWith('.json') && !x.startsWith('_')).sort()) {
      const rel = `data/decks/tournament/${f}`;
      if (seenPath.has(rel)) continue;
      seenPath.add(rel);
      const deck = loadDeckFile(join(tourDir, f));
      list.push({ slot: list.length, key: f.replace(/\.json$/i, ''), sourcePath: rel, deck });
    }
    return list;
  }

  return TOP10_ROSTER_SPECS.map((spec, idx) => {
    const deck = loadDeckFile(join(process.cwd(), spec.path));
    return {
      slot: idx,
      key: spec.key,
      sourcePath: spec.path,
      deck,
    };
  });
}

/**
 * 按权重生成确定性对局赛程（严格偶数局保证先后手各半）。
 */
export function buildMatchupSchedule(pool, totalGames = 160, baseSeed = 20260401) {
  const nOpps = pool.length;
  if (nOpps === 0) throw new Error('meta-pool: 对手池为空');

  const evenTotal = Math.max(2, Math.floor(Number(totalGames) / 2) * 2);
  let pairsBudget = evenTotal / 2;
  const pairCounts = new Array(nOpps).fill(0);

  if (pairsBudget >= nOpps) {
    for (let i = 0; i < nOpps; i += 1) {
      if (pool[i].weight > 0) {
        pairCounts[i] = 1;
        pairsBudget -= 1;
      }
    }
  }

  if (pairsBudget > 0) {
    const totalW = pool.reduce((acc, e) => acc + e.weight, 0) || 1;
    const ideals = pool.map((e, i) => ({
      i,
      exact: (e.weight / totalW) * pairsBudget,
      weight: e.weight,
    }));
    let used = 0;
    const rems = ideals.map((it) => {
      const base = Math.floor(it.exact);
      pairCounts[it.i] += base;
      used += base;
      return { i: it.i, rem: it.exact - base, weight: it.weight };
    });
    rems.sort((a, b) => b.rem - a.rem || b.weight - a.weight || a.i - b.i);
    let left = pairsBudget - used;
    for (let k = 0; left > 0 && k < rems.length; k += 1) {
      pairCounts[rems[k].i] += 1;
      left -= 1;
    }
  }

  const schedule = [];
  let gameIdx = 0;
  for (let i = 0; i < nOpps; i += 1) {
    const pairs = pairCounts[i];
    const opp = pool[i];
    for (let p = 0; p < pairs; p += 1) {
      const pairSeed = baseSeed + (i * 10007 + p) * 131;
      schedule.push({
        gameIdx: gameIdx++,
        oppIndex: i,
        oppId: opp.key,
        oppName: opp.name,
        seat: 'first',
        seed: pairSeed,
      });
      schedule.push({
        gameIdx: gameIdx++,
        oppIndex: i,
        oppId: opp.key,
        oppName: opp.name,
        seat: 'second',
        seed: pairSeed + 1,
      });
    }
  }

  return { schedule, pairCounts };
}
