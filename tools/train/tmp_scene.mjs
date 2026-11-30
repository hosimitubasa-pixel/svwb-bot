// 场景探针：拿 `tmp_tactics.mjs --dump` 导出的 fixture，逐步重放「可清场走法」，
// 在**每一个决策点**问一句「生产策略这里会怎么选」，一旦偏离就停在那里并打印 top 候选。
//
// 为什么这样做：整局重放（tmp_probe_turn.mjs）会因为前面某步不同而让后面的局面漂移，
// 抓不到原始场景。场景是冻结的 JSON，重放只用 `applyActionLocally`，所以稳定可复现。
//
// 用法：
//   node tools/train/tmp_scene.mjs --file logs/scenes_vs39.json --limit 6 --top 6
//   node tools/train/tmp_scene.mjs --file logs/scenes_vs39.json --id 20260201_t7_5
import { readFileSync } from 'node:fs';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildDeployOpts, pickDeployAction, loadDeployModel } from '../../src/decide/deploy.js';
import { applyActionLocally, enumerateActions } from '../../src/core/legality.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const FILE = arg('file', 'logs/scenes_vs39.json');
const LIMIT = Number(arg('limit', 6));
const TOP = Number(arg('top', 6));
const ONLY = arg('id', null);
const LAMBDA = arg('lambda', null); // 覆盖 λ，便于看「纯 Φ」与「Φ+λV」的差别

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const fixture = JSON.parse(readFileSync(FILE, 'utf8'));
const deck = lib.decks[Number(fixture.deck ?? 142)];

const over = {};
if (LAMBDA != null) over.lambda = Number(LAMBDA);
let opts;
try {
  opts = buildDeployOpts(deck, loadDeployModel(Number(fixture.deck ?? 142)).model, over);
} catch {
  opts = buildDeployOpts(deck, null, { ...over, lambda: 0 });
}

const boardStr = (b) =>
  (Array.isArray(b) ? b : [])
    .filter((u) => (u?.health ?? 0) > 0)
    .map((u) => `${u.name ?? u.cardId}(${u.attack}/${u.health})${(u.grants ?? []).length ? `[${u.grants.join('|')}]` : ''}`)
    .join(' , ') || '(空)';
const handStr = (h) => (Array.isArray(h) ? h : []).map((c) => `${c.name ?? c.cardId}(${c.cost})`).join(' , ') || '(空)';
const sig = (a) => JSON.stringify(a);
const moveStr = (a) => {
  const t = String(a?.type ?? '?');
  const c = a?.cardId ? `#${a.cardId}` : '';
  const tg = a?.targetIndex != null ? `>t${a.targetIndex}` : '';
  return `${t}${c}${tg}`;
};

console.log(`fixture ${FILE}｜deck ${fixture.deck} vs ${fixture.oppDeck}｜λ=${opts.lambda ?? '?'} steps=${opts.steps}`);

const scenes = (fixture.scenes ?? []).filter((s) => !ONLY || s.id === ONLY).slice(0, ONLY ? 999 : LIMIT);
let totalDev = 0;

for (const sc of scenes) {
  console.log(`\n${'='.repeat(78)}`);
  console.log(`${sc.id}｜seed ${sc.seed} t${sc.turn}｜期望 clearAtk=${sc.expect?.clearAtk}`);
  console.log(`  起点 我方 PP ${sc.state.me?.resource}/${sc.state.me?.maxResource} 血 ${sc.state.me?.health} ep ${sc.state.me?.epRemaining} sep ${sc.state.me?.sepRemaining}`);
  console.log(`       我方场 ${boardStr(sc.state.me?.board)}`);
  console.log(`       我方手 ${handStr(sc.state.me?.hand)}`);
  console.log(`       敌方场 ${boardStr(sc.state.opponent?.board)}`);
  console.log(`  实际走法 ${(sc.got?.moves ?? []).map(moveStr).join(' → ') || '—'}`);
  console.log(`  可清场   ${(sc.clearMoves ?? []).map(moveStr).join(' → ') || '—'}`);

  let cur = sc.state;
  let deviated = false;
  for (let i = 0; i < (sc.clearMoves ?? []).length; i += 1) {
    const want = sc.clearMoves[i];
    const pick = pickDeployAction(cur, ruleset, opts);
    const got = pick?.action ?? { type: 'END_TURN' };
    const same = sig(got) === sig(want);
    if (!same) {
      deviated = true;
      // 只在这一步打印候选排序：之后的局面已经不可达，再问没意义。
      const acts = enumerateActions(cur, ruleset) ?? [];
      const idx = new Map(acts.map((a, k) => [sig(a), k]));
      const wantIdx = idx.get(sig(want));
      const rows = (pick?.actions ?? []).map((a, k) => ({
        a,
        sc: pick.scores?.[k] ?? Number.NaN,
      }));
      rows.sort((x, y) => y.sc - x.sc);
      const rankWant = rows.findIndex((r) => sig(r.a) === sig(want));
      console.log(`  ✗ 第 ${i + 1} 步偏离：可清场要 ${moveStr(want)}，策略选了 ${moveStr(got)}`);
      console.log(`     PP 剩 ${cur.me?.resource}｜手牌 ${handStr(cur.me?.hand)}｜敌方 ${boardStr(cur.opponent?.board)}`);
      console.log(`     候选共 ${rows.length} 个，可清场动作排名 ${rankWant >= 0 ? rankWant + 1 : '不在候选里'}，wantIdx=${wantIdx ?? '?'}`);
      for (const r of rows.slice(0, TOP)) {
        const mark = sig(r.a) === sig(want) ? '  ← 可清场' : '';
        console.log(`       ${r.sc.toFixed(2).padStart(11)}  ${moveStr(r.a)}${mark}`);
      }
      if (rankWant >= 0 && rankWant >= TOP) {
        const r = rows[rankWant];
        console.log(`       ${r.sc.toFixed(2).padStart(11)}  ${moveStr(r.a)}  ← 可清场（第 ${rankWant + 1} 名）`);
      }
      break;
    }
    const nx = applyActionLocally(cur, want, ruleset);
    if (!nx) {
      console.log(`  ✗ 第 ${i + 1} 步无法执行 ${moveStr(want)}（场景与规则不一致）`);
      break;
    }
    cur = nx;
  }
  if (!deviated) {
    const foe = (cur.opponent?.board ?? []).filter((u) => (u?.health ?? 0) > 0).length;
    console.log(`  ✓ 全程与可清场走法一致（终局敌方 ${foe} 个单位）`);
  } else {
    totalDev += 1;
  }
}

console.log(`\n偏离 ${totalDev} / ${scenes.length} 个场景`);
