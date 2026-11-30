import { loadDecks } from "../../src/knowledge/decks.js";
const lib = loadDecks();
const d = lib.decks[64];
const want = { "10534110": "愚者", "10803310": "传承的意志", "10834110": "655坦忒拉&拉缇卡", "10534120": "明月花", "10503210": "大游戏世界" };
console.log("winCondition:", JSON.stringify(d.winCondition ?? null));
let total = 0;
const counts = {};
for (const c of d.cards ?? []) {
  const n = c?.count ?? c?.avgCount ?? 1;
  total += n;
  const id = String(c?.id);
  counts[id] = (counts[id] ?? 0) + n;
}
console.log("total:", total);
for (const [id, n] of Object.entries(want)) console.log(`${n}\t${id}\t${counts[id] ?? 0} 张`);
console.log("--- 全卡表 ---");
for (const c of d.cards ?? []) console.log(`${c.count ?? "?"}x ${c.id} ${c.name} (cost ${c.cost}, ${c.type})`);
