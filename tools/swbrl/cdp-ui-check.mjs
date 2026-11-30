// 用 Chrome DevTools Protocol 驱动真实浏览器：进入对局 → 点击手牌 → 截图，
// 验证 CARD DETAIL 面板确实会显示卡牌效果文本。
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const PORT = 9333;
const OUT_DIR = "E:\\dswork\\cardbot\\data\\logs\\swb-rl";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

mkdirSync(OUT_DIR, { recursive: true });

const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--hide-scrollbars",
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${process.env.TEMP}\\cdp-profile-${Date.now()}`,
    "--window-size=1680,1100",
    "about:blank",
  ],
  { stdio: "ignore" },
);

let ws = null;
let nextId = 1;
const pending = new Map();

function send(method, params = {}, sessionId) {
  const id = nextId++;
  const payload = { id, method, params };
  if (sessionId) payload.sessionId = sessionId;
  ws.send(JSON.stringify(payload));
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`timeout: ${method}`));
      }
    }, 60000);
  });
}

async function main() {
  // 等 CDP 端口就绪
  let version = null;
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (res.ok) {
        version = await res.json();
        break;
      }
    } catch {}
    await sleep(500);
  }
  if (!version) throw new Error("CDP 未就绪");

  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = targets.find((t) => t.type === "page");
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  });

  await send("Page.enable");
  await send("Runtime.enable");

  const errors = [];
  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data);
    if (msg.method === "Runtime.exceptionThrown") {
      errors.push(msg.params?.exceptionDetails?.text ?? "unknown");
    }
  });

  await send("Page.navigate", { url: "http://localhost:3000/" });
  await sleep(12000);

  const shot = async (name) => {
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    const path = `${OUT_DIR}\\${name}.png`;
    writeFileSync(path, Buffer.from(data, "base64"));
    console.log(`截图 ${path}`);
  };

  await shot("cdp-01-mulligan");

  // 换牌阶段：点「保留全部」
  const keepAll = await send("Runtime.evaluate", {
    expression: `(() => {
      const btn = [...document.querySelectorAll('button')]
        .find((b) => b.textContent.includes('保留全部'));
      if (btn) { btn.click(); return 'clicked: ' + btn.textContent.trim().slice(0, 30); }
      return 'not-found';
    })()`,
    returnByValue: true,
  });
  console.log("保留全部 ->", keepAll.result.value);
  await sleep(9000);

  // 读出手牌按钮的 aria-label，方便定位
  const handInfo = await send("Runtime.evaluate", {
    expression: `(() => {
      const tiles = [...document.querySelectorAll('.card-tile')];
      return {
        count: tiles.length,
        labels: tiles.slice(0, 8).map((t) => t.getAttribute('aria-label')),
        hasDetailPanel: !!document.querySelector('.card-detail'),
        detailText: document.querySelector('.card-detail')?.innerText ?? null,
      };
    })()`,
    returnByValue: true,
  });
  console.log("手牌:", JSON.stringify(handInfo.result.value, null, 2));

  // 点击第一张手牌
  const click = await send("Runtime.evaluate", {
    expression: `(() => {
      const tile = document.querySelector('.card-tile');
      if (!tile) return 'no-tile';
      tile.click();
      return 'clicked';
    })()`,
    returnByValue: true,
  });
  console.log("点击手牌 ->", click.result.value);
  await sleep(1500);

  const detail = await send("Runtime.evaluate", {
    expression: `(() => {
      const panel = document.querySelector('.card-detail');
      if (!panel) return { found: false };
      return {
        found: true,
        isEmpty: panel.classList.contains('is-empty'),
        title: panel.querySelector('h3')?.innerText ?? null,
        meta: panel.querySelector('.card-detail-meta')?.innerText ?? null,
        keywords: panel.querySelector('.card-detail-keywords')?.innerText ?? null,
        text: panel.querySelector('.card-detail-text')?.innerText ?? null,
      };
    })()`,
    returnByValue: true,
  });
  console.log("CARD DETAIL:", JSON.stringify(detail.result.value, null, 2));

  await shot("cdp-02-card-selected");
  console.log("页面异常:", errors.length === 0 ? "无" : errors);
}

try {
  await main();
} finally {
  ws?.close();
  chrome.kill();
}
