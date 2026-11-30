#!/usr/bin/env node
/**
 * 把 data/decks/raw/sv-wb-decks-raw.json 解析成项目卡组库。
 *
 * 离线脚本：不联网。
 * 用法：node tools/wb/build-decks.js
 *
 * 设计要点：
 *   - 卡组的客观字段（signature / presence / expectedTurn / costCurve / prior）
 *     一律由脚本从真实卡表算出，绝不手写、更不由 LLM 编造。
 *   - winCondition / counterplay 属于策略解释，脚本只留空位并带上统计事实，
 *     交由后续 LLM 层补充。
 */

import fs from 'node:fs';

const rawUrl = new URL('../../data/decks/raw/sv-wb-decks-raw.json', import.meta.url);
const cardsUrl = new URL('../../data/cards/sv-cards.json', import.meta.url);
const outDir = new URL('../../data/decks/', import.meta.url);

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

const MIN_CLUSTER = 1; // 允许单例成簇（样本少时保覆盖）
const MERGE_JACCARD = 0.55; // 高于此相似度合并为同一原型
const MAX_PER_CLASS = 12; // 每职业最多保留多少个原型，其余并入「其他」

const lib = JSON.parse(fs.readFileSync(cardsUrl, 'utf8'));
const byId = new Map(lib.map((c) => [c.id, c]));

const raw = JSON.parse(fs.readFileSync(rawUrl, 'utf8'));
const all = raw.decks ?? [];
console.log(`原始卡组 ${all.length} 套`);

// ---- 1. 清洗与校验 ----
const unknownCards = new Map();
const clean = [];
const seenHash = new Set();
let dupHash = 0;

for (const d of all) {
  const entries = Object.entries(d.deckCardNum ?? {});
  if (!entries.length) continue;
  const copies = entries.reduce((a, [, v]) => a + Number(v), 0);
  if (copies !== 40) continue;

  // 去重：同一分享码只保留一份
  if (d.hash) {
    if (seenHash.has(d.hash)) {
      dupHash++;
      continue;
    }
    seenHash.add(d.hash);
  }

  const cards = [];
  let ok = true;
  for (const [id, n] of entries) {
    const c = byId.get(String(id));
    if (!c) {
      unknownCards.set(id, (unknownCards.get(id) ?? 0) + 1);
      ok = false;
      continue;
    }
    cards.push({ id: String(id), name: c.name, count: Number(n), cost: c.cost, type: c.type });
  }
  if (!ok) continue;

  clean.push({
    ...d,
    cards,
    copies,
    cls: CLASS_BY_ID[d.classId] ?? String(d.classId),
    keyName: d.keyCardId ? (byId.get(String(d.keyCardId))?.name ?? null) : null,
  });
}

console.log(`去重后 ${clean.length} 套（重复 hash 跳过 ${dupHash}）`);
if (unknownCards.size) {
  console.log(`警告：${unknownCards.size} 个卡 id 不在卡库中，已丢弃相关卡组`);
  console.log('  例：' + [...unknownCards.keys()].slice(0, 8).join(', '));
}
if (clean.length < 8) throw new Error('可用卡组过少，拒绝写出');

