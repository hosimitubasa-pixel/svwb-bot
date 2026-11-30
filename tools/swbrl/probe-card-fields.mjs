// 打印 board 元素与 hand 元素的真实字段名，修正 play-one 的展示。
const BASE = "http://127.0.0.1:8765";
const res = await fetch(`${BASE}/api/new-match`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ seed: 42, human_player: 0 }),
});
let s = await res.json();
const keep = (s.actions ?? []).find((a) => a.option_id === "mulligan:0");
if (keep) {
  s = await (await fetch(`${BASE}/api/action`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: keep.id }),
  })).json();
}
const hand = s.players?.[0]?.hand ?? [];
console.log("hand[0] 键:", Object.keys(hand[0] ?? {}).join(", "));
console.log("hand[0]:", JSON.stringify(hand[0], null, 1).slice(0, 800));
console.log("\nboard:", JSON.stringify(s.players?.[0]?.board ?? [], null, 1).slice(0, 400));
