// 【数据】明月花 / 奇美拉 / 迷歌侦探 / 纹章 的完整效果数据
//
// 用户纠正（本轮，verbatim）：
//   「纹章效果只有启动回1费，打3是随从效果。另外不一定要otk才出奇美拉，能打到一定伤害脸就可以出。
//     连招是明月花x2，明月花进化点自己一个随从，变身为4攻疾驰。解场，再下奇美拉。」
// ⇒ 需要核实四件事：
//   ① 纹章(11034112) 的效果是否**只有** restore pp 1（不含打 3）
//   ② 打 3 是否挂在迷歌侦探(11034110) 本体 onAllyActivate 上 ⇒ 随从不在场就不触发
//   ③ 明月花(10534120) 是否有「进化时点自己随从 → 变身为 4 攻疾驰」的效果
//   ④ 奇美拉(11034120) 的 damage distribute 语义（总量分配 vs 每目标），决定「打脸」能打多少
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import fs from 'node:fs';

const cards = loadCards();
const byId = new Map(cards.cards.map((c) => [String(c.id), c]));
const deck = loadDecks().decks[63];
const deckIds = new Set((deck.cards ?? []).map((x) => String(x.id ?? x.cardId)));

const TARGETS = {
  '10534120': '明月花·阿罗（连招核心）',
  '11034120': '劫焰奇美拉（制胜）',
  '11034110': '迷歌侦探·诺茵华薇儿（召唤证物 + 打3）',
  '11034112': '迷歌侦探的纹章（回1费）',
  '90001210': '神域的物证',
  '10031210': '魔女的炼金炉',
};

for (const [id, note] of Object.entries(TARGETS)) {
  const c = byId.get(id);
  console.log(`\n${'='.repeat(70)}\n${id}  ${note}`);
  if (!c) { console.log('  (cards.json 中无此 id)'); continue; }
  console.log(`  在卡组内: ${deckIds.has(id) ? '是' : '否(可能是纹章/token)'}`);
  console.log(JSON.stringify({
    name: c.name, cost: c.cost, type: c.type, attack: c.attack, health: c.health,
    keywords: c.keywords, tribe: c.tribe, text: c.text, effects: c.effects,
  }, null, 2));
}

// 纹章数据在 emblems.json
const ep = 'data/emblems.json';
if (fs.existsSync(ep)) {
  const em = JSON.parse(fs.readFileSync(ep, 'utf8'));
  const list = Array.isArray(em) ? em : (em.emblems ?? Object.values(em));
  const mine = list.filter((e) => JSON.stringify(e).includes('迷歌侦探'));
  console.log(`\n${'='.repeat(70)}\nembelms.json 中与「迷歌侦探」相关的纹章 ${mine.length} 条`);
  for (const e of mine) {
    console.log(`\n  name=${e.name} effectId=${e.effectId} grants=${JSON.stringify(e.grants)}`);
    console.log(`  body=${JSON.stringify(e.body)}`);
    console.log(`  effects=${JSON.stringify(e.effects)}`);
  }
}