// ---- 2. 相似度与聚类 ----
const setOf = (d) => new Set(d.cards.map((c) => c.id));
function jaccard(a, b) {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * 三阶段聚类：
 *   一阶段 —— 按官方「关键卡」keyCardId 分桶，这比裸卡表相似度可靠得多，
 *             避免同一原型被拆成多簇（实测曾把同一关键卡拆成 2 簇）。
 *   二阶段 —— 桶内用宽松阈值再收敛，只有构筑差异确实很大时才拆开。
 *   三阶段 —— 跨桶再合并。keyCardId 是玩家自己选的，同一个真实原型经常被分到
 *             不同桶里（实测「精灵-01」与「精灵-03」的核心卡 Jaccard 高达 0.93），
 *             桶内阈值再宽松也救不了，必须在桶间收敛一次。
 */
function clusterOf(list) {
  const SAME_KEY_T = 0.4; // 同一关键卡内的合并阈值（宽松）
  const CROSS_OVERLAP_T = 0.66; // 跨桶合并阈值，见下方 coreOf 的说明
  const buckets = new Map();
  for (const d of list) {
    const k = d.keyCardId ? String(d.keyCardId) : '_none';
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(d);
  }

  const clusters = [];
  for (const [k, group] of buckets) {
    const t = k === '_none' ? MERGE_JACCARD : SAME_KEY_T;
    const local = [];
    // 组内先按热度排，让代表卡组更接近主流
    group.sort((a, b) => (b.viewCount ?? 0) - (a.viewCount ?? 0));
    for (const d of group) {
      const s = setOf(d);
      let best = null;
      let bestSim = 0;
      for (const c of local) {
        const sim = jaccard(s, c.set);
        if (sim > bestSim) {
          bestSim = sim;
          best = c;
        }
      }
      if (best && bestSim >= t) {
        best.members.push(d);
        for (const x of s) best.set.add(x);
      } else {
        local.push({ keyCardId: k, set: new Set(s), members: [d] });
      }
    }
    clusters.push(...local);
  }

  // 跨桶合并用「核心卡」而不是成员并集：
  // 并集里混着单张的边缘卡，会把相似度稀释到测不出来。
  const coreOf = (cl) => {
    const cnt = new Map();
    for (const m of cl.members) for (const x of setOf(m)) cnt.set(x, (cnt.get(x) ?? 0) + 1);
    const n = cl.members.length;
    return new Set([...cnt].filter(([, c]) => c / n >= 0.5).map(([k]) => k));
  };

  let merged = true;
  while (merged) {
    merged = false;
    const cores = clusters.map(coreOf);
    outer: for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const a = cores[i];
        const b = cores[j];
        if (!a.size || !b.size) continue;
        let inter = 0;
        for (const x of a) if (b.has(x)) inter++;
        // 重叠系数（除以较小集合）而不是 Jaccard：原型大小差异大时 Jaccard 会失真
        if (inter / Math.min(a.size, b.size) >= CROSS_OVERLAP_T) {
          const keep = clusters[i].members.length >= clusters[j].members.length ? i : j;
          const drop = keep === i ? j : i;
          clusters[keep].members.push(...clusters[drop].members);
          for (const x of clusters[drop].set) clusters[keep].set.add(x);
          clusters.splice(drop, 1);
          merged = true;
          break outer;
        }
      }
    }
  }

  return clusters;
}

const byClass = new Map();
for (const d of clean) {
  if (!byClass.has(d.cls)) byClass.set(d.cls, []);
  byClass.get(d.cls).push(d);
}

// ---- 3. 生成卡组文件 ----
const index = [];
const written = [];

