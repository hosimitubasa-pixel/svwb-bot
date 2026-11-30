import fs from 'node:fs';
import path from 'node:path';

const ROOTS = ['data'];
const NEEDLE = /操量的安纳提玛|アナテマ|ダストデイズ|anathema/i;

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.json$/i.test(e.name)) out.push(p);
  }
  return out;
}

const files = ROOTS.flatMap((r) => walk(r));
for (const f of files) {
  let raw;
  try { raw = fs.readFileSync(f, 'utf8'); } catch { continue; }
  if (!NEEDLE.test(raw)) continue;
  let d;
  try { d = JSON.parse(raw); } catch { console.log(`(non-json?) ${f}`); continue; }
  const arr = Array.isArray(d) ? d : (d.cards || d.embers || d.emblems || Object.values(d));
  const flat = Array.isArray(arr) ? arr : [];
  const hits = flat.filter((c) => c && NEEDLE.test(JSON.stringify(c).slice(0, 4000)));
  if (!hits.length) continue;
  console.log(`\n### ${f}  (${hits.length} hit)`);
  for (const h of hits.slice(0, 6)) {
    console.log(`  id=${h.id} name=${h.name} nameJa=${h.nameJa} type=${h.type ?? ''} cost=${h.cost ?? ''}`);
    console.log(`    text: ${String(h.text ?? '').replace(/\n/g, ' | ').slice(0, 300)}`);
    console.log(`    effects: ${JSON.stringify(h.effects ?? h).slice(0, 600)}`);
  }
}
