import fs from "node:fs";
const cards = JSON.parse(fs.readFileSync(new URL("../../data/cards/sv-cards.json", import.meta.url), "utf8"));
const want = ["操嵩のアナテマ・ダストデイズ", "緋岸橙酔", "氷界の鹿王", "虫風花・ミロク", "煙管の咎人・マガチヨ", "離合の有終・セタス＆メイシア", "大遊戯世界", "発芽の組員", "旧き天槍・ササニド", "グルーミーガール・モエル", "根差の刺客", "緑風のレイピア使い", "枝葉の舎弟頭", "神域的物証"];
for (const w of want) {
  const c = cards.find(x => x.nameJa === w);
  if (!c) { console.log("MISS", w); continue; }
  console.log(c.id, "|", c.cost, c.atk + "/" + c.life, "|", c.name, "|", (c.text || "").replace(/\n/g, " ").slice(0, 150));
}
