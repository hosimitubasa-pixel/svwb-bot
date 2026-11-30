// 生成卡组 json：给 cardId:张数 列表，从 card db 自动补 name/nameJa/cls/cost/type，
// 并算 costCurve / avgCost / numSpell / numMinion / numAmulet。
// 用法：
//   node tools/train/tmp_mkdeck.mjs --ids "11003210:2,10021110:3" --id "证据皇家-01" \
//     --name "证据皇家" --nameJa "証拠ロイヤル" --class 皇家 --archetype "証拠ロイヤル" \
//     --prior 0.01 --note "..." --out data/decks/xxx.json
import fs from 'node:fs';
import path from 'node:path';

const arg = (n, d) => {
  const i = process.argv.indexOf('--' + n);
  return i > 0 ? process.argv[i + 1] : d;
};

const db = JSON.parse(fs.readFileSync(arg('db', 'data/cards/sv-cards.json'), 'utf8'));
const byId = new Map(db.map((c) => [String(c.id), c]));

const spec = String(arg('ids', ''))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => {
    const [id, count] = s.split(':');
    return { id: id.trim(), count: Number(count) };
  });

const cards = [];
const curve = {};
let total = 0;
let sumCost = 0;
let nSpell = 0;
let nMinion = 0;
let nAmulet = 0;

for (const { id, count } of spec) {
  const c = byId.get(id);
  if (!c) {
    process.stderr.write(`未知卡 id ${id}\n`);
    process.exit(4);
  }
  if (!Number.isFinite(count) || count <= 0) {
    process.stderr.write(`张数非法 ${id}: ${count}\n`);
    process.exit(4);
  }
  cards.push({
    id,
    name: c.name,
    nameJa: c.nameJa,
    cls: c.cls,
    cost: c.cost,
    type: c.type,
    count,
    presence: 1,
    avgCount: count,
  });
  curve[c.cost] = (curve[c.cost] ?? 0) + count;
  total += count;
  sumCost += c.cost * count;
  if (c.type === 'spell') nSpell += count;
  else if (c.type === 'amulet') nAmulet += count;
  else nMinion += count;
}

const curveSorted = {};
for (const k of Object.keys(curve).map(Number).sort((a, b) => a - b)) curveSorted[String(k)] = curve[k];

const out = {
  id: arg('id', '未命名'),
  name: arg('name', '未命名'),
  nameJa: arg('nameJa', ''),
  class: arg('class', '皇家'),
  archetype: arg('archetype', ''),
  prior: Number(arg('prior', 0.01)),
  source: {
    site: arg('site', ''),
    url: arg('url', ''),
    note: arg('note', ''),
    transcribedAt: arg('transcribedAt', ''),
  },
  totalCards: total,
  cards,
  costCurve: curveSorted,
  avgCost: Number((sumCost / total).toFixed(2)),
  numSpell: nSpell,
  numMinion: nMinion,
  numAmulet: nAmulet,
};

const outPath = arg('out', '');
if (!outPath) {
  process.stdout.write(`共 ${total} 张 / ${cards.length} 种  avgCost=${out.avgCost}\n`);
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  process.exit(0);
}
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(out, null, 2) + '\n', 'utf8');
process.stdout.write(`written ${outPath}  共 ${total} 张 / ${cards.length} 种  avgCost=${out.avgCost}\n`);
process.stdout.write(`曲线 ${JSON.stringify(curveSorted)}\n`);
process.stdout.write(`spell=${nSpell} minion=${nMinion} amulet=${nAmulet}\n`);
