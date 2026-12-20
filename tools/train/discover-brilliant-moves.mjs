// 实战操作「人类盲区妙手（Superhuman Brilliant Moves）」挖掘器（Rust 原生多线程引擎版）
//
// 原理：
//   1. 全程在 Rust 原生模拟器（MockGame + Rayon 并行）跑双边满血 te(6000) + 专属 44D V 真实对局；
//   2. 在每回合决策点（turn >= 3 && legalActs >= 4）调用 enumerate_turn_ends(perFirst: 1)，
//      分别计算「人类常规手工启发式 Φ(endSt)」与「AI 专属 V 表 + 前瞻综合分 V_te」；
//   3. 定位人类直觉首选 a_human = argmax Φ，筛出 Φ 明显落后（Φ_human - Φ_cand >= minPhiGap）
//      且严格满足 V_te >= V_te(human) - maxVTeLag 的反直觉备选 a_cand（无 END_TURN 绕门禁后门）；
//   4. 使用 MockGame::clone() + shuffle_remaining_piles(rSeed) 对 32 组真正独立重洗的后续牌序
//      执行 CRN（公共随机数）配对推演（双边 te=1500），统计净胜率反超与配对 t 值，输出图鉴。

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rememberEffects } from '../../src/core/effects.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import {
  buildRustDeciderSpec,
  buildRustMulliganSpec,
  serializeDeckForRust,
} from './decider-factory.mjs';
import { ensureRustEngineReady, rustDiscoverBrilliantMovesBatch } from './rust-bridge.mjs';
import { loadDeckFile, normalizeDeck } from './meta-pool.mjs';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}

const DEFAULT_IRON_TOP8 = [
  { name: '打脸龙1', path: 'data/decks/svwb-龙-13.json' },
  { name: '控制证据皇', path: 'data/decks/zzzzz-meta-皇家-控制证据皇.json' },
  { name: '证据皇2', path: 'data/decks/svwb-龟-证据皇家-01.json' },
  { name: '打脸龙', path: 'data/decks/tournament/503021-フェイスドラゴン.json' },
  { name: '进化兔教1', path: 'data/decks/svwb-主教-17.json' },
  { name: '证据梦魇1', path: 'data/decks/svwb-梦魇-15.json' },
  { name: '拉拉证据土', path: 'data/decks/zzzzz-meta-巫师-拉拉证据土.json' },
  { name: '连击妖终极4', path: 'data/decks/z-meta-精灵-连击妖终极4.json' },
];

function classifyBlindspot(f) {
  const h = f.humanFirstType;
  const c = f.candFirstType;
  if (c === 'END_TURN' && h !== 'END_TURN') return '反直觉忍耐 / 留牌保节奏';
  const isEvo = (t) => t === 'EVOLVE' || t === 'SUPER_EVOLVE';
  if (isEvo(h) && !isEvo(c)) return '保留关键进化/超进化资源';
  if (isEvo(c) && !isEvo(h)) return '提前交进化抢节奏/铺任务';
  if (h === 'ATTACK' && f.humanTargetKind === 'UNIT' && c === 'ATTACK' && f.candTargetKind === 'LEADER') {
    return '弃解场转抢血施压';
  }
  if (h === 'ATTACK' && f.humanTargetKind === 'LEADER' && c === 'ATTACK' && f.candTargetKind === 'UNIT') {
    return '弃打脸优先控场/护关键体';
  }
  if (h === 'PLAY_CARD' && c === 'PLAY_CARD') {
    return `出牌顺序/抉择盲区 (Φ差 ${f.phiGap.toFixed(1)})`;
  }
  return `跨类型全局远见 (Φ差 ${f.phiGap.toFixed(1)})`;
}

