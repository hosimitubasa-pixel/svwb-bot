// 打印官方卡表 API 在指定语言下的响应结构。
import { BASE } from './wb/lib.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const lang = process.argv[2] ?? 'ja';

const r = await fetch(`${BASE}/web/CardList/cardList?offset=0`, {
  headers: { 'user-agent': UA, lang, accept: '*/*' },
  signal: AbortSignal.timeout(30_000),
});
const t = await r.text();
console.log(`lang=${lang}  status=${r.status}  长度=${t.length}\n`);

const j = JSON.parse(t);
console.log('顶层 keys:', Object.keys(j).join(', '));
const d = j.data ?? {};
console.log('\ndata 各字段:');
for (const [k, v] of Object.entries(d)) {
  if (Array.isArray(v)) {
    console.log(`  ${k}: 数组 ${v.length} 项${v.length ? '  首项 keys=' + Object.keys(v[0]).join(',') : ''}`);
  } else if (v && typeof v === 'object') {
    console.log(`  ${k}: 对象  keys=${Object.keys(v).slice(0, 10).join(',')}`);
  } else {
    console.log(`  ${k}: ${String(v).slice(0, 60)}`);
  }
}

// card_details 是 map: id -> 卡，分页由 sort_card_id_list 给出
const cd = d.card_details ?? {};
const ids = d.sort_card_id_list ?? Object.keys(cd);
console.log(`\ncard_details 共 ${Object.keys(cd).length} 项；sort_card_id_list ${ids.length} 项；count=${d.count}`);
console.log('\n本页样本（lang 影响名称）:');
for (const id of ids.slice(0, 8)) {
  const c = cd[id] ?? cd[String(id)];
  const m = c?.common ?? {};
  console.log(
    `  ${id}  ${String(m.name).padEnd(28)} cost=${m.cost} ${m.atk ?? '-'}/${m.life ?? '-'} class=${m.class} set=${m.card_set_id}`,
  );
}
