// 打印指定卡（默认愚者 10534110）的完整定义，重点是【超进化时】那一段。
import { loadCards } from '../../src/knowledge/cards.js';

const id = process.argv[2] ?? '10534110';
const { cards, byId } = loadCards();
const c = byId[id] ?? byId[Number(id)] ?? cards.find((x) => String(x.id) === String(id));
if (!c) {
  console.log(`未找到 ${id}`);
  process.exit(1);
}
console.log(`id=${c.id} name=${c.name} cost=${c.cost} atk=${c.atk} life=${c.life} type=${c.type}`);
console.log('--- keys ---');
console.log(Object.keys(c).join(','));
console.log('--- effects ---');
console.log(JSON.stringify(c.effects, null, 1));
