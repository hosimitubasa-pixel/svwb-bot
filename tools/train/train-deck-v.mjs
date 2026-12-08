// 全自动多核专用 MLP V 表训练 + 同种子盲测门禁验收管线（P1）
//
// 流程（每套主力卡组闭环执行）：
//   1. 18 核并行跑双边 te(A7) vs strong 池采集 PhiVec 回合末样本；
//   2. 调 PyTorch Pairwise 训练器 (tmp_fit_pw_mlp.py) 导出 64 隐层 MLP cand.json；
//   3. 独立盲测种子同池配对验证 λ=0.5 / λ=1.0 vs 旧基线（无旧表则为纯新 Φ）；
//   4. 显著正增益（pairedDiff > 1pp 且 tStat >= 0.5）自动部署上线至 data/phi-learned-<slug>-pw.json。
//
// 用法：
//   node tools/train/train-deck-v.mjs --targets rampage
//   node tools/train/train-deck-v.mjs --targets tempoelf,fool,rampdragon,pirate,midnm,comboelf,rabbit --workers 18

import { cpus } from 'node:os';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadDeckFile, buildMatchupSchedule } from './meta-pool.mjs';
import { createEvalPool, compareEvaluations } from './parallel-eval.mjs';

export const TARGETS = {
  rampage: {
    slug: 'rampage',
    label: '人灭仇（融合仇2）',
    deckPath: 'data/decks/z-meta-复仇者-融合仇2.json',
    outModel: 'data/phi-learned-rampage-pw.json',
    oldModel: 'none',
    deckIndex: 201,
  },
  tempoelf: {
    slug: 'tempoelf',
    label: '节奏妖2',
    deckPath: 'data/decks/z-meta-精灵-节奏妖2.json',
    outModel: 'data/phi-learned-tempoelf-pw.json',
    oldModel: 'none',
    deckIndex: 202,
  },
  fool: {
    slug: 'fool',
    label: '愚者增幅4',
    deckPath: 'data/decks/zzz-meta-巫师-愚者增幅4.json',
    outModel: 'data/phi-learned-fool-v2-pw.json',
    oldModel: 'none',
    deckIndex: 155,
  },
  rampdragon: {
    slug: 'rampdragon',
    label: '跳费龙',
    deckPath: 'data/decks/tournament/503022-ランプドラゴン.json',
    outModel: 'data/phi-learned-rampdragon-pw.json',
    oldModel: 'none',
    deckIndex: 203,
  },
  pirate: {
    slug: 'pirate',
    label: '海盗皇家',
    deckPath: 'data/decks/tournament/573927-海賊ロイヤル.json',
    outModel: 'data/phi-learned-pirate-pw.json',
    oldModel: 'none',
    deckIndex: 204,
  },
  midnm: {
    slug: 'midnm',
    label: '中速梦魇',
    deckPath: 'data/decks/tournament/503027-ミッドレンジナイトメア.json',
    outModel: 'data/phi-learned-midnm-pw.json',
    oldModel: 'none',
    deckIndex: 205,
  },
  comboelf: {
    slug: 'comboelf',
    label: '连击妖终极4',
    deckPath: 'data/decks/z-meta-精灵-连击妖终极4.json',
    outModel: 'data/phi-learned-comboelf-v2-pw.json',
    oldModel: 'data/phi-learned-d152-pw.json',
    deckIndex: 152,
  },
  rabbit: {
    slug: 'rabbit',
    label: '兔教2',
    deckPath: 'data/decks/z-meta-主教-兔教2.json',
    outModel: 'data/phi-learned-rabbit-v2-pw.json',
    oldModel: 'data/phi-learned-d145-pw.json',
    deckIndex: 145,
  },
  ctrlroyal: {
    slug: 'ctrlroyal',
    label: '控制证据皇',
    deckPath: 'data/decks/zzzzz-meta-皇家-控制证据皇.json',
    outModel: 'data/phi-learned-ctrlroyal-pw.json',
    oldModel: 'none',
    deckIndex: 206,
  },
  ctrldragon: {
    slug: 'ctrldragon',
    label: '控制跳费龙',
    deckPath: 'data/decks/zzzzz-meta-龙-控制跳费龙.json',
    outModel: 'data/phi-learned-ctrldragon-pw.json',
    oldModel: 'none',
    deckIndex: 207,
  },
  highlander: {
    slug: 'highlander',
    label: '宇宙复仇者',
    deckPath: 'data/decks/tournament/573928-ハイランダーネメシス.json',
    outModel: 'data/phi-learned-highlander-pw.json',
    oldModel: 'none',
    deckIndex: 208,
  },
  amuletbishop: {
    slug: 'amuletbishop',
    label: '护符主教',
    deckPath: 'data/decks/tournament/546339-アミュレットビショップ.json',
    outModel: 'data/phi-learned-amuletbishop-pw.json',
    oldModel: 'none',
    deckIndex: 209,
  },
  aggronm: {
    slug: 'aggronm',
    label: '快攻梦魇',
    deckPath: 'data/decks/tournament/503018-アグロナイトメア.json',
    outModel: 'data/phi-learned-aggronm-pw.json',
    oldModel: 'none',
    deckIndex: 210,
  },
  facedragon: {
    slug: 'facedragon',
    label: '打脸龙',
    deckPath: 'data/decks/tournament/503021-フェイスドラゴン.json',
    outModel: 'data/phi-learned-facedragon-pw.json',
    oldModel: 'none',
    deckIndex: 211,
  },
};

