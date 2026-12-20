// P3：4 套主力卡组可开关轻 2-ply 公开反击前瞻同种子 A/B 实测
//
// 用法：
//   node tools/train/bench-p3-2ply.mjs --games 200 --te-cap 6000

import { mkdirSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { rememberEffects } from '../../src/core/effects.js';
import { loadMetaPool, buildMatchupSchedule, loadDeckFile, normalizeClassName } from './meta-pool.mjs';
import { aggregateResults, compareEvaluations } from './parallel-eval.mjs';
import { buildRustDeciderSpec, buildRustMulliganSpec, serializeDeckForRust } from './decider-factory.mjs';
import { ensureRustEngineReady, rustEvalMatchesBatch } from './rust-bridge.mjs';

const TARGETS_4 = [
  { key: 'evidenceroyal2', name: '证据皇2', deckPath: 'data/decks/svwb-龟-证据皇家-01.json' },
  { key: 'ctrlroyal', name: '控制证据皇', deckPath: 'data/decks/zzzzz-meta-皇家-控制证据皇.json' },
  { key: 'facedragon', name: '打脸龙', deckPath: 'data/decks/tournament/503021-フェイスドラゴン.json' },
  { key: 'evobishop', name: '进化兔教1', deckPath: 'data/decks/svwb-主教-17.json' },
];

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}

