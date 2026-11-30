// 打印 ruleset 顶层/二层键结构，用于确认哪些计数器与关键词被模拟器建模。
import fs from 'node:fs';

const p = process.argv[2] ?? 'data/rulesets/svwb.json';
const r = JSON.parse(fs.readFileSync(p, 'utf8'));

const dump = (o, pre, depth) => {
  for (const [k, v] of Object.entries(o)) {
    const t = Array.isArray(v) ? `array(${v.length})` : (v === null ? 'null' : typeof v);
    const head = `${pre}${k}: ${t}`;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      process.stdout.write(head + '\n');
      if (depth < 1) dump(v, pre + '  ', depth + 1);
    } else {
      process.stdout.write(head + ' = ' + JSON.stringify(v).slice(0, 160) + '\n');
    }
  }
};
dump(r, '', 0);