const DEFAULT_ORDER = ['rampage', 'tempoelf', 'fool', 'rampdragon', 'pirate', 'midnm', 'comboelf', 'rabbit'];

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}

function resolvePythonBin() {
  const localPy = join(process.cwd(), '.tools', 'python', 'python.exe');
  return existsSync(localPy) ? localPy : 'python';
}

function mergeEvaluationsForCompare(resA, resB, pool) {
  const gamesA = resA.gamesList ?? [];
  const gamesB = (resB.gamesList ?? []).map((g) => ({ ...g, gameIdx: 100000 + g.gameIdx }));
  const allGames = [...gamesA, ...gamesB];
  // 按权重汇总环境加权胜率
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
  const compositeScore = (resA.compositeScore * nA + resB.compositeScore * nB) / (nA + nB);
  return {
    gamesList: allGames,
    weightedWinrate: wSum > 0 ? scoreW / wSum : resA.weightedWinrate,
    compositeScore,
  };
}

function renderSummaryMd(records) {
  const pct = (x) => `${(x * 100).toFixed(2)}%`;
  const pp = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(2)}pp`;
  const lines = [
    '# 专用 MLP V 表全自动训练与盲测验收汇总',
    '',
    '| 目标 | 反事实样本 (组/局) | 基准模型 | 基准胜率 | 候选最优 | 首测差值 | 独立复验 | 合并配对增益 | 合并 t 值 | 验收结论 |',
    '|---|---:|---|---:|---|---:|---:|---:|---:|---|',
    ...records.map((r) => {
      const confStr = r.confirmDiff != null ? pp(r.confirmDiff) : '—';
      const combDiff = r.combinedDiff != null ? r.combinedDiff : r.bestDiff;
      const combT = r.combinedT != null ? r.combinedT : r.bestT;
      return `| ${r.label} (\`${r.slug}\`) | ${r.samples} (${r.validGroups ?? 0}组/${r.harvestGames}局) | ${r.baseLabel} | ${pct(r.baseWr)} | ` +
        `${r.bestKind ?? 'pw'} λ=${r.bestLam} (${pct(r.bestWr)}) | ${pp(r.bestDiff)} | ` +
        `${confStr} | ${pp(combDiff)} | ${combT.toFixed(2)} | **${r.status}** |`;
    }),
  ];
  return lines.join('\n');
}

