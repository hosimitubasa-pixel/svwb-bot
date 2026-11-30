// C 审计：deck 130 的 40 张里到底有几张真能解场、几张过牌、几张是「牌库」相关。
//
// 动机：29/29 败局都是 lossNoAnswer（死亡时我方场面 0.3 单位、手牌 2.10 张、PP 1.34）。
// 需要先数清楚这套牌手里到底有没有「解」可打 —— 如果解场牌本身就只有个位数，
// 那问题不在决策层而在构筑；如果解场牌够多却没用出来，才是决策层。
//
// 「真能解场」的判定按 effects 的实际字段，不按文本关键词：
//   damage(to 含 enemy/all) / destroy / banish / transform 都算；
//   damage 带 gate 的单独标注为「有条件」。
//
// 用法：node tools/train/tmp_deck_audit.mjs --deck 130
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const DI = Number(arg('deck', 130));

const lib = loadDecks();
const deck = lib.decks[DI];
const cards = loadCards();
const all = Array.isArray(cards.cards) ? cards.cards : Object.values(cards.cards);
const byJa = new Map();
const byName = new Map();
for (const c of all) {
  if (c.nameJa) byJa.set(c.nameJa, c);
  if (c.name) byName.set(c.name, c);
}

// 递归找出 effects 里出现过哪些 tag
function tags(eff, set = new Set()) {
  if (!eff || typeof eff !== 'object') return set;
  for (const [k, v] of Object.entries(eff)) {
    if (Array.isArray(v)) {
      for (const it of v) { set.add(k); tags(it, set); }
    } else if (v && typeof v === 'object') {
      set.add(k); tags(v, set);
    } else {
      set.add(k);
    }
  }
  return set;
}
// 解场判定
function removalOf(c) {
  const eff = c.effects;
  if (!eff) return null;
  const hits = [];
  const walk = (node, path) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach((n, i) => walk(n, `${path}[${i}]`)); return; }
    for (const [k, v] of Object.entries(node)) {
      if (k === 'damage' && Array.isArray(v)) {
        for (const d of v) {
          const to = String(d.to ?? '');
          if (to.includes('enemy') || to.includes('all') || to.includes('opponent')) {
            hits.push(`damage ${d.amount}${d.distribute ? ' 分配' : ''} → ${to}${d.gate ? ` [门槛 ${JSON.stringify(d.gate)}]` : ''}`);
          }
        }
      } else if (k === 'destroy' || k === 'banish' || k === 'transform') {
        const s = JSON.stringify(v);
        if (s.includes('enemy') || s.includes('all') || s.includes('opponent') || s.includes('follower')) {
          hits.push(`${k} → ${s.slice(0, 70)}`);
        }
      }
      walk(v, `${path}.${k}`);
    }
  };
  walk(eff, '');
  return hits.length ? hits : null;
}
// 牌库相关判定（用户提示：莫埃尔是把疾走塞回牌库吃 buff）
function libraryOf(c) {
  const s = JSON.stringify(c.effects ?? {});
  const hits = [];
  if (/shuffle|toDeck|deckBuff|returnToDeck|putOnDeck/i.test(s)) hits.push('牌库操作: ' + s.slice(0, 90));
  if (/deck/i.test(String(c.text ?? ''))) {
    const m = String(c.text).match(/[^。]*牌[组库][^。]*/);
    if (m) hits.push('文本: ' + m[0].trim().slice(0, 80));
  }
  return hits.length ? hits : null;
}

const rows = [];
for (const entry of deck.cards ?? []) {
  const c = byJa.get(entry.nameJa) ?? byName.get(entry.name);
  rows.push({ entry, c });
}

console.log(`=== deck ${DI} ${deck.name} / ${deck.nameJa} — ${deck.totalCards ?? '?'} 张（${rows.length} 个条目）===`);
let totRemoval = 0; let totDraw = 0; let totGate = 0;
const classCount = { 解场: 0, 过牌: 0, 解场兼过牌: 0, 其它: 0 };
console.log('\n| # | 卡 | 费 | 数 | 身材 | 效果字段 | 解场 | 牌库 |');
console.log('|---|---|---|---|---|---|---|---|');
rows.forEach((r, i) => {
  const { entry, c } = r;
  const cnt = entry.count ?? 1;
  if (!c) {
    console.log(`| ${i + 1} | **${entry.nameJa}** | ${entry.cost} | ${cnt} | — | ⚠️ 卡库未找到 | — | — |`);
    return;
  }
  const tg = [...tags(c.effects)].filter((x) => !['count', 'to', 'amount', 'cardId', 'name', 'type', 'attack', 'health', 'keywords', 'gate', 'src', 'key', 'min', 'cost', 'distribute', 'mode', 'target'].includes(x));
  const rm = removalOf(c);
  const lb = libraryOf(c);
  const hasDraw = tg.includes('draw');
  if (rm) totRemoval += cnt;
  if (hasDraw) totDraw += cnt;
  if (JSON.stringify(c.effects ?? {}).includes('gate')) totGate += cnt;
  if (rm && hasDraw) classCount['解场兼过牌'] += cnt;
  else if (rm) classCount['解场'] += cnt;
  else if (hasDraw) classCount['过牌'] += cnt;
  else classCount['其它'] += cnt;
  const body = c.type === 'minion' ? `${c.atk}/${c.life}` : (c.type ?? '');
  console.log(`| ${i + 1} | ${entry.nameJa ?? entry.name} | ${c.cost} | ${cnt} | ${body} | ${tg.join(',') || '—'} | ${rm ? rm.join('<br>') : '—'} | ${lb ? lb.join('<br>') : '—'} |`);
});

console.log(`\n=== 汇总 ===`);
console.log(`卡张数总计：${Object.values(rows.reduce((m, r) => { const k = r.entry.nameJa; m[k] = (m[k] ?? 0) + (r.entry.count ?? 1); return m; }, {})).reduce((a, b) => a + b, 0)}`);
console.log(`能解场：${totRemoval} 张`);
console.log(`能过牌：${totDraw} 张`);
console.log(`effects 里带 gate（连击门槛）：${totGate} 张`);
console.log(`分类：${JSON.stringify(classCount)}`);
