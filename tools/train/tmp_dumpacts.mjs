// 从回放 HTML 里抽出 `window.__REPLAY__` 的动作序列，用来核对具体回合的决策口径。
// 用法：node tools/train/tmp_dumpacts.mjs --file logs/replays/replay_20260201_g4_pair.html [--turns 3,4,5]
import { readFileSync } from 'node:fs';

const A = process.argv.slice(2);
const arg = (k, d) => {
  const i = A.indexOf(`--${k}`);
  return i >= 0 ? A[i + 1] : d;
};
const FILE = arg('file', 'logs/replays/replay_20260201_g4_pair.html');
const TURNS = String(arg('turns', ''))
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n));

const html = readFileSync(FILE, 'utf8');
const m = html.match(/window\.__REPLAY__\s*=\s*(\{[\s\S]*?\});?\s*<\/script>/);
if (!m) throw new Error('找不到 window.__REPLAY__');
const rep = JSON.parse(m[1]);
console.log(`deck ${rep.deck} vs ${rep.oppDeck}｜${rep.games.length} 局`);

for (const g of rep.games) {
  console.log(`\n### ${g.label}（seed ${g.seed}）结果 ${g.result}｜${g.steps.length} 步`);
  const keys = Object.keys(g.steps[0] ?? {});
  if (!g.__keysShown) {
    console.log(`  step 字段：${keys.join(', ')}`);
    g.__keysShown = true;
  }
  for (const s of g.steps) {
    if (TURNS.length && !TURNS.includes(Number(s.turn))) continue;
    const act = s.action ?? s.act ?? s.move ?? null;
    const label = typeof act === 'string' ? act : act?.label ?? act?.text ?? JSON.stringify(act);
    const who = s.activePlayer === 'me' ? '我' : '敌';
    console.log(
      `  T${s.turn} ${who} 手${s.me?.handCount ?? '-'} PP${s.me?.resource ?? '-'}/${s.me?.maxResource ?? '-'}`
      + ` 场${s.me?.board?.length ?? 0}v${s.opponent?.board?.length ?? 0}`
      + ` 进化点${s.me?.ep ?? '-'}${s.me?.evolvedThisTurn ? '(本回合已进化)' : ''}`
      + ` ⇒ ${label ?? '（无 action 字段）'}`,
    );
  }
}