export async function trainDeckV(opts = {}) {
  const rawTargets = String(opts.targets ?? DEFAULT_ORDER.join(','));
  const slugs = rawTargets.split(',').map((s) => s.trim()).filter((s) => TARGETS[s]);
  if (slugs.length === 0) throw new Error(`没有有效的训练目标: ${rawTargets}`);

  const harvestGames = Math.max(40, Math.trunc(Number(opts.harvestGames ?? 320)));
  const evalGames = Math.max(24, Math.trunc(Number(opts.evalGames ?? 120)));
  const confirmGames = Math.max(24, Math.trunc(Number(opts.confirmGames ?? 96)));
  const forks = Math.max(1, Math.trunc(Number(opts.forks ?? 4)));
  const topK = Math.max(2, Math.trunc(Number(opts.topK ?? 4)));
  const harvestOppArm = String(opts.harvestOppArm ?? 'r12mix');
  const meArm = String(opts.meArm ?? 'te');
  const oppArm = String(opts.oppArm ?? 'te');
  const teNodeCap = Number(opts.teNodeCap ?? 6000);
  const oppTeNodeCap = Number(opts.oppTeNodeCap ?? teNodeCap);
  const workers = Number(opts.workers ?? Math.min(18, Math.max(1, cpus().length - 2)));
  const seed = Math.trunc(Number(opts.seed ?? 20260501));
  const resume = Boolean(opts.resume);

  const rootDir = join('logs', 'train_v');
  mkdirSync(rootDir, { recursive: true });
  const pyBin = resolvePythonBin();
  const statePath = join(rootDir, 'summary.json');
  const existing = resume && existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : [];
  const recordsMap = new Map(existing.map((r) => [r.slug, r]));

  const poolObj = createEvalPool({
    workers,
    profile: 'strong',
    includeLalaMirror: true,
    oppArm,
    oppTeNodeCap,
  });

  try {
    for (let idx = 0; idx < slugs.length; idx += 1) {
      const t = TARGETS[slugs[idx]];
      const prev = recordsMap.get(t.slug);
      if (resume && prev && prev.status === 'ACCEPTED' && existsSync(t.outModel)) {
        console.log(`[TrainV] 跳过已验收目标: ${t.label} -> ${t.outModel}`);
        continue;
      }

      const workDir = join(rootDir, t.slug);
      mkdirSync(workDir, { recursive: true });
      const dataPrefix = join(workDir, 'data');
      const candPwPath = join(workDir, 'cand-pw.json');
      const candRegPath = join(workDir, 'cand-reg.json');
      const deck = loadDeckFile(t.deckPath);

      console.log(`\n[TrainV ${idx + 1}/${slugs.length}] === ${t.label} (${t.slug}) ===`);
      console.log(`[1/3] 并行反事实分叉采样 (${harvestGames} 局 × ${forks} forks × topK=${topK}, ${workers} workers, me=${meArm} vs harvestOpp=${harvestOppArm})...`);
      const hv = await poolObj.harvestPhiVec(deck, {
        meArm,
        modelPath: t.oldModel === 'none' ? 'none' : t.oldModel,
        teNodeCap,
        forks,
        topK,
        harvestOppArm,
        games: harvestGames,
        baseSeed: seed + idx * 100003,
        deckKey: `hv-${t.slug}`,
        outPrefix: dataPrefix,
      });
      console.log(
        `  -> 样本=${hv.samples} (validGroups=${hv.validGroups}, noInfoGroups=${hv.noInfoGroups}, replayFails=${hv.replayFails}) ` +
        `主局=${hv.wins}W/${hv.losses}L/${hv.draws}D rejects=${hv.rejects} errs=${hv.deciderErrors} 耗时=${(hv.elapsedMs / 1000).toFixed(1)}s`,
      );
      if (hv.replayFails > 0) {
        console.warn(`  ⚠️ [警告] 出现 ${hv.replayFails} 次反事实重放失败，请核查确定性！`);
      }
      if (hv.samples < 50 || hv.validGroups < 20) {
        throw new Error(`${t.slug} 采集反事实有效样本过少: samples=${hv.samples}, validGroups=${hv.validGroups}`);
      }

      console.log('[2/3] PyTorch 双路线 MLP 训练中 (pw H=64 + reg H=32)...');
      execFileSync(
        pyBin,
        [
          'tools/train/tmp_fit_pw_mlp.py',
          '--src', dataPrefix,
          '--out', candPwPath,
          '--hidden', '64',
          '--epochs', '50',
          '--lr', '0.003',
          '--wd', '1e-4',
          '--loss', 'pw',
          '--match-anchor', 'data/phi-learned-d11-pw.json',
          '--deck-index', String(t.deckIndex),
          '--deck-name', `${t.label}-pw`,
        ],
        { stdio: 'inherit' },
      );
      execFileSync(
        pyBin,
        [
          'tools/train/tmp_fit_pw_mlp.py',
          '--src', dataPrefix,
          '--out', candRegPath,
          '--hidden', '32',
          '--epochs', '60',
          '--lr', '0.0025',
          '--wd', '1e-4',
          '--loss', 'reg',
          '--reg-scale', '100',
          '--reg-hp', '0.02',
          '--deck-index', String(t.deckIndex),
          '--deck-name', `${t.label}-reg`,
        ],
        { stdio: 'inherit' },
      );

      console.log(`[3/3] 独立双边 te(${teNodeCap}) 盲测验证 (${evalGames} 局首测 -> ${confirmGames} 局复验)...`);
      const blindSched = buildMatchupSchedule(poolObj.pool, evalGames, seed + 700000 + idx * 10007).schedule;
      const baseModel = t.oldModel === 'none' ? 'none' : t.oldModel;
      const baseRes = await poolObj.evaluate(deck, {
        meArm,
        modelPath: baseModel,
        teNodeCap,
        schedule: blindSched,
        deckKey: `val-${t.slug}-base`,
      });

      const candidates = [
        { kind: 'pw', path: candPwPath, lam: 0.25 },
        { kind: 'pw', path: candPwPath, lam: 0.5 },
        { kind: 'reg', path: candRegPath, lam: 0.5 },
        { kind: 'reg', path: candRegPath, lam: 1.0 },
      ];

      let best = null;
      for (const cand of candidates) {
        const candRes = await poolObj.evaluate(deck, {
          meArm,
          modelPath: cand.path,
          lambdaOverride: cand.lam,
          teNodeCap,
          schedule: blindSched,
          deckKey: `val-${t.slug}-${cand.kind}-lam${cand.lam}`,
        });
        const cmp = compareEvaluations(candRes, baseRes, poolObj.pool);
        console.log(
          `  [${cand.kind}] λ=${cand.lam}: 加权胜率=${(candRes.weightedWinrate * 100).toFixed(2)}% vs 基准=${(baseRes.weightedWinrate * 100).toFixed(2)}% | ` +
          `配对差=${cmp.pairedDiff >= 0 ? '+' : ''}${(cmp.pairedDiff * 100).toFixed(2)}pp (SE=${(cmp.pairedSe * 100).toFixed(2)}pp, t=${cmp.tStat.toFixed(2)})`,
        );
        if (!best || cmp.pairedDiff > best.cmp.pairedDiff) {
          best = { ...cand, res: candRes, cmp };
        }
      }

      let accepted = false;
      let confirmCmp = null;
      let combinedCmp = null;
      let combinedCandWr = null;
      let combinedBaseWr = null;

      if (best && best.cmp.pairedDiff > 0.01 && best.cmp.tStat >= 0.5) {
        console.log(`  -> 首测达标 (${best.kind} λ=${best.lam}, +${(best.cmp.pairedDiff * 100).toFixed(2)}pp)，启动独立种子复验 (${confirmGames} 局)...`);
        const confirmSched = buildMatchupSchedule(poolObj.pool, confirmGames, seed + 900000 + idx * 10009).schedule;
        const baseConfirmRes = await poolObj.evaluate(deck, {
          meArm,
          modelPath: baseModel,
          teNodeCap,
          schedule: confirmSched,
          deckKey: `conf-${t.slug}-base`,
        });
        const candConfirmRes = await poolObj.evaluate(deck, {
          meArm,
          modelPath: best.path,
          lambdaOverride: best.lam,
          teNodeCap,
          schedule: confirmSched,
          deckKey: `conf-${t.slug}-${best.kind}-lam${best.lam}`,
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

      if (accepted) {
        const saved = JSON.parse(readFileSync(best.path, 'utf8'));
        saved.meta = {
          ...(saved.meta ?? {}),
          recommendedLambda: best.lam,
          loss: best.kind,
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
        writeFileSync(t.outModel, JSON.stringify(saved, null, 1), 'utf8');
        console.log(`  => [ACCEPTED] 已部署 (${best.kind}, 推荐 λ=${best.lam}) -> ${t.outModel}`);
      } else {
        console.log(`  => [REJECTED] 未通过首测或独立复验门禁，保留既有基线`);
      }

      recordsMap.set(t.slug, {
        slug: t.slug,
        label: t.label,
        samples: hv.samples,
        validGroups: hv.validGroups,
        noInfoGroups: hv.noInfoGroups,
        replayFails: hv.replayFails,
        harvestGames: hv.games,
        baseLabel: t.oldModel === 'none' ? '纯新Φ' : t.oldModel.replace('data/', ''),
        baseWr: combinedBaseWr ?? baseRes.weightedWinrate,
        bestKind: best?.kind ?? 'pw',
        bestLam: best?.lam ?? 0,
        bestWr: combinedCandWr ?? (best?.res.weightedWinrate ?? baseRes.weightedWinrate),
        bestDiff: best?.cmp.pairedDiff ?? 0,
        bestT: best?.cmp.tStat ?? 0,
        confirmDiff: confirmCmp?.pairedDiff ?? null,
        confirmT: confirmCmp?.tStat ?? null,
        combinedDiff: combinedCmp?.pairedDiff ?? null,
        combinedT: combinedCmp?.tStat ?? null,
        status: accepted ? 'ACCEPTED' : 'REJECTED',
        outModel: accepted ? t.outModel : null,
      });

      const list = Object.keys(TARGETS).filter((k) => recordsMap.has(k)).map((k) => recordsMap.get(k));
      writeFileSync(statePath, JSON.stringify(list, null, 2), 'utf8');
      writeFileSync(join(rootDir, 'summary.md'), renderSummaryMd(list), 'utf8');
    }
    return [...recordsMap.values()];
  } finally {
    await poolObj.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await trainDeckV({
    targets: arg('--targets', DEFAULT_ORDER.join(',')),
    harvestGames: arg('--harvest-games', 320),
    evalGames: arg('--eval-games', 120),
    confirmGames: arg('--confirm-games', 96),
    forks: arg('--forks', 4),
    topK: arg('--top-k', 4),
    harvestOppArm: arg('--harvest-opp', 'r12mix'),
    meArm: arg('--me', 'te'),
    oppArm: arg('--opp', 'te'),
    teNodeCap: arg('--te-node-cap', 6000),
    oppTeNodeCap: arg('--opp-te-node-cap', undefined),
    workers: arg('--workers', Math.min(18, Math.max(1, cpus().length - 2))),
    seed: arg('--seed', 20260501),
    resume: process.argv.includes('--resume'),
  });
}
