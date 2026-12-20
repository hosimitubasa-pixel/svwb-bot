// 连击妖终极4：均匀 500 局/对局（共 7,000 局）采样 + 四路线训练 + 盲测验收
//
// 严格遵循 docs 第 4.2–4.3 节：
//   - 采样：me=te(6000) vs harvestOpp=te(4000)，mulligan off，forks=4 / topK=4
//   - 训练：reg64 / d2_reg / d3_reg / d3_hybrid × λ=0.25 / 0.5 / 1.0
//   - 门禁：① 首测 pairedDiff > +1pp 且 t >= 0.5；② 独立种子复验 pairedDiff > 0；
//           ③ 合并 eval+confirm pairedDiff > +1pp 且 t >= 0.8
// 与通用管线唯一的差别：采样阶段改为 14 套强敌每套严格 500 局（先攻 250 + 后攻 250）。
//
// 用法：node tools/train/train-comboelf-500pm.mjs

import { cpus } from 'node:os';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadDeckFile, buildMatchupSchedule } from './meta-pool.mjs';
import { createEvalPool, compareEvaluations } from './parallel-eval.mjs';

const envInt = (name, dflt) => {
  const raw = process.env[name];
  if (raw == null || raw === '') return dflt;
  const n = Math.trunc(Number(raw));
  return Number.isFinite(n) && n > 0 ? n : dflt;
};
// 默认严格按说明书：500 局/对局、280 局盲测、280 局复验。
// 下列环境变量仅用于本地 smoke/回归（例如 PER_MATCHUP=2 EVAL_GAMES=28），不改变默认口径。
const PER_MATCHUP = envInt('COMBOELF_500PM_PER_MATCHUP', 500);
const SEED = envInt('COMBOELF_500PM_SEED', 20261212);
const OUT_DIR = process.env.COMBOELF_500PM_OUT_DIR || 'logs/train_v/comboelf-500pm-20261212';
const NO_DEPLOY = String(process.env.COMBOELF_500PM_NO_DEPLOY ?? '') === '1';
const DECK_PATH = 'data/decks/z-meta-精灵-连击妖终极4.json';
const MODEL_PATH = 'data/phi-learned-comboelf-v2-pw.json';
const DECK_INDEX = 152;
const LABEL = '连击妖终极4';

const workers = Math.min(18, Math.max(1, cpus().length - 2));
const localPy = join(process.cwd(), '.tools', 'python', 'python.exe');
const pyBin = existsSync(localPy) ? localPy : 'python';

function mergeEvaluationsForCompare(resA, resB, pool) {
  const gamesA = resA.gamesList ?? [];
  const gamesB = (resB.gamesList ?? []).map((g) => ({ ...g, gameIdx: 100000 + g.gameIdx }));
  const allGames = [...gamesA, ...gamesB];
  const byOpp = pool.map((e) => ({ weight: e.weight, games: 0, scoreSum: 0 }));
  for (const g of allGames) {
    const m = byOpp[g.oppIndex];
    if (!m) continue;
    m.games += 1;
    m.scoreSum += g.winner === 'me' ? 1 : g.winner === 'opponent' ? 0 : 0.5;
  }
  let wSum = 0;
  let scoreW = 0;
  for (const m of byOpp) {
    if (m.games <= 0) continue;
    wSum += m.weight;
    scoreW += m.weight * (m.scoreSum / m.games);
  }
  const nA = Math.max(1, gamesA.length);
  const nB = Math.max(1, gamesB.length);
  return {
    gamesList: allGames,
    weightedWinrate: wSum > 0 ? scoreW / wSum : resA.weightedWinrate,
    compositeScore: (resA.compositeScore * nA + resB.compositeScore * nB) / (nA + nB),
  };
}

const poolObj = createEvalPool({
  workers,
  profile: 'strong',
  includeLalaMirror: true,
  oppArm: 'te',
  oppTeNodeCap: 6000,
  backend: 'rust',
});

