// 验证 /api/state 是否输出卡牌技能文本 description（手牌 + 双方场上）。
const BASE = "http://127.0.0.1:8765";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealthy(maxMs = 180000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return true;
    } catch {}
    await sleep(2000);
  }
  return false;
}

if (!(await waitHealthy())) {
  console.error("后端在 180s 内未就绪");
  process.exit(1);
}
console.log("health OK");

const post = async (path, body) => {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path} -> ${res.status}`);
  return res.json();
};

let s = await post("/api/new-match", { seed: 42, human_player: 0 });
const keep = (s.actions ?? []).find((a) => a.option_id === "mulligan:0");
if (keep) s = await post("/api/action", { action: keep.id });

const hand = s.players?.[0]?.hand ?? [];
console.log(`手牌 ${hand.length} 张，字段: ${Object.keys(hand[0] ?? {}).join(", ")}`);

let withText = 0;
for (const card of hand) {
  if (card.description && card.description.trim()) withText += 1;
  console.log(
    `  [${card.cost}] ${card.name} :: ${JSON.stringify(card.description ?? null)}`,
  );
}
console.log(`手牌中有技能文本的: ${withText}/${hand.length}`);

// 让 AI 打几个回合，检查场上卡是否也带文本
for (let step = 0; step < 30; step += 1) {
  const actions = s.actions ?? [];
  const end = actions.find((a) => a.kind === "end_turn");
  if (!end || s.terminated) break;
  s = await post("/api/action", { action: end.id });
  if (s.terminated) break;
  const units = [...(s.players?.[0]?.board ?? []), ...(s.players?.[1]?.board ?? [])];
  if (units.length > 0) {
    console.log(`\n场上 ${units.length} 张（turn ${s.turn}）:`);
    for (const u of units) {
      console.log(
        `  ${u.name} :: ${JSON.stringify((u.description ?? "").slice(0, 60))}`,
      );
    }
    break;
  }
}
