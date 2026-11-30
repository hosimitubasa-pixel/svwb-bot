import fs from "node:fs";
const j = JSON.parse(fs.readFileSync(new URL("../../data/emblems.json", import.meta.url), "utf8"));
const arr = Array.isArray(j) ? j : (j.emblems ?? j.list ?? Object.values(j));
console.log("count", arr.length, "keys", Object.keys(arr[0] ?? {}).join(","));
for (const e of arr) {
  if (JSON.stringify(e).includes("ダストデイズ")) console.log(JSON.stringify(e, null, 1));
}