export async function discoverBrilliantMoves(opts = {}) {
  ensureRustEngineReady();
  const ruleset = await loadRuleset();
  const cards = loadCards();
  rememberEffects(ruleset, cards);

  const outPath = String(opts.out ?? join('logs', 'league', 'brilliant-moves-rust-iron15-20261210.md'));
  const rolloutsPerBranch = Math.max(10, Math.trunc(Number(opts.rollouts ?? 32)));
  const minPhiGap = Number(opts.minPhiGap ?? 12);
  const minWrGain = Number(opts.minWrGain ?? 0.25);
  const maxVTeLag = Number(opts.maxVTeLag ?? 5);
  const maxChecksPerGame = Math.max(1, Math.trunc(Number(opts.maxChecks ?? 4)));
  const mainCap = Math.max(500, Math.trunc(Number(opts.mainCap ?? 6000)));
  const fastCap = Math.max(200, Math.trunc(Number(opts.fastCap ?? 1500)));
  const mulliganMode = String(opts.mulligan ?? 'auto');
  const baseSeed = Math.trunc(Number(opts.seed ?? 20263900));
  const deckSpecs = Array.isArray(opts.deckSpecs) && opts.deckSpecs.length >= 2 ? opts.deckSpecs : DEFAULT_IRON_TOP8;

  const rosterDecks = deckSpecs.map((s) => normalizeDeck(loadDeckFile(s.path), s.name));
  const mainDeciders = rosterDecks.map((d) =>
    buildRustDeciderSpec('te', {
      deck: d,
      ruleset,
      cards,
      modelPath: 'auto',
      teNodeCap: mainCap,
      useTurnCache: false,
    }),
  );
  const fastDeciders = rosterDecks.map((d) =>
    buildRustDeciderSpec('te', {
      deck: d,
      ruleset,
      cards,
      modelPath: 'auto',
      teNodeCap: fastCap,
      perFirstCap: 250,
      useTurnCache: false,
    }),
  );
  const rosterMulligans =
    mulliganMode && mulliganMode !== 'off' && mulliganMode !== 'none'
      ? rosterDecks.map((d) => buildRustMulliganSpec(mulliganMode, d))
      : null;

  const tasks = [];
  let matchIdx = 0;
  for (let i = 0; i < rosterDecks.length; i += 1) {
    for (let j = 0; j < rosterDecks.length; j += 1) {
      if (i === j) continue;
      tasks.push({
        matchIdx: matchIdx++,
        aIdx: i,
        bIdx: j,
        seat: (i + j) % 2 === 0 ? 'first' : 'second',
        seed: baseSeed + i * 131 + j * 17,
      });
    }
  }

  console.log(
    `[BrilliantMoves Rust] 启动 ${rosterDecks.length} 套交叉 (${tasks.length} 场, mulligan=${mulliganMode}, mainTe=${mainCap}, fastTe=${fastCap}, rollouts=${rolloutsPerBranch}, minPhiGap=${minPhiGap}, minWrGain=${(minWrGain * 100).toFixed(0)}pp, maxVTeLag=${maxVTeLag})...`,
  );

  const res = rustDiscoverBrilliantMovesBatch({
    rosterDecks: rosterDecks.map((d) => serializeDeckForRust(d)),
    mainDeciders,
    fastDeciders,
    ...(rosterMulligans ? { rosterMulligans } : {}),
    tasks,
    rolloutsPerBranch,
    minPhiGap,
    minWrGain,
    maxVTeLag,
    maxChecksPerGame,
    maxTurns: 45,
  });

  const scannedDecisions = Number(res?.scannedDecisions ?? 0);
  const evaluatedForks = Number(res?.evaluatedForks ?? 0);
  const rejects = Number(res?.rejects ?? 0);
  const deciderErrors = Number(res?.deciderErrors ?? 0);
  const elapsedMs = Number(res?.elapsedMs ?? 0);
  const rawFindings = Array.isArray(res?.findings) ? res.findings : [];

  const findings = rawFindings.map((f) => ({
    ...f,
    myName: deckSpecs[f.aIdx]?.name ?? `Deck#${f.aIdx}`,
    oppName: deckSpecs[f.bIdx]?.name ?? `Deck#${f.bIdx}`,
    category: classifyBlindspot(f),
  }));
  findings.sort((a, b) => b.surpriseScore - a.surpriseScore);

  const nonBinaryCount = findings.filter(
    (f) => (f.wrHuman > 0.0001 && f.wrHuman < 0.9999) || (f.wrCand > 0.0001 && f.wrCand < 0.9999),
  ).length;
  const pct = (x) => `${(x * 100).toFixed(1)}%`;
  const pp = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}pp`;

  const catCount = new Map();
  for (const f of findings) catCount.set(f.category, (catCount.get(f.category) ?? 0) + 1);

  const top = findings.slice(0, 20);
  const lines = [
    '# 铁血 15 强实战「人类盲区妙手（Superhuman Brilliant Moves）」图鉴（Rust 原生引擎版）',
    '',
    `- **运行引擎**：Rust 原生模拟器（\`MockGame::clone\` + \`shuffle_remaining_piles\` CRN 真多牌序 + Rayon 并行），耗时 \`${(elapsedMs / 1000).toFixed(1)}s\`，\`rejects=${rejects}, deciderErrors=${deciderErrors}\``,
    `- **扫描规模**：覆盖 ${rosterDecks.length} 大跨职业主力卡组（${deckSpecs.map((d) => d.name).join(' / ')}）共 **${tasks.length}** 场强强对话（\`mulligan=${mulliganMode}\`, \`mainTe=${mainCap}\`, \`fastTe=${fastCap}\`），扫描决策点 **${scannedDecisions}** 个，对 **${evaluatedForks}** 处高置信反直觉分支完成 **${rolloutsPerBranch} 组独立重洗牌序** CRN 配对终局验证。`,
    `- **严格筛选门禁**：常规手工 \`Φ\` 落后 \`≥ ${minPhiGap}\`、AI 综合估值 \`V_te\` 不落后超过 \`${maxVTeLag}\` 分（已移除 \`END_TURN\` 绕门禁后门）、且多牌序 CRN 平均胜率净反超 **\`≥ +${(minWrGain * 100).toFixed(0)}pp\`**。`,
    `- **命中与去假阳性验证**：共捕获 **${findings.length}** 处真多牌序盲区妙手，其中含非极值中间胜率（\`0% < 胜率 < 100%\`）条目 **${nonBinaryCount} / ${findings.length}** 条，彻底消除固定牌序 \`0%→100%\` 假阳性。`,
    '',
    '## 一、盲区类型分布规律',
    ...(catCount.size > 0
      ? [...catCount.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `- **${k}**：${v} 次`)
      : ['- _本次严格门禁下暂无命中条目_']),
    '',
    '## 二、Top 实盘盲区妙手详解',
  ];

  top.forEach((f, idx) => {
    const handStr = Array.isArray(f.hand) ? f.hand.join(', ') : '';
    const myBoardStr = Array.isArray(f.myBoard) && f.myBoard.length > 0 ? f.myBoard.join(', ') : '空';
    const oppBoardStr = Array.isArray(f.oppBoard) && f.oppBoard.length > 0 ? f.oppBoard.join(', ') : '空';
    const vDiff = f.vTeCand - f.vTeHuman;
    lines.push(
      `### ${idx + 1}. 【${f.category}】${f.myName} vs ${f.oppName}（${f.seat === 'first' ? '先手' : '后手'} T${f.turn}）`,
      `- **对局快照**：我方血 \`${f.myHp}\` / PP \`${f.pp}/${f.maxPp}\` / EP \`${f.ep}\` / SEP \`${f.sep}\` / 土印 \`${f.sigil}\` | 敌血 \`${f.oppHp}\``,
      `- **我方手牌**：${handStr}`,
      `- **场面对比**：我方 [${myBoardStr}] vs 敌方 [${oppBoardStr}]`,
      `- **人类常规直觉（Φ=${f.phiHuman.toFixed(1)}, V_te=${f.vTeHuman.toFixed(1)}）**：${f.humanLine} → ${f.validRollouts} 组独立牌序胜率 **${pct(f.wrHuman)}**`,
      `- **AI 盲区妙手（Φ=${f.phiCand.toFixed(1)} [落后 -${f.phiGap.toFixed(1)}], V_te=${f.vTeCand.toFixed(1)} [${vDiff >= 0 ? '+' : ''}${vDiff.toFixed(1)}]）**：**${f.candLine}** → ${f.validRollouts} 组独立牌序胜率 **${pct(f.wrCand)}**（实盘净反超 **${pp(f.wrGain)}**, 配对 \`t=${f.pairedT.toFixed(2)}\`）`,
      '',
    );
  });

  if (findings.length === 0) {
    lines.push(`_本次严格门禁下（minPhiGap=${minPhiGap}, minWrGain=+${(minWrGain * 100).toFixed(0)}pp, maxVTeLag=${maxVTeLag}）未命中条目。_`);
  }

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, lines.join('\n'), 'utf8');
  console.log(
    `[BrilliantMoves Rust 完成] 决策点=${scannedDecisions}, 反直觉分支=${evaluatedForks}, 命中=${findings.length} (含中间胜率 ${nonBinaryCount}/${findings.length}), rejects=${rejects}, errs=${deciderErrors}, 耗时=${(elapsedMs / 1000).toFixed(1)}s | 已写入: ${outPath}`,
  );
  return { outPath, scannedDecisions, evaluatedForks, rejects, deciderErrors, findings };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await discoverBrilliantMoves({
    out: arg('--out', undefined),
    rollouts: arg('--rollouts', 32),
    minPhiGap: arg('--min-phi-gap', 12),
    minWrGain: arg('--min-wr-gain', 0.25),
    maxVTeLag: arg('--max-v-te-lag', 5),
    maxChecks: arg('--max-checks', 4),
    mainCap: arg('--main-cap', 6000),
    fastCap: arg('--fast-cap', 1500),
    mulligan: arg('--mulligan', 'auto'),
    seed: arg('--seed', 20263900),
  });
}
