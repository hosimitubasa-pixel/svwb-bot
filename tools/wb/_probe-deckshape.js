// 探针：本地卡组覆盖度 —— 哪些对局卡组里的卡还没有 effects 提取。只读。
import { readFileSync, readdirSync } from 'node:fs';

const cards = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
const byId = new Map(cards.map((c) => [String(c.id), c]));

const idxRaw = readFileSync('data/decks/_index.json', 'utf8');
const idx = JSON.parse(idxRaw);
console.log('_index.json 顶层键:', Array.isArray(idx) ? `array(${idx.length})` : Object.keys(idx));
const firstEntry = Array.isArray(idx) ? idx[0] : Object.values(idx).find((v) => typeof v === 'object');
console.log('index 条目样例:', JSON.stringify(firstEntry).slice(0, 400));

const files = readdirSync('data/decks').filter((f) => f.endsWith('.json') && !f.startsWith('_'));
const d0 = JSON.parse(readFileSync(`data/decks/${files[0]}`, 'utf8'));
console.log('\ndeck 文件:', files[0]);
console.log('deck 顶层键:', Object.keys(d0));
console.log(JSON.stringify(d0).slice(0, 600));
