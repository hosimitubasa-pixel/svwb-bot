// 自动打完一局，人类侧采用最简策略，重点记录 AI 每回合做了什么。
// 用法: node tools/swbrl/play-one.mjs [seed]
const BASE = "http://127.0.0.1:8765";
const seed = Number(process.argv[2] ?? 42);

const post = async (path, body) => {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path} -> ${res.status} ${await res.text()}`);
  return res.json();
};

const seenKinds = new Set();
let state = await post("/api/new-match", { seed, human_player: 0 });

// 护符/结界没有攻防，attck/health 为 null，显示成 (护符) 而不是 undefined。
const describeBoard = (p) =>
  (p.board ?? [])
    .map((u) =>
      u.attack == null ? `${u.name}(护符)` : `${u.name}(${u.attack}/${u.health})`,
    )
    .join(", ") || "空";

// 摸牌阶段：保留全部
const keepAll = (state.actions ?? []).find((a) => a.option_id === "mulligan:0");
if (keepAll) state = await post("/api/action", { action: keepAll.id });

let aiTurns = 0;
for (let step = 0; step < 600 && !state.terminated; step += 1) {
  for (const a of state.actions ?? []) seenKinds.add(a.kind);

  if (!state.human_turn) {
    console.log(`!! 非我方回合且未结束 (decision_player=${state.decision_player})`);
    break;
  }

  const acts = state.actions ?? [];
  const action = await (async () => {
    const choice = acts.find((a) => a.kind === "choice");
    if (choice) return choice;
    // 人类侧打一张最左边能打的牌，制造互动
    const play = acts.find((a) => a.kind !== "end_turn" && a.kind !== "choice");
    const lastHumanTurn = state.players?.[0];
    const firstThisTurn = (lastHumanTurn?.cards_played_this_turn ?? 0) === 0;
    if (play && firstThisTurn) return play;
    return acts.find((a) => a.kind === "end_turn") ?? acts[0];
  })();
  if (!action) {
    console.log("!! 没有可执行动作");
    break;
  }

  const before = state.players ?? [];
  state = await post("/api/action", { action: action.id });

  if (action.kind === "end_turn") {
    state._played = false;
    const ai = state.last_ai_actions ?? [];
    if (ai.length) {
      aiTurns += 1;
      const p1 = state.players?.[1];
      console.log(`\n=== AI 回合 #${aiTurns} (turn ${state.turn}) ===`);
      for (const item of ai) {
        const label = typeof item === "string" ? item : item.label ?? item.action ?? JSON.stringify(item);
        console.log("  -", label);
      }
      console.log(`  AI 场攻: ${describeBoard(p1)} | 血 ${p1?.health}`);
      console.log(`  我方血 ${state.players?.[0]?.health} 场攻: ${describeBoard(state.players?.[0])}`);
    }
  } else if (action.kind !== "choice") {
    state._played = true;
    if (action.kind === "play_card" || action.kind === "attack") {
      const p0 = state.players?.[0];
      console.log(`  [我方] ${action.label} -> 血 ${p0?.health} 场攻 ${describeBoard(p0)}`);
    }
  }
}

console.log(`\n=== 结束 ===`);
console.log(`seed=${seed} terminated=${state.terminated} truncated=${state.truncated} winner=${state.winner}`);
console.log(`总回合 turn=${state.turn} 我方血=${state.players?.[0]?.health} AI血=${state.players?.[1]?.health}`);
console.log(`出现过的动作 kind: ${[...seenKinds].join(", ")}`);
