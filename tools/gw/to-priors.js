// 把抄录的真实比赛卡组（data/decks/tournament/）转成推理先验（data/decks/）。
//
// 用法：node tools/gw/to-priors.js [--write]
//
// 为什么要单独转换：tournament/*.json 是「原始抄录」，字段保持比赛页面原貌，不能动；
// 推理层要的是 {class, archetype, cards[{name,presence}], signature}。
// 两者用途不同，用转换脚本连接，而不是让加载器同时认识两种格式。
//
// presence 全部为 1：这是精确的 40 张实卡表，不是聚类出来的原型，
// 「这套牌里有这张卡」是确定事实，不是频率估计。
// 注意 infer.js 的似然是 w * log(presence)：log(1)=0，所以精确卡组不会被扣分，
// 而打出一张卡组里没有的牌会得到 log(0.05) 的惩罚——这正是我们要的判别方向。
//
// prior：精确卡组权重高于统计原型（0.5/17 vs 默认 1/pool），
// 因为前者是当前环境真实上位构筑，后者是长时间跨度的天梯聚类结果。

import fs from 'node:fs';

const inDir = new URL('../../data/decks/tournament/', import.meta.url);
const outDir = new URL('../../data/decks/', import.meta.url);
const WRITE = process.argv.includes('--write');

const META = JSON.parse(fs.readFileSync(new URL('_names.json', inDir), 'utf8'));
const ZH = META.names ?? {};
const ARCH = META.archetypes ?? {};
const NEUTRAL = '中立';

const files = fs.readdirSync(inDir).filter((f) => f.endsWith('.json') && !f.startsWith('_')).sort();
const raw = files.map((f) => JSON.parse(fs.readFileSync(new URL(f, inDir), 'utf8')));

/** 主职业 = 卡表里唯一的非中立职业；0 个或 ≥2 个都说明数据有问题，直接报错。 */
function mainClass(d) {
  const cs = [...new Set(d.decklist.filter((c) => c.cls !== NEUTRAL).map((c) => c.cls))];
  if (cs.length !== 1) {
    throw new Error(`${d.nameJa}: 非中立职业有 ${cs.length} 个（${cs.join('/')}），无法确定主职业`);
  }
  return cs[0];
}

// archPresence：这张卡出现在几套比赛卡组里。只出现在 1 套 → 强特征。
const archPresence = new Map();
for (const d of raw) {
  for (const n of new Set(d.decklist.map((x) => x.name))) {
    archPresence.set(n, (archPresence.get(n) ?? 0) + 1);
  }
}

const out = raw.map((d, i) => {
  const cls = mainClass(d);
  const arch = ARCH[d.nameJa];
  if (!arch) throw new Error(`${d.nameJa}: _names.json 缺 archetype`);

  // 费用曲线与平均费用：口径与 tools/wb/build-decks.js 一致（合计应为 40）。
  // 必须有这两个字段：infer.js 的 deriveLines 靠 avgCost 判断对手是快攻还是后期，
  // 缺了它这 17 套比赛卡组的应对要点就退化成只剩「盯防招牌卡」一行。
  const total = d.decklist.reduce((s, c) => s + c.count, 0);
  if (total !== 40) throw new Error(`${d.nameJa}: 卡表合计 ${total} 张，应为 40`);
  const curve = {};
  for (const c of d.decklist) curve[c.cost] = (curve[c.cost] ?? 0) + c.count;
  const avgCost = Number(
    (d.decklist.reduce((a, c) => a + c.cost * c.count, 0) / total).toFixed(2),
  );

  // 特征卡：只在本套出现、非中立、费用 >= 2。
  // 中立卡和 1 费卡几乎人人都有，命中也说明不了问题。
  const sig = d.decklist
    .filter((c) => c.cls !== NEUTRAL && c.cost >= 2 && archPresence.get(c.name) === 1)
    .sort((a, b) => b.cost - a.cost)
    .slice(0, 5)
    .map((c) => c.name);

  return {
    id: `svwb-tour-${String(i + 1).padStart(2, '0')}`,
    name: ZH[d.nameJa] ?? d.nameJa,
    nameJa: d.nameJa,
    class: cls,
    archetype: arch,
    prior: 0.5 / raw.length,
    source: 'tournament',
    tournament: {
      site: d.source?.site ?? 'gamewith',
      gwId: d.source?.gwId ?? null,
      url: d.source?.url ?? null,
    },
    totalCards: d.totalCards,
    cards: d.decklist.map((c) => ({
      name: c.name,
      nameJa: c.nameJa,
      cls: c.cls,
      cost: c.cost,
      count: c.count,
      presence: 1,
      avgCount: c.count,
    })),
    signature: sig,
    costCurve: curve,
    avgCost,
    // 策略层尚未填充；运行时由 deriveLines / selectCounterplay 推导兜底。
    winCondition: null,
    counterplay: [],
  };
});

console.log(`转换 ${out.length} 套比赛卡组\n`);
const perClass = new Map();
for (const d of out) perClass.set(d.class, (perClass.get(d.class) ?? 0) + 1);
for (const [cls, n] of [...perClass].sort((a, b) => b[1] - a[1])) console.log(`  ${cls} ${n}`);
const noSig = out.filter((d) => d.signature.length === 0);
console.log(`\n特征卡数：${out.map((d) => d.signature.length).join(',')}`);
if (noSig.length) console.log(`⚠ 无特征卡：${noSig.map((d) => d.name).join('、')}`);

if (WRITE) {
  for (const d of out) {
    fs.writeFileSync(new URL(`${d.id}.json`, outDir), JSON.stringify(d, null, 2) + '\n', 'utf8');
  }
  console.log(`\n已写出 ${out.length} 个先验 → data/decks/`);
} else {
  console.log('\n（未加 --write，仅预览）');
}
