// 把 src/train/schema.js 的布局导出成 JSON，供 Python 侧读取。
//
// 为什么不让 Python 抄一份常量：列号一旦手工复制，就会在某一侧悄悄漂移。
// 漂移的表现不是报错，而是「训练能跑、loss 也降、胜率不涨」——最难查的一类。
// 所以唯一真源留在 JS，Python 每次启动先读这份 JSON 并做维度自检。

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { schemaJson } from '../../src/train/schema.js';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, 'schema.json');
const s = schemaJson();
writeFileSync(out, JSON.stringify(s, null, 2) + '\n', 'utf8');
const total = s.OBS_DIM + s.CAND_SLOTS * s.CAND_DIM;
console.log(`已写出 ${out}`);
console.log(`OBS_DIM=${s.OBS_DIM} CAND_TOTAL=${s.CAND_TOTAL} 每步合计=${total} (${(total * 4 / 1024).toFixed(1)} KB)`);
