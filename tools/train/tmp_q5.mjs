import fs from "node:fs";
const j = JSON.parse(fs.readFileSync(new URL("../../data/emblems.json", import.meta.url), "utf8"));
const arr = Array.isArray(j) ? j : (j.emblems ?? j.list ?? Object.values(j));
const hit = arr.filter(e => JSON.stringify(e).includes("达斯特迪兹") || JSON.stringify(e).includes("ダスト"));
console.log("hits", hit.length);
for (const e of hit) console.log(JSON.stringify(e, null, 1).slice(0, 2600));
