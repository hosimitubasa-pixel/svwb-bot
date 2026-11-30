// 验证：能否用 gamewith 卡表（日文名）精确对齐回本地官方卡表（已合并 nameJa）。
//
// 用法：node tools/_probe-gwmap.js <gamewith卡组页URL> [日文职业]
import { loadCards } from '../src/knowledge/cards.js';

const url = process.argv[2];
const clsJa = process.argv[3] ?? 'エルフ';
const CLS_MAP = {
  エルフ: '精灵', ロイヤル: '皇家', ウィッチ: '巫师', ドラゴン: '龙',
  ナイトメア: '梦魇', ビショップ: '主教', ネメシス: '复仇者', ニュートラル: '中立',
};
const cls = CLS_MAP[clsJa] ?? clsJa;

/** 归一化日文卡名：两站在「・」「&」等分隔符上写法不同
 *  （官方 旧き天槍・ササニド / gamewith 旧き天槍ササニド）。 */
const norm = (s) => (s ?? '').replace(/[・·\s　&＆]/g, '').toLowerCase();

const res = await fetch(url, {
  headers: {
    'user-agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'accept-language': 'ja,en;q=0.9',
  },
});
const html = await res.text();

const RE =
  /<a[^>]*>\s*<img[^>]*data-original='[^']*\/s(\d+)\.png[^>]*alt='([^']*)'[^>]*>[\s\S]*?<\/a>×(\d+)<div class="_right"><div class="cost">(\d+)<\/div>(?:<div class="atk">(\d+)<\/div><div class="life">(\d+)<\/div>)?/g;

const items = [...html.matchAll(RE)].map((m) => ({
  gwId: Number(m[1]),
  ja: m[2].trim(),
  count: Number(m[3]),
  cost: Number(m[4]),
  atk: m[5] === undefined ? null : Number(m[5]),
  life: m[6] === undefined ? null : Number(m[6]),
}));

console.log(`职业 ${clsJa} → ${cls}`);
console.log(`解析到 ${items.length} 个卡表项，合计 ${items.reduce((s, i) => s + i.count, 0)} 张\n`);

const lib = loadCards();
const byJa = new Map();
for (const c of lib.cards) if (c.nameJa) byJa.set(norm(c.nameJa), c);
const pool = lib.cards.filter((c) => c.cls === cls && c.rotation);
console.log(`本地环境内 ${cls} 卡池 ${pool.length} 张；全库日文名索引 ${byJa.size} 条\n`);

let byName = 0, byNum = 0, miss = 0, wrongCls = 0;

for (const it of items) {
  const c = byJa.get(norm(it.ja));
  if (c) {
    byName++;
    const ok = c.cls === cls;
    if (!ok) wrongCls++;
    console.log(
      `  gw${String(it.gwId).padStart(4)} ${it.ja.padEnd(22)} ×${it.count}  → ${ok ? '日文名✓' : `日文名✓ 但职业=${c.cls}`}  ${c.name}(${c.id})`,
    );
    continue;
  }

  // 回退：数值匹配（仅用于统计「日文名索引没覆盖」的情况）
  let hits = pool.filter((x) => x.cost === it.cost && x.atk === it.atk && x.life === it.life);
  let kind = '数值';
  if (!hits.length) {
    hits = pool.filter((x) => x.cost === it.cost && x.atk === null && x.life === null);
    kind = '数值(无攻防)';
  }
  if (hits.length === 1) {
    byNum++;
    console.log(`  gw${String(it.gwId).padStart(4)} ${it.ja.padEnd(22)} ×${it.count}  → ${kind}回退  ${hits[0].name}(${hits[0].id})`);
  } else {
    miss++;
    console.log(
      `  gw${String(it.gwId).padStart(4)} ${it.ja.padEnd(22)} ×${it.count}  → ${hits.length ? `歧义×${hits.length}` : '未匹配'}  ${hits.slice(0, 4).map((x) => x.name).join(' | ')}`,
    );
  }
}

console.log(
  `\n日文名命中 ${byName} / 数值回退 ${byNum} / 失败 ${miss}  (共 ${items.length} 项)` +
    (wrongCls ? `  职业不符 ${wrongCls}` : ''),
);
