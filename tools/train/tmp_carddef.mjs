import { readFileSync } from "node:fs";
const raw = JSON.parse(readFileSync("data/wbarts_cards.json", "utf8"));
const ID = Number(process.argv[2] ?? 10534110);
const c = raw.find((x) => Number(x.card_id) === ID);
if (!c) {
  console.log(`card ${ID} not found`);
  process.exit(1);
}
console.log(`card_id=${c.card_id} name=${c.name_chs} cost=${c.cost} type=${c.type} atk=${c.atk} life=${c.life}`);
for (const t of c.skill_texts ?? []) console.log(`[${t.key}] ${t.text_chs}`);
console.log("--- skills ---");
console.log(JSON.stringify(c.skills ?? null, null, 1).slice(0, 3000));
