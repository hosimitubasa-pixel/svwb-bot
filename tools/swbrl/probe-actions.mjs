// 打印一次新局的 actions / players 形状，用于写自动对局脚本。
const BASE = "http://127.0.0.1:8765";

const res = await fetch(`${BASE}/api/new-match`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ seed: 42, human_player: 0 }),
});
const s = await res.json();
console.log("human_turn:", s.human_turn, "| current_player:", s.current_player,
  "| decision_player:", s.decision_player, "| turn:", s.turn,
  "| first_player:", s.first_player, "| terminated:", s.terminated);

console.log("\n=== actions ===");
for (const a of s.actions ?? []) console.log(" ", JSON.stringify(a));

console.log("\n=== players ===");
for (const p of s.players ?? []) {
  const brief = {
    index: p.index ?? p.player,
    class: p.class_id ?? p.class,
    health: p.health ?? p.hp,
    max_mana: p.max_mana ?? p.max_pp,
    mana: p.mana ?? p.pp,
    hand: Array.isArray(p.hand) ? p.hand.length : p.hand,
    deck: Array.isArray(p.deck) ? p.deck.length : p.deck,
    board: Array.isArray(p.board) ? p.board.map((u) => `${u.name ?? u.card_id}(${u.attack}/${u.health})`) : p.board,
  };
  console.log(" ", JSON.stringify(brief));
}

console.log("\n=== keys of players[0] ===");
console.log(Object.keys(s.players?.[0] ?? {}).join(", "));
