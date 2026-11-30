import fs from "node:fs";
const cards = JSON.parse(fs.readFileSync(new URL("../../data/cards/sv-cards.json", import.meta.url), "utf8"));
const c = cards.find(x => x.nameJa === "操嵩のアナテマ・ダストデイズ");
console.log("id", c.id, "cost", c.cost, "kw", JSON.stringify(c.keywords), "evokw", JSON.stringify(c.evoKeywords));
console.log("TEXT:", (c.text || "").replace(/\n/g, " | "));
console.log("EVOTEXT:", (c.evoText || "").replace(/\n/g, " | "));
console.log("EFFECTS:", JSON.stringify(c.effects));