try {
  const workDir = join(OUT_DIR, 'comboelf');
  mkdirSync(workDir, { recursive: true });
  const dataPrefix = join(workDir, 'data');
  const deck = loadDeckFile(DECK_PATH);

  // 1. 构建严格每对局 500 局（250 先攻 + 250 后攻）的等权采样赛程
  const uniformPool = poolObj.pool.map((e) => ({ ...e, weight: 1 }));
  const totalHarvestGames = uniformPool.length * PER_MATCHUP; // 14 * 500 = 7000
  const { schedule: harvestSched, pairCounts } = buildMatchupSchedule(uniformPool, totalHarvestGames, SEED);
  console.log(
    `[1/3] 均匀反事实采样: ${uniformPool.length} 套强敌 × ${PER_MATCHUP} 局 = ${harvestSched.length} 局 ` +
    `(pairCounts=${pairCounts.join(',')})`,
  );

  const hv = await poolObj.harvestPhiVec(deck, {
    meArm: 'te',
    modelPath: MODEL_PATH,
    teNodeCap: 6000,
    mulliganMode: 'off',
    forks: 4,
    topK: 4,
    harvestOppArm: 'te',
    harvestOppTeNodeCap: 4000,
    games: harvestSched.length,
    baseSeed: SEED,
    schedule: harvestSched,
    deckKey: 'hv-comboelf',
    outPrefix: dataPrefix,
  });
  console.log(
    `  -> 样本=${hv.samples} (validGroups=${hv.validGroups}, noInfoGroups=${hv.noInfoGroups}, replayFails=${hv.replayFails}) ` +
    `主局=${hv.wins}W/${hv.losses}L/${hv.draws}D rejects=${hv.rejects} errs=${hv.deciderErrors} 耗时=${(hv.elapsedMs / 1000).toFixed(1)}s`,
  );
  if (hv.replayFails > 0 || hv.rejects > 0 || hv.deciderErrors > 0) {
    throw new Error(`采样健康检查未通过: replayFails=${hv.replayFails}, rejects=${hv.rejects}, errs=${hv.deciderErrors}`);
  }
  if (hv.samples < 50 || hv.validGroups < 20) {
    throw new Error(`采集反事实有效样本过少: samples=${hv.samples}, validGroups=${hv.validGroups}`);
  }

  // 2. 四路线深度学习训练 (--deep --big-mlp)
  const candRegPath = join(workDir, 'cand-reg.json');
  const candD2RegPath = join(workDir, 'cand-d2-reg.json');
  const candD3RegPath = join(workDir, 'cand-d3-reg.json');
  const candD3HybridPath = join(workDir, 'cand-d3-hybrid.json');
  const fitRuns = [
    ['--src', dataPrefix, '--out', candRegPath, '--hidden', '64', '--act', 'relu', '--cosine', '--epochs', '75', '--lr', '0.0025', '--wd', '2e-4', '--loss', 'reg', '--reg-scale', '100', '--reg-hp', '0.02', '--deck-index', String(DECK_INDEX), '--deck-name', `${LABEL}-reg64`],
    ['--src', dataPrefix, '--out', candD2RegPath, '--layers', '128,64', '--act', 'silu', '--dropout', '0.10', '--cosine', '--epochs', '80', '--lr', '0.002', '--wd', '2e-4', '--loss', 'reg', '--reg-scale', '100', '--reg-hp', '0.02', '--deck-index', String(DECK_INDEX), '--deck-name', `${LABEL}-d2_reg`],
    ['--src', dataPrefix, '--out', candD3RegPath, '--layers', '128,128,64', '--act', 'silu', '--residual', '--dropout', '0.10', '--cosine', '--epochs', '85', '--lr', '0.002', '--wd', '2e-4', '--loss', 'reg', '--reg-scale', '100', '--reg-hp', '0.02', '--deck-index', String(DECK_INDEX), '--deck-name', `${LABEL}-d3_reg`],
    ['--src', dataPrefix, '--out', candD3HybridPath, '--layers', '128,128,64', '--act', 'silu', '--residual', '--dropout', '0.10', '--cosine', '--epochs', '85', '--lr', '0.002', '--wd', '2e-4', '--loss', 'hybrid', '--hybrid-pw-w', '0.6', '--reg-scale', '100', '--reg-hp', '0.02', '--deck-index', String(DECK_INDEX), '--deck-name', `${LABEL}-d3_hybrid`],
  ];
  console.log('[2/3] PyTorch 四路线训练中 (reg64 / d2_reg / d3_reg / d3_hybrid)...');
  for (const argsArr of fitRuns) {
    execFileSync(pyBin, ['tools/train/tmp_fit_pw_mlp.py', ...argsArr], { stdio: 'inherit' });
  }

  const candidates = [
    { kind: 'reg64', path: candRegPath, lam: 0.25 },
    { kind: 'reg64', path: candRegPath, lam: 0.5 },
    { kind: 'reg64', path: candRegPath, lam: 1.0 },
    { kind: 'd2_reg', path: candD2RegPath, lam: 0.25 },
    { kind: 'd2_reg', path: candD2RegPath, lam: 0.5 },
    { kind: 'd2_reg', path: candD2RegPath, lam: 1.0 },
    { kind: 'd3_reg', path: candD3RegPath, lam: 0.25 },
    { kind: 'd3_reg', path: candD3RegPath, lam: 0.5 },
    { kind: 'd3_reg', path: candD3RegPath, lam: 1.0 },
    { kind: 'd3_hybrid', path: candD3HybridPath, lam: 0.25 },
    { kind: 'd3_hybrid', path: candD3HybridPath, lam: 0.5 },
    { kind: 'd3_hybrid', path: candD3HybridPath, lam: 1.0 },
  ];

  // 3. 环境加权同种子盲测（默认 280 局首测 + 280 局独立复验，保证每对局均有样本）
  const evalGames = envInt('COMBOELF_500PM_EVAL_GAMES', 280);
  const confirmGames = envInt('COMBOELF_500PM_CONFIRM_GAMES', 280);
  console.log(
    `[config] harvest=${harvestSched.length} (perMatchup=${PER_MATCHUP}) eval=${evalGames} confirm=${confirmGames} ` +
    `out=${OUT_DIR} noDeploy=${NO_DEPLOY}`,
  );
  console.log(`[3/3] 独立双边 te(6000) 盲测验证 (${evalGames} 局首测 -> ${confirmGames} 局复验)...`);
  const blindSched = buildMatchupSchedule(poolObj.pool, evalGames, SEED + 700000).schedule;
  const baseRes = await poolObj.evaluate(deck, {
    meArm: 'te',
    modelPath: MODEL_PATH,
    teNodeCap: 6000,
    mulliganMode: 'off',
    schedule: blindSched,
    deckKey: 'val-comboelf-base',
  });

  let best = null;
  for (const cand of candidates) {
    const candRes = await poolObj.evaluate(deck, {
      meArm: 'te',
      modelPath: cand.path,
      lambdaOverride: cand.lam,
      teNodeCap: 6000,
      mulliganMode: 'off',
      schedule: blindSched,
      deckKey: `val-comboelf-${cand.kind}-lam${cand.lam}`,
    });
    const cmp = compareEvaluations(candRes, baseRes, poolObj.pool);
    console.log(
      `  [${cand.kind}] λ=${cand.lam}: 加权胜率=${(candRes.weightedWinrate * 100).toFixed(2)}% vs 基准=${(baseRes.weightedWinrate * 100).toFixed(2)}% | ` +
      `配对差=${cmp.pairedDiff >= 0 ? '+' : ''}${(cmp.pairedDiff * 100).toFixed(2)}pp (SE=${(cmp.pairedSe * 100).toFixed(2)}pp, t=${cmp.tStat.toFixed(2)})`,
    );
    if (!best || cmp.pairedDiff > best.cmp.pairedDiff) best = { ...cand, res: candRes, cmp };
  }

  let accepted = false;
  let confirmCmp = null;
  let combinedCmp = null;
  let combinedCandWr = null;
  let combinedBaseWr = null;

  if (best && best.cmp.pairedDiff > 0.01 && best.cmp.tStat >= 0.5) {
    const confirmSched = buildMatchupSchedule(poolObj.pool, confirmGames, SEED + 900000).schedule;
    const baseConfirmRes = await poolObj.evaluate(deck, {
      meArm: 'te',
      modelPath: MODEL_PATH,
      teNodeCap: 6000,
      mulliganMode: 'off',
      schedule: confirmSched,
      deckKey: 'conf-comboelf-base',
    });
    const candConfirmRes = await poolObj.evaluate(deck, {
      meArm: 'te',
      modelPath: best.path,
      lambdaOverride: best.lam,
      teNodeCap: 6000,
      mulliganMode: 'off',
      schedule: confirmSched,
      deckKey: `conf-comboelf-${best.kind}-lam${best.lam}`,
    });
    confirmCmp = compareEvaluations(candConfirmRes, baseConfirmRes, poolObj.pool);
    const mergedCand = mergeEvaluationsForCompare(best.res, candConfirmRes, poolObj.pool);
    const mergedBase = mergeEvaluationsForCompare(baseRes, baseConfirmRes, poolObj.pool);
    combinedCmp = compareEvaluations(mergedCand, mergedBase, poolObj.pool);
    combinedCandWr = mergedCand.weightedWinrate;
    combinedBaseWr = mergedBase.weightedWinrate;
    console.log(
      `  -> 独立复验: ${confirmCmp.pairedDiff >= 0 ? '+' : ''}${(confirmCmp.pairedDiff * 100).toFixed(2)}pp (t=${confirmCmp.tStat.toFixed(2)}) | ` +
      `合并 ${evalGames + confirmGames} 局: ${(combinedCandWr * 100).toFixed(2)}% vs ${(combinedBaseWr * 100).toFixed(2)}% ` +
      `配对差=${combinedCmp.pairedDiff >= 0 ? '+' : ''}${(combinedCmp.pairedDiff * 100).toFixed(2)}pp (t=${combinedCmp.tStat.toFixed(2)})`,
    );
    accepted = confirmCmp.pairedDiff > 0 && combinedCmp.pairedDiff > 0.01 && combinedCmp.tStat >= 0.8;
  }

  if (accepted && !NO_DEPLOY) {
    copyFileSync(MODEL_PATH, MODEL_PATH.replace(/\.json$/i, '.bak.json'));
    const saved = JSON.parse(readFileSync(best.path, 'utf8'));
    saved.meta = {
      ...(saved.meta ?? {}),
      recommendedLambda: best.lam,
      loss: best.kind,
      uniformHarvestPerMatchup: PER_MATCHUP,
      blindValidated: {
        evalGames,
        confirmGames,
        firstDiff: best.cmp.pairedDiff,
        firstT: best.cmp.tStat,
        confirmDiff: confirmCmp.pairedDiff,
        confirmT: confirmCmp.tStat,
        combinedDiff: combinedCmp.pairedDiff,
        combinedT: combinedCmp.tStat,
        combinedCandWr,
        combinedBaseWr,
      },
    };
    writeFileSync(MODEL_PATH, JSON.stringify(saved, null, 1), 'utf8');
    console.log(`  => [ACCEPTED] 已部署 (${best.kind}, 推荐 λ=${best.lam}) -> ${MODEL_PATH}`);
  } else if (accepted) {
    console.log('  => [ACCEPTED-DRY] 已过三项门禁，但 NO_DEPLOY=1，未写入基线模型');
  } else {
    console.log('  => [REJECTED] 未通过三项部署门禁，保留既有基线');
  }

  const record = [{
    slug: 'comboelf',
    label: LABEL,
    samples: hv.samples,
    validGroups: hv.validGroups,
    noInfoGroups: hv.noInfoGroups,
    replayFails: hv.replayFails,
    harvestGames: hv.games,
    perMatchupGames: PER_MATCHUP,
    baseLabel: MODEL_PATH.replace('data/', ''),
    baseWr: combinedBaseWr ?? baseRes.weightedWinrate,
    bestKind: best?.kind ?? 'reg64',
    bestLam: best?.lam ?? 0,
    bestWr: combinedCandWr ?? (best?.res.weightedWinrate ?? baseRes.weightedWinrate),
    bestDiff: best?.cmp.pairedDiff ?? 0,
    bestT: best?.cmp.tStat ?? 0,
    confirmDiff: confirmCmp?.pairedDiff ?? null,
    confirmT: confirmCmp?.tStat ?? null,
    combinedDiff: combinedCmp?.pairedDiff ?? null,
    combinedT: combinedCmp?.tStat ?? null,
    status: accepted ? (NO_DEPLOY ? 'ACCEPTED_DRY' : 'ACCEPTED') : 'REJECTED',
  }];
  writeFileSync(join(OUT_DIR, 'summary.json'), JSON.stringify(record, null, 2), 'utf8');
  console.log(`[DONE] 摘要已写入 ${join(OUT_DIR, 'summary.json')}`);
} finally {
  await poolObj.close();
}

