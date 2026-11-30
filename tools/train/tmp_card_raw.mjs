// 查某张卡的完整记录（JSON），以及某个 tribe 的卡数量。
import fs from 'node:fs';
const cards = JSON.parse(fs.readFileSync('data/cards/sv-cards.json', 'utf8'));
const id = process.argv[2];
const tribeWord = process.argv[3] ?? '';
const c = cards.find(x => String(x.id) === String(id));
if (!c) { console.log('MISSING', id); }
else {
  const keep = ['id','name','cost','type','isToken','tribeIds','tribe','hasTribe','keywords','text','effects'];
  const o = {};
  for (const k of keep) if (k in c) o[k] = c[k];
  console.log(JSON.stringify(o, null, 2));
}
if (tribeWord) {
  const hit = cards.filter(x => Array.isArray(x.tribe) && x.tribe.some(t => String(t).includes(tribeWord)));
  console.log(`\ntribe 含「${tribeWord}」的卡: ${hit.length} 张`);
  const byTribe = new Map();
  for (const h of hit) for (const t of h.tribe) byTribe.set(t, (byTribe.get(t) ?? 0) + 1);
  console.log([...byTribe].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([t, n]) => `${t}=${n}`).join('  '));
  console.log(hit.slice(0, 8).map(h => `${h.id} ${h.name}`).join(' / '));
}