export async function runBenchP3({
  games = 200,
  teNodeCap = 6000,
  replyTopK = 4,
  replyWeight = 0.45,
  replyNodeCap = 120,
  replyThreatRatio = 0,
  mulliganMode = 'auto',
  seed = 20261900,
  outPath = join('logs', 'league', 'p3-2ply-ab-20261209.md'),
} = {}) {
  ensureRustEngineReady();
  const ruleset = await loadRuleset();
  const cards = loadCards();
  rememberEffects(cards);

  const pool = loadMetaPool({ profile: 'strong', includeLalaMirror: true });
  const totalW = pool.reduce((acc, e) => acc + Math.max(0, e.weight), 0) || 1;
  for (const e of pool) e.weight = Math.max(0, e.weight) / totalW;

  const oppDecksRust = pool.map((e) => serializeDeckForRust(e.deck));
  const oppDecidersRust = pool.map((e) =>
    buildRustDeciderSpec('te', {
      deck: e.deck,
      ruleset,
      cards,
      modelPath: 'auto',
      teNodeCap,
      useTurnCache: false,
    }),
  );

  const rows = [];
  for (let i = 0; i < TARGETS_4.length; i += 1) {
    const t = TARGETS_4[i];
    const deck = loadDeckFile(t.deckPath);
    const cls = normalizeClassName(deck);
    const sched = buildMatchupSchedule(pool, games, seed + i * 10007).schedule;
    const myDeckRust = serializeDeckForRust(deck);
    const mull = buildRustMulliganSpec(mulliganMode, deck);

    const runArm = (teOptsOverride, label) => {
      const myDecider = buildRustDeciderSpec('te', {
        deck,
        ruleset,
        cards,
        modelPath: 'auto',
        teNodeCap,
        useTurnCache: false,
        teOptsOverride,
      });
      const t0 = performance.now();
      const res = rustEvalMatchesBatch({
        myDeck: myDeckRust,
        myDecider,
        oppDecks: oppDecksRust,
        oppDeciders: oppDecidersRust,
        mulligan: mull,
        maxTurns: 45,
        collectCards: true,
        tasks: sched,
      });
      const elapsedMs = performance.now() - t0;
      const agg = aggregateResults(deck, pool, res.results ?? [], elapsedMs, { modelPath: 'auto' });
      console.log(
        `  [${t.name} | ${label}] 胜率=${(agg.weightedWinrate * 100).toFixed(2)}% 先=${(agg.firstWr * 100).toFixed(1)}% 后=${(agg.secondWr * 100).toFixed(1)}% 耗时=${(elapsedMs / 1000).toFixed(2)}s rej=${agg.rejects} err=${agg.deciderErrors}`,
      );
      return agg;
    };

    console.log(`\n[P3-2ply ${i + 1}/${TARGETS_4.length}] [${cls}] ${t.name} (${games} 局配对, te=${teNodeCap})...`);
    const base = runArm({ replyTopK: 0 }, '1-ply(off)');
    const ply2 = runArm({ replyTopK, replyWeight, replyNodeCap, replyThreatRatio }, `2-ply(K=${replyTopK},w=${replyWeight},r=${replyThreatRatio})`);
    const cmp = compareEvaluations(ply2, base, pool);
    const ratio = base.elapsedMs > 0 ? ply2.elapsedMs / base.elapsedMs : 1;
    console.log(
      `  => 配对差=${cmp.pairedDiff >= 0 ? '+' : ''}${(cmp.pairedDiff * 100).toFixed(2)}pp (t=${cmp.tStat.toFixed(2)}) | 耗时倍率=${ratio.toFixed(2)}x`,
    );

    rows.push({
      cls,
      name: t.name,
      baseWr: base.weightedWinrate,
      ply2Wr: ply2.weightedWinrate,
      diff: cmp.pairedDiff,
      tStat: cmp.tStat,
      firstDiff: ply2.firstWr - base.firstWr,
      secondDiff: ply2.secondWr - base.secondWr,
      baseSec: base.elapsedMs / 1000,
      ply2Sec: ply2.elapsedMs / 1000,
      ratio,
      rejects: base.rejects + ply2.rejects,
      errors: base.deciderErrors + ply2.deciderErrors,
    });
  }

  const pct = (x) => `${(x * 100).toFixed(2)}%`;
  const pp = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(2)}pp`;
  const posCnt = rows.filter((r) => r.diff > 0).length;
  const avgDiff = rows.reduce((a, r) => a + r.diff, 0) / rows.length;
  const avgRatio = rows.reduce((a, r) => a + r.ratio, 0) / rows.length;
  const md = [
    '# P3 可开关轻 2-ply 公开反击前瞻 A/B 实测报告',
    '',
    `- 对照配置: \`replyTopK=0\` vs \`replyTopK=${replyTopK}, replyWeight=${replyWeight}, replyNodeCap=${replyNodeCap}, replyThreatRatio=${replyThreatRatio}\` (${games} 局同种子配对, \`te=${teNodeCap}\`, \`mulligan=${mulliganMode}\`)`,
    `- 零隐藏信息约束: 对手推演阶段强制置空 \`me.hand = None\` 与 \`opponent.hand = None\`，仅模拟公开场面与 EP/SEP 反击。`,
    `- 总体统计: 净正卡组 **${posCnt}/${rows.length}** | 平均胜率差 **${pp(avgDiff)}** | 平均耗时倍率 **${avgRatio.toFixed(2)}x**`,
    '',
    '| 职业 | 卡组 | 1-ply 基线 | 2-ply 新胜率 | 配对胜率差 | t 值 | 先手变 | 后手变 | 1-ply 耗时 | 2-ply 耗时 | 耗时倍率 | 拒收/错误 |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...rows.map((r) =>
      `| ${r.cls} | ${r.name} | ${pct(r.baseWr)} | ${pct(r.ply2Wr)} | **${pp(r.diff)}** | ${r.tStat.toFixed(2)} | ` +
      `${pp(r.firstDiff)} | ${pp(r.secondDiff)} | ${r.baseSec.toFixed(2)}s | ${r.ply2Sec.toFixed(2)}s | ${r.ratio.toFixed(2)}x | ${r.rejects}/${r.errors} |`,
    ),
  ].join('\n');

  mkdirSync(join('logs', 'league'), { recursive: true });
  writeFileSync(outPath, md, 'utf8');
  console.log(`\n[P3 完成] 报告已写入: ${outPath}`);
  return { rows, posCnt, avgDiff, avgRatio };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runBenchP3({
    games: Number(arg('--games', 200)),
    teNodeCap: Number(arg('--te-cap', 6000)),
    replyTopK: Number(arg('--reply-top-k', 4)),
    replyWeight: Number(arg('--reply-weight', 0.45)),
    replyNodeCap: Number(arg('--reply-node-cap', 120)),
    replyThreatRatio: Number(arg('--reply-threat-ratio', 0)),
    mulliganMode: arg('--mulligan', 'auto'),
    seed: Number(arg('--seed', 20261900)),
    outPath: arg('--out', join('logs', 'league', 'p3-2ply-ab-20261209.md')),
  });
}
