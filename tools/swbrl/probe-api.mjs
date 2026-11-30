// 探 POST /api/new-match 的请求/响应形状，为后续自动对局脚本打底。
const BASE = "http://127.0.0.1:8765";

const res = await fetch(`${BASE}/api/new-match`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ seed: 42 }),
});
console.log("status:", res.status);
const payload = await res.json();
if (!res.ok) {
  console.log(JSON.stringify(payload, null, 1).slice(0, 2000));
  process.exit(1);
}
console.log("顶层键:", Object.keys(payload).join(", "));
const state = payload.state ?? payload;
console.log("state 键:", Object.keys(state).join(", "));
console.log(JSON.stringify(state, null, 1).slice(0, 2500));