for (const [cls, list] of byClass) {
  // 按热度排序，让代表卡组尽量是主流那套
  list.sort((a, b) => (b.viewCount ?? 0) - (a.viewCount ?? 0));
  const clusters = clusterOf(list).sort((a, b) => b.members.length - a.members.length);

  const kept = clusters.slice(0, MAX_PER_CLASS);
  const dropped = clusters.slice(MAX_PER_CLASS);
  if (dropped.length) {
    console.log(
      `  ${cls}: 保留 ${kept.length} 簇，${dropped.length} 个小簇（${dropped.reduce((a, c) => a + c.members.length, 0)} 套）未建模`
    );
  }

  // ---- 第一遍：先把每个簇的候选卡表算出来 ----
  const built = kept
    .map((cl, ci) => {
      const n = cl.members.length;
      const rep = cl.members[0];

      // 出现率＋簇内平均张数：这是「推断」真正用的信号。
      const freq = new Map();
      const sumCount = new Map();
      for (const d of cl.members) {
        for (const c of d.cards) {
          freq.set(c.id, (freq.get(c.id) ?? 0) + 1);
          sumCount.set(c.id, (sumCount.get(c.id) ?? 0) + c.count);
        }
      }
      // 代表卡组的真实 40 张卡表：这是「展示 / 模拟」用的信号。
      const repCount = new Map(rep.cards.map((c) => [c.id, c.count]));

      const cards = [...freq]
        .map(([id, cnt]) => {
          const c = byId.get(id);
          const presence = cnt / n;
          return {
            id,
            name: (c.name ?? '').trim(),
            // count = 代表卡组实际带了几张（并集里未带的卡为 0）
            count: repCount.get(id) ?? 0,
            // avgCount = 该原型下的平均张数（含未带的 0）
            avgCount: Number((sumCount.get(id) / n).toFixed(2)),
            presence: Number(presence.toFixed(3)),
            cost: c.cost,
            type: c.type,
            expectedTurn: c.cost,
          };
        })
        // 极低频卡是长尾噪音，会污染 signature 与候选匹配；
        // 但代表卡组实际带了的卡必须保留，否则费用曲线对不上 40 张。
        .filter((c) => c.presence >= 0.1 || c.count > 0)
        .sort((a, b) => a.cost - b.cost || b.presence - a.presence);

      // 代表卡组必须自洽：真实 40 张
      const repTotal = [...repCount.values()].reduce((a, b) => a + b, 0);
      if (repTotal !== 40) {
        console.log(`  ${cls}/${ci + 1}: 代表卡组张数 ${repTotal} != 40，跳过`);
        return null;
      }
      return { cl, ci, n, rep, cards };
    })
    .filter(Boolean);

  // ---- 第二遍：招牌卡要跨原型对比，必须等本职业所有簇都算完 ----
  // 一张卡若在多个原型里都高出现率，它是「通用件」而不是「招牌」：
  // 只用卡组级 IDF 不够，小簇里很容易出 presence=1.0 的通用件，
  // 结果「羽翼石像」这种 7 个原型都带的卡也被当成招牌，推断彻底失去区分力。
  const archPresence = new Map();
  for (const b of built) {
    for (const c of b.cards) {
      if (c.presence >= 0.5) archPresence.set(c.id, (archPresence.get(c.id) ?? 0) + 1);
    }
  }
  const K = Math.max(1, built.length);
  /** 本原型常见度 × 跨原型稀有度：只在本原型出现的卡得分最高 */
  const sigScore = (c) => c.presence * Math.log(1 + K / (archPresence.get(c.id) ?? 1));

  const usedNames = new Set();
  built.forEach(({ cl, ci, n, rep, cards }) => {
    let signature = cards
      .filter((c) => c.presence >= 0.6)
      .sort((a, b) => sigScore(b) - sigScore(a))
      .slice(0, 5)
      .map((c) => c.name);

    // 整簇都是通用件的极端情况：放宽门槛也要凑出可辨识的招牌
    if (signature.length < 3) {
      signature = cards
        .filter((c) => c.presence >= 0.3)
        .sort((a, b) => sigScore(b) - sigScore(a))
        .slice(0, 5)
        .map((c) => c.name);
    }

    // 原型名：用簇内最热卡组的招牌卡。
    // 同一关键卡可能对应多个真实构筑（玩家自选 key 卡不代表原型），
    // 因此重名时用区分度最高的招牌卡消歧，确保每个 id 名字唯一。
    let archetype = rep.keyName ?? signature[0] ?? `${cls}${ci + 1}`;
    if (usedNames.has(archetype) && signature[0] && signature[0] !== archetype) {
      archetype = `${archetype}·${signature[0]}`;
    }
    if (usedNames.has(archetype)) archetype = `${archetype}(${ci + 1})`;
    usedNames.add(archetype);

    const id = `${cls}-${String(ci + 1).padStart(2, '0')}`;

    // 费用曲线按代表卡组的真实卡表统计（合计 40）
    const curve = {};
    for (const c of cards) if (c.count) curve[c.cost] = (curve[c.cost] ?? 0) + c.count;

    written.push({
      id,
      // name 复用原型名：玩家自起的名字（"ディスカ" / "鱼丸"）没有语义价值，只留档在 source 里
      name: archetype,
      class: cls,
      archetype,
      source: {
        sampleDecks: n,
        representative: {
          deckId: rep.deckId,
          hash: rep.hash,
          viewCount: rep.viewCount,
          creatorName: rep.creatorName,
          playerName: rep.name,
        },
        deckIds: cl.members.map((d) => d.deckId),
      },
      prior: Number((n / clean.length).toFixed(4)),
      signature,
      costCurve: curve,
      avgCost: Number((rep.cards.reduce((a, c) => a + c.cost * c.count, 0) / 40).toFixed(2)),
      // 代表卡组的原样卡表，供展示与模拟使用
      decklist: rep.cards.map((c) => ({ id: c.id, name: (c.name ?? '').trim(), count: c.count })),
      winCondition: null, // 由策略层填充
      counterplay: [], // 由策略层填充
      cards,
    });
  });
}

if (!written.length) throw new Error('没有生成任何卡组簇');

fs.mkdirSync(outDir, { recursive: true });

// 清理旧的 sv 卡组文件（只删本脚本的产物前缀）
for (const f of fs.readdirSync(outDir)) {
  if (f.startsWith('svwb-') && f.endsWith('.json')) fs.unlinkSync(new URL(f, outDir));
}

for (const d of written) {
  fs.writeFileSync(new URL(`svwb-${d.id}.json`, outDir), JSON.stringify(d, null, 2), 'utf8');
  index.push({
    id: d.id,
    file: `svwb-${d.id}.json`,
    class: d.class,
    archetype: d.archetype,
    sampleDecks: d.source.sampleDecks,
    prior: d.prior,
    avgCost: d.avgCost,
    signature: d.signature,
  });
}

// 通用兜底卡组：全体样本的并集卡表（不对应具体构筑，故无真实张数）
{
  const freq = new Map();
  const sumCount = new Map();
  for (const d of clean) {
    for (const c of d.cards) {
      freq.set(c.id, (freq.get(c.id) ?? 0) + 1);
      sumCount.set(c.id, (sumCount.get(c.id) ?? 0) + c.count);
    }
  }
  const n = clean.length;
  const cards = [...freq]
    .map(([id, cnt]) => {
      const c = byId.get(id);
      return {
        id,
        name: (c.name ?? '').trim(),
        count: 0, // 兜底卡组不绑定真实构筑
        avgCount: Number((sumCount.get(id) / n).toFixed(2)),
        presence: Number((cnt / n).toFixed(3)),
        cost: c.cost,
        type: c.type,
        expectedTurn: c.cost,
      };
    })
    .filter((c) => c.presence >= 0.05)
    .sort((a, b) => a.cost - b.cost);
  fs.writeFileSync(
    new URL('_generic.json', outDir),
    JSON.stringify(
      {
        id: '_generic',
        name: '通用（无推断时的兜底）',
        class: null,
        archetype: 'generic',
        prior: 0,
        // 全局并集里没有哪张卡能过半，取出现率最高的 5 张作参考
        signature: [...cards].sort((a, b) => b.presence - a.presence).slice(0, 5).map((c) => c.name),
        costCurve: null,
        avgCost: null,
        decklist: [],
        winCondition: null,
        counterplay: [],
        cards,
      },
      null,
      2
    ),
    'utf8'
  );
}

fs.writeFileSync(new URL('_index.json', outDir), JSON.stringify(index, null, 2), 'utf8');

// ---- 报告 ----
console.log(`\n生成 ${written.length} 套原型卡组 → data/decks/svwb-*.json`);
console.log('职业        原型数  样本数  平均费');
for (const [cls] of byClass) {
  const g = written.filter((d) => d.class === cls);
  if (!g.length) {
    console.log(`  ${cls.padEnd(6)}  （样本不足，跳过）`);
    continue;
  }
  console.log(
    `  ${cls.padEnd(6)} ${String(g.length).padStart(5)} ${String(g.reduce((a, d) => a + d.source.sampleDecks, 0)).padStart(6)}  ${(
      g.reduce((a, d) => a + d.avgCost, 0) / g.length
    ).toFixed(2)}`
  );
}
console.log('\n各原型招牌卡：');
for (const d of written) {
  console.log(`  [${d.id}] ${d.class} · ${d.archetype}  ×${d.source.sampleDecks}  →  ${d.signature.join(' / ')}`);
}
