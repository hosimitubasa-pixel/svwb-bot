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
import { writeBattle } from './battle-file.mjs';
import { createHash } from 'node:crypto';
import { appendFileSync, renameSync, mkdtempSync, readdirSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadDeckFile, buildMatchupSchedule } from './meta-pool.mjs';
import { createEvalPool, compareEvaluations } from './parallel-eval.mjs';

export const TARGETS = {
  sephie: {
    slug: 'sephie', label: '实验法', deckPath: 'data/decks/svwb-tour-14.json',
    outModel: 'data/phi-learned-sephie-pw.json', oldModel: 'none', deckIndex: 13,
  },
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
    label: '海盗皇1',
    deckPath: 'data/decks/svwb-皇家-13.json',
    outModel: 'data/phi-learned-pirate-pw.json',
    oldModel: 'none',
    deckIndex: 204,
  },
  midnm: {
    slug: 'midnm',
    label: '中速梦魇2',
    deckPath: 'data/decks/svwb-梦魇-14.json',
    outModel: 'data/phi-learned-midnm-pw.json',
    oldModel: 'none',
    deckIndex: 205,
  },
  comboelf: {
    slug: 'comboelf',
    label: '连击妖终极6',
    deckPath: 'data/training-decks/z-meta-精灵-连击妖终极6.json',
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
    label: '快攻梦魇1',
    deckPath: 'data/decks/svwb-梦魇-16.json',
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
  earthevidence: {
    slug: 'earthevidence',
    label: '证据土3',
    deckPath: 'data/decks/z-meta-巫师-证据土3.json',
    outModel: 'data/phi-learned-earthevidence-pw.json',
    oldModel: 'none',
    deckIndex: 212,
  },
  lalaevidence: {
    slug: 'lalaevidence',
    label: '拉拉证据土',
    deckPath: 'data/decks/zzzzz-meta-巫师-拉拉证据土.json',
    outModel: 'data/phi-learned-lalaevidence-pw.json',
    oldModel: 'data/phi-learned-lalaevidence-pw.json',
    deckIndex: 213,
  },
  rallyroyal: {
    slug: 'rallyroyal',
    label: '连携皇家',
    deckPath: 'data/decks/tournament/559138-連携ロイヤル.json',
    outModel: 'data/phi-learned-rallyroyal-pw.json',
    oldModel: 'none',
    deckIndex: 214,
  },
  evobishop: {
    slug: 'evobishop',
    label: '进化兔教1',
    deckPath: 'data/decks/svwb-主教-17.json',
    outModel: 'data/phi-learned-evobishop-pw.json',
    oldModel: 'data/phi-learned-rabbit-v2-pw.json',
    deckIndex: 215,
  },
  lala4: {
    slug: 'lala4',
    label: '拉拉土4',
    deckPath: 'data/decks/zzzz-meta-巫师-拉拉土4.json',
    outModel: 'data/phi-learned-lala4-v2-pw.json',
    oldModel: 'data/phi-learned-d156-pw.json',
    deckIndex: 156,
  },
  artifact: {
    slug: 'artifact',
    label: '造物仇1',
    deckPath: 'data/decks/svwb-复仇者-14.json',
    outModel: 'data/phi-learned-artifact-pw.json',
    oldModel: 'none',
    deckIndex: 216,
  },
  evidenceroyal2: {
    slug: 'evidenceroyal2',
    label: '证据皇2',
    deckPath: 'data/decks/svwb-龟-证据皇家-01.json',
    outModel: 'data/phi-learned-evidenceroyal2-pw.json',
    oldModel: 'data/phi-learned-d129-pw.json',
    deckIndex: 129,
  },
  evidencenm: {
    slug: 'evidencenm',
    label: '证据梦魇1',
    deckPath: 'data/decks/svwb-梦魇-15.json',
    outModel: 'data/phi-learned-evidencenm-pw.json',
    oldModel: 'none',
    deckIndex: 217,
  },
  boardroyal: {
    slug: 'boardroyal',
    label: '铺场连携皇',
    deckPath: 'data/decks/zzzzz-meta-皇家-铺场连携皇.json',
    outModel: 'data/phi-learned-boardroyal-pw.json',
    oldModel: 'none',
    deckIndex: 218,
  },
  evidencedragon: {
    slug: 'evidencedragon',
    label: '天噬证据跳费龙',
    deckPath: 'data/decks/zzzzz-meta-龙-天噬证据跳费龙.json',
    outModel: 'data/phi-learned-evidencedragon-pw.json',
    oldModel: 'none',
    deckIndex: 219,
  },
  anomalyelf: {
    slug: 'anomalyelf',
    label: '异形连击妖',
    deckPath: 'data/decks/zzzzz-meta-精灵-异形连击妖.json',
    outModel: 'data/phi-learned-anomalyelf-pw.json',
    oldModel: 'none',
    deckIndex: 220,
  },
  gilvadragon: {
    slug: 'gilvadragon',
    label: '打脸龙1（吉尔沃）',
    deckPath: 'data/decks/svwb-龙-13.json',
    outModel: 'data/phi-learned-gilvadragon-pw.json',
    oldModel: 'none',
    deckIndex: 221,
  },
  gremorynm: {
    slug: 'gremorynm',
    label: '中速梦魇1（格莫瑞）',
    deckPath: 'data/decks/svwb-梦魇-13.json',
    outModel: 'data/phi-learned-gremorynm-pw.json',
    oldModel: 'none',
    deckIndex: 222,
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
      const combDiff = r.combinedDiff != null ? pp(r.combinedDiff) : '—';
      const combT = r.combinedT != null ? r.combinedT.toFixed(2) : '—';
      return `| ${r.label} (\`${r.slug}\`) | ${r.samples} (${r.validGroups ?? 0}组/${r.harvestGames}局) | ${r.baseLabel} | ${pct(r.baseWr)} | ` +
        `${r.bestKind ?? 'pw'} λ=${r.bestLam} (${pct(r.bestWr)}) | ${pp(r.bestDiff)} | ` +
        `${confStr} | ${combDiff} | ${combT} | **${r.status}** |`;
    }),
  ];
  return lines.join('\n');
}

export async function trainDeckV(opts = {}) {
  const targets = opts.leagueTarget ? { [opts.leagueTarget.slug]: opts.leagueTarget } : TARGETS;
  const rawTargets = String(opts.targets ?? DEFAULT_ORDER.join(','));
  const slugs = rawTargets.split(',').map((s) => s.trim()).filter((s) => targets[s]);
  if (slugs.length === 0) throw new Error(`没有有效的训练目标: ${rawTargets}`);

  const harvestGames = Math.max(40, Math.trunc(Number(opts.harvestGames ?? 320)));
  const evalGames = Math.max(24, Math.trunc(Number(opts.evalGames ?? 120)));
  const confirmGames = Math.max(24, Math.trunc(Number(opts.confirmGames ?? 96)));
  const forks = Math.max(1, Math.trunc(Number(opts.forks ?? 4)));
  const topK = Math.max(2, Math.trunc(Number(opts.topK ?? 4)));
  const harvestOppArm = String(opts.harvestOppArm ?? 'te');
  const harvestOppTeNodeCap = opts.harvestOppCap != null ? Number(opts.harvestOppCap) : 3000;
  const meArm = String(opts.meArm ?? 'te');
  const oppArm = String(opts.oppArm ?? 'te');
  const teNodeCap = Number(opts.teNodeCap ?? 6000);
  const oppTeNodeCap = Number(opts.oppTeNodeCap ?? teNodeCap);
  const mulliganMode = String(opts.mulligan ?? 'off');
  const workers = Number(opts.workers ?? Math.min(18, Math.max(1, cpus().length - 2)));
  const backend = String(opts.backend ?? 'rust');
  const seed = Math.trunc(Number(opts.seed ?? 20260501));
  const resume = Boolean(opts.resume);
  const upgradeExisting = Boolean(opts.upgrade);
  const bigMlp = Boolean(opts.bigMlp);
  const deepMode = Boolean(opts.deep);
  const reuseData = Boolean(opts.reuseData);
  const reuseSrcDir = opts.reuseSrcDir ? String(opts.reuseSrcDir) : '';
  const extraSrcDir = opts.extraSrcDir ? String(opts.extraSrcDir) : '';

  const rootDir = String(opts.outDir ?? join('logs', 'train_v'));
  mkdirSync(rootDir, { recursive: true });
  const pyBin = resolvePythonBin();
  const statePath = join(rootDir, 'summary.json');
  const existing = resume && existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : [];
  const recordsMap = new Map(existing.map((r) => [r.slug, r]));

  const poolObj = createEvalPool({
    workers,
    profile: 'strong',
    customPool: opts.leaguePool,
    includeLalaMirror: true,
    oppArm,
    oppTeNodeCap,
    backend,
  });

  try {
    for (let idx = 0; idx < slugs.length; idx += 1) {
      const t = targets[slugs[idx]];
      const prev = recordsMap.get(t.slug);
      if (resume && prev && prev.status === 'ACCEPTED' && existsSync(t.outModel)) {
        console.log(`[TrainV] 跳过已验收目标: ${t.label} -> ${t.outModel}`);
        continue;
      }

      const workDir = join(rootDir, t.slug);
      mkdirSync(workDir, { recursive: true });
      const dataPrefix = join(workDir, 'data');
      const srcDataPrefix = reuseSrcDir ? join(reuseSrcDir, t.slug, 'data') : dataPrefix;
      const candPwPath = join(workDir, 'cand-pw.json');
      const candPw128Path = join(workDir, 'cand-pw128.json');
      const candRegPath = join(workDir, 'cand-reg.json');
      const candD2RegPath = join(workDir, 'cand-d2-reg.json');
      const candD3RegPath = join(workDir, 'cand-d3-reg.json');
      const candD3HybridPath = join(workDir, 'cand-d3-hybrid.json');
      const deck = loadDeckFile(t.deckPath);
      const baseModel = upgradeExisting && existsSync(t.outModel)
        ? t.outModel
        : (t.oldModel === 'none' ? 'none' : (existsSync(t.oldModel) ? t.oldModel : 'none'));

      console.log(`\n[TrainV ${idx + 1}/${slugs.length}] === ${t.label} (${t.slug}) | base=${baseModel} ===`);
      let hv;
      // Archive each target separately, including rejected candidates and reused inputs.
      const traceRoot = join('logs', 'train_v', 'archives');
      mkdirSync(traceRoot, { recursive: true });
      const trace = mkdtempSync(join(traceRoot, 'train-' + t.slug + '-' + new Date().toISOString().replace(/[:.]/g, '-') + '-'));
      const battles = opts.battleDir ?? join('logs', 'traces', basename(trace));
      mkdirSync(battles, { recursive: true });
      console.log('[TrainV] 训练留档 ' + trace + ' 对战明细 ' + battles);
      const recordMatch = (stage, kind = 'base', lambda = null) => (game, task) => {
        const name = [stage, kind, lambda, game.gameIdx].filter(v => v != null).join('-');
        const payload = { version: 1, stage, kind, lambda, task, archive: trace, ...game };
        writeBattle(join(battles, name + '.json.gz'), payload);
      };
      const save = (name, data) => writeFileSync(join(trace, name), JSON.stringify(data, null, 2));
      const logEval = (stage, candidate, result) => {
        appendFileSync(join(trace, 'evaluations.jsonl'), JSON.stringify({ stage, candidate, result }) + '\n');
        if (opts.gainOnly && (result.rejects || result.deciderErrors ||
            result.games !== (stage === 'blind' ? evalGames : confirmGames))) {
          throw new Error('Invalid paired evaluation: ' + stage);
        }
      };
      save('config.json', { opts, seed, idx, backend, workers, harvestGames, evalGames, confirmGames,
        forks, topK, harvestOppArm, harvestOppTeNodeCap, meArm, oppArm, teNodeCap, oppTeNodeCap,
        mulliganMode, baseModel, target: t, opponents: poolObj.pool });
      copyFileSync(t.deckPath, join(trace, 'deck.json'));
      if (baseModel !== 'none') copyFileSync(baseModel, join(trace, 'backup-before.json'));
      const canReuse = reuseData && existsSync(`${srcDataPrefix}.json`) && existsSync(`${srcDataPrefix}.x.f32`) && existsSync(`${srcDataPrefix}.y.f32`);
      let activeDataPrefix = dataPrefix;
      if (canReuse) {
        activeDataPrefix = srcDataPrefix;
        const metaInfo = JSON.parse(readFileSync(`${srcDataPrefix}.json`, 'utf8'));
        hv = {
          samples: Number(metaInfo.samples ?? 0),
          games: Number(metaInfo.games ?? harvestGames),
          wins: Number(metaInfo.wins ?? 0),
          losses: Number(metaInfo.losses ?? 0),
          draws: Number(metaInfo.draws ?? 0),
          validGroups: Number(metaInfo.validGroups ?? 0),
          noInfoGroups: Number(metaInfo.noInfoGroups ?? 0),
          replayFails: Number(metaInfo.replayFails ?? 0),
          rejects: Number(metaInfo.rejects ?? 0),
          deciderErrors: Number(metaInfo.deciderErrors ?? 0),
          elapsedMs: 0,
        };
        console.log(`[1/3] 复用既有样本 ${srcDataPrefix}: 样本=${hv.samples} (${hv.validGroups}组/${hv.games}局)`);
      } else {
        console.log(
          `[1/3] 并行反事实分叉采样 (${harvestGames} 局 × ${forks} forks × topK=${topK}, ${workers} workers, me=${meArm} vs harvestOpp=${harvestOppArm}${harvestOppTeNodeCap != null ? `(${harvestOppTeNodeCap})` : ''})...`,
        );
        hv = await poolObj.harvestPhiVec(deck, {
          meArm,
          modelPath: baseModel,
          teNodeCap,
          mulliganMode,
          forks,
          topK,
          harvestOppArm,
          harvestOppTeNodeCap,
          games: harvestGames,
          baseSeed: seed + idx * 100003,
          deckKey: `hv-${t.slug}`,
          outPrefix: dataPrefix,
        });
        console.log(
          `  -> 样本=${hv.samples} (validGroups=${hv.validGroups}, noInfoGroups=${hv.noInfoGroups}, replayFails=${hv.replayFails}) ` +
          `主局=${hv.wins}W/${hv.losses}L/${hv.draws}D rejects=${hv.rejects} errs=${hv.deciderErrors} 耗时=${(hv.elapsedMs / 1000).toFixed(1)}s`,
        );
      }
      if (hv.replayFails > 0) {
        console.warn(`  ⚠️ [警告] 出现 ${hv.replayFails} 次反事实重放失败，请核查确定性！`);
      }
      if (hv.samples < 50 || hv.validGroups < 20) {
        throw new Error(`${t.slug} 采集反事实有效样本过少: samples=${hv.samples}, validGroups=${hv.validGroups}`);
      }

      const srcList = [activeDataPrefix];
      if (extraSrcDir) {
        const extraPrefix = join(extraSrcDir, t.slug, 'data');
        if (existsSync(`${extraPrefix}.json`) && existsSync(`${extraPrefix}.x.f32`) && existsSync(`${extraPrefix}.y.f32`)) {
          srcList.push(extraPrefix);
          console.log(`  -> 附加合并数据源: ${extraPrefix}`);
        }
      }
      save('harvest.json', { sources: srcList, reused: canReuse, stats: hv });
      srcList.forEach((prefix, i) => {
        for (const ext of ['.json', '.x.f32', '.y.f32']) {
          copyFileSync(prefix + ext, join(trace, (i ? 'extra-' + i : 'data') + ext));
        }
      });
      const srcArg = srcList.join(',');

      const useBig = bigMlp || hv.samples >= 15000;
      let candidates;
      if (deepMode) {
        console.log('[2/3] PyTorch 绝对校准/混合损失四路线训练中 (reg64 + d2_reg + d3_reg + d3_hybrid)...');
        const fitRuns = [
          [
            '--src', srcArg, '--out', candRegPath,
            '--hidden', '64', '--act', 'relu', '--cosine',
            '--epochs', '75', '--lr', '0.0025', '--wd', '2e-4', '--loss', 'reg', '--reg-scale', '100', '--reg-hp', '0.02',
            '--deck-index', String(t.deckIndex), '--deck-name', `${t.label}-reg64`,
          ],
          [
            '--src', srcArg, '--out', candD2RegPath,
            '--layers', '128,64', '--act', 'silu', '--dropout', '0.10', '--cosine',
            '--epochs', '80', '--lr', '0.002', '--wd', '2e-4', '--loss', 'reg', '--reg-scale', '100', '--reg-hp', '0.02',
            '--deck-index', String(t.deckIndex), '--deck-name', `${t.label}-d2_reg`,
          ],
          [
            '--src', srcArg, '--out', candD3RegPath,
            '--layers', '128,128,64', '--act', 'silu', '--residual', '--dropout', '0.10', '--cosine',
            '--epochs', '85', '--lr', '0.002', '--wd', '2e-4', '--loss', 'reg', '--reg-scale', '100', '--reg-hp', '0.02',
            '--deck-index', String(t.deckIndex), '--deck-name', `${t.label}-d3_reg`,
          ],
          [
            '--src', srcArg, '--out', candD3HybridPath,
            '--layers', '128,128,64', '--act', 'silu', '--residual', '--dropout', '0.10', '--cosine',
            '--epochs', '85', '--lr', '0.002', '--wd', '2e-4', '--loss', 'hybrid', '--hybrid-pw-w', '0.6', '--reg-scale', '100', '--reg-hp', '0.02',
            '--deck-index', String(t.deckIndex), '--deck-name', `${t.label}-d3_hybrid`,
          ],
        ];
        for (const argsArr of fitRuns) {
          execFileSync(pyBin, ['tools/train/tmp_fit_pw_mlp.py', ...argsArr], { stdio: 'inherit' });
        }
        candidates = [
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
      } else {
        console.log(`[2/3] PyTorch ${useBig ? '三路线大容量 MLP 训练中 (pw64 + pw128 + reg64)' : '双路线 MLP 训练中 (pw64 + reg32)'}...`);
        execFileSync(
          pyBin,
          [
            'tools/train/tmp_fit_pw_mlp.py',
            '--src', srcArg,
            '--out', candPwPath,
            '--hidden', '64',
            '--epochs', useBig ? '60' : '50',
            '--lr', '0.003',
            '--wd', '1e-4',
            '--loss', 'pw',
            '--match-anchor', 'data/phi-learned-d11-pw.json',
            '--deck-index', String(t.deckIndex),
            '--deck-name', `${t.label}-pw64`,
          ],
          { stdio: 'inherit' },
        );
        if (useBig) {
          execFileSync(
            pyBin,
            [
              'tools/train/tmp_fit_pw_mlp.py',
              '--src', srcArg,
              '--out', candPw128Path,
              '--hidden', '128',
              '--epochs', '65',
              '--lr', '0.0025',
              '--wd', '2e-4',
              '--loss', 'pw',
              '--match-anchor', 'data/phi-learned-d11-pw.json',
              '--deck-index', String(t.deckIndex),
              '--deck-name', `${t.label}-pw128`,
            ],
            { stdio: 'inherit' },
          );
        }
        execFileSync(
          pyBin,
          [
            'tools/train/tmp_fit_pw_mlp.py',
            '--src', srcArg,
            '--out', candRegPath,
            '--hidden', useBig ? '64' : '32',
            '--epochs', useBig ? '70' : '60',
            '--lr', useBig ? '0.002' : '0.0025',
            '--wd', '1e-4',
            '--loss', 'reg',
            '--reg-scale', '100',
            '--reg-hp', '0.02',
            '--deck-index', String(t.deckIndex),
            '--deck-name', `${t.label}-reg`,
          ],
          { stdio: 'inherit' },
        );
        candidates = useBig
          ? [
              { kind: 'pw64', path: candPwPath, lam: 0.15 },
              { kind: 'pw64', path: candPwPath, lam: 0.25 },
              { kind: 'pw64', path: candPwPath, lam: 0.5 },
              { kind: 'pw128', path: candPw128Path, lam: 0.15 },
              { kind: 'pw128', path: candPw128Path, lam: 0.25 },
              { kind: 'pw128', path: candPw128Path, lam: 0.5 },
              { kind: 'reg64', path: candRegPath, lam: 0.25 },
              { kind: 'reg64', path: candRegPath, lam: 0.5 },
              { kind: 'reg64', path: candRegPath, lam: 1.0 },
            ]
          : [
              { kind: 'pw', path: candPwPath, lam: 0.25 },
              { kind: 'pw', path: candPwPath, lam: 0.5 },
              { kind: 'reg', path: candRegPath, lam: 0.5 },
              { kind: 'reg', path: candRegPath, lam: 1.0 },
            ];
      }

      console.log(`[3/3] 独立双边 te(${teNodeCap}) 盲测验证 (${evalGames} 局首测 -> ${confirmGames} 局复验)...`);
      for (const file of new Set(candidates.map(c => c.path))) {
        if (opts.require93) {
          const model = JSON.parse(readFileSync(file, 'utf8'));
          if (model.names?.length !== 93 || model.unifiedBoard !== false || model.featureMask !== 'auto')
            throw new Error('Expected 93d, original board scoring and deck-specific mask: ' + file);
        }
        copyFileSync(file, join(trace, basename(file)));
      }
      const blindSched = opts.blindSchedule ?? buildMatchupSchedule(poolObj.pool, evalGames, seed + 700000 + idx * 10007).schedule;
      const baseRes = await poolObj.evaluate(deck, {
        meArm,
        modelPath: baseModel,
        lambdaOverride: opts.baseLambda,
        teNodeCap,
        mulliganMode,
        onMatch: recordMatch('blind'),
        schedule: blindSched,
        deckKey: `val-${t.slug}-base`,
      });

      save('schedule.json', blindSched);
      logEval('blind', null, baseRes);
      const trials = [];
      let best = null;
      for (const cand of candidates) {
        const candRes = await poolObj.evaluate(deck, {
          meArm,
          modelPath: cand.path,
          lambdaOverride: cand.lam,
          teNodeCap,
          mulliganMode,
          onMatch: recordMatch('blind', cand.kind, cand.lam),
          schedule: blindSched,
          deckKey: `val-${t.slug}-${cand.kind}-lam${cand.lam}`,
        });
        logEval('blind', cand, candRes);
        const cmp = (opts.compareLeague ?? compareEvaluations)(candRes, baseRes, poolObj.pool);
        trials.push({ ...cand, ...cmp, winrate: candRes.weightedWinrate, rejects: candRes.rejects, errors: candRes.deciderErrors });
        console.log(
          `  [${cand.kind}] λ=${cand.lam}: 加权胜率=${(candRes.weightedWinrate * 100).toFixed(2)}% vs 基准=${(baseRes.weightedWinrate * 100).toFixed(2)}% | ` +
          `配对差=${cmp.pairedDiff >= 0 ? '+' : ''}${(cmp.pairedDiff * 100).toFixed(2)}pp (SE=${(cmp.pairedSe * 100).toFixed(2)}pp, t=${cmp.tStat.toFixed(2)})`,
        );
        if (!best || cmp.pairedDiff > best.cmp.pairedDiff || (cmp.pairedDiff === best.cmp.pairedDiff && cmp.weightedDiff > best.cmp.weightedDiff)) {
          best = { ...cand, res: candRes, cmp };
        }
      }

      let accepted = false;
      let confirmCmp = null;
      let combinedCmp = null;
      let combinedCandWr = null;
      let combinedBaseWr = null;

      if (best && (opts.gainOnly || (best.cmp.pairedDiff > 0.01 && best.cmp.tStat >= 0.5))) {
        console.log(`  -> 首测最佳 (${best.kind} λ=${best.lam}, +${(best.cmp.pairedDiff * 100).toFixed(2)}pp)，启动独立种子复验 (${confirmGames} 局)...`);
        const confirmSched = opts.confirmSchedule ?? buildMatchupSchedule(poolObj.pool, confirmGames, seed + 900000 + idx * 10009).schedule;
        const baseConfirmRes = await poolObj.evaluate(deck, {
          meArm,
          modelPath: baseModel,
          lambdaOverride: opts.baseLambda,
          teNodeCap,
          mulliganMode,
          onMatch: recordMatch('confirm'),
          schedule: confirmSched,
          deckKey: `conf-${t.slug}-base`,
        });
        const candConfirmRes = await poolObj.evaluate(deck, {
          meArm,
          modelPath: best.path,
          lambdaOverride: best.lam,
          teNodeCap,
          mulliganMode,
          onMatch: recordMatch('confirm', best.kind, best.lam),
          schedule: confirmSched,
          deckKey: `conf-${t.slug}-${best.kind}-lam${best.lam}`,
        });
        save('confirm-schedule.json', confirmSched);
        logEval('confirm', null, baseConfirmRes);
        logEval('confirm', { kind: best.kind, lam: best.lam, path: best.path }, candConfirmRes);
        confirmCmp = (opts.compareLeague ?? compareEvaluations)(candConfirmRes, baseConfirmRes, poolObj.pool);
        save('confirmation.json',confirmCmp);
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

        accepted = opts.gainOnly ? combinedCmp.pairedDiff > 0.01 + 1e-12 : opts.compareLeague
          ? confirmCmp.pairedDiff > 0.01 && confirmCmp.tStat >= 0.8 && confirmCmp.weightedDiff >= 0
          : confirmCmp.pairedDiff > 0 && combinedCmp.pairedDiff > 0.01 && combinedCmp.tStat >= 0.8;
      }

      const destination = opts.noDeploy ? join(workDir, 'approved.json') : t.outModel;
      if (accepted) {
        if (!opts.noDeploy && !opts.gainOnly && existsSync(t.outModel)) {
          copyFileSync(t.outModel, t.outModel.replace(/\.json$/i, '.bak.json'));
        }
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
        const temp = destination + '.tmp-' + process.pid;
        writeFileSync(temp, JSON.stringify(saved, null, 1), 'utf8');
        renameSync(temp, destination);
        console.log(`  => [ACCEPTED] ${opts.noDeploy ? "仅保存候选" : "已部署"} (${best.kind}, 推荐 λ=${best.lam}) -> ${destination}`);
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
        baseLabel: baseModel === 'none' ? '纯新Φ' : baseModel.replace('data/', ''),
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
        outModel: accepted ? destination : null,
        deployed: accepted && !opts.noDeploy,
        harvest: { rejects: hv.rejects, deciderErrors: hv.deciderErrors, replayFails: hv.replayFails },
        validation: { seed, evalGames, confirmGames, teNodeCap, oppTeNodeCap, mulliganMode, backend, trials },
      });

      const list = Object.keys(targets).filter((k) => recordsMap.has(k)).map((k) => recordsMap.get(k));
      save('summary.json', [recordsMap.get(t.slug)]);
      writeFileSync(join(trace, 'summary.md'), renderSummaryMd([recordsMap.get(t.slug)]));
      if (accepted) copyFileSync(destination, join(trace, 'approved.json'));
      const sha256 = Object.fromEntries(readdirSync(trace).map(file =>
        [file, createHash('sha256').update(readFileSync(join(trace, file))).digest('hex')]));
      save('manifest.json', { completed: new Date().toISOString(), sha256, perGame: true, battles });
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
    gainOnly: true,
    targets: arg('--targets', DEFAULT_ORDER.join(',')),
    harvestGames: arg('--harvest-games', 320),
    evalGames: arg('--eval-games', 120),
    confirmGames: arg('--confirm-games', 96),
    forks: arg('--forks', 4),
    topK: arg('--top-k', 4),
    harvestOppArm: arg('--harvest-opp', 'te'),
    harvestOppCap: arg('--harvest-opp-cap', 3000),
    meArm: arg('--me', 'te'),
    oppArm: arg('--opp', 'te'),
    teNodeCap: arg('--te-node-cap', 6000),
    oppTeNodeCap: arg('--opp-te-node-cap', undefined),
    mulligan: arg('--mulligan', 'off'),
    workers: arg('--workers', Math.min(18, Math.max(1, cpus().length - 2))),
    backend: arg('--backend', 'rust'),
    seed: arg('--seed', 20260501),
    outDir: arg('--out-dir', undefined),
    reuseSrcDir: arg('--reuse-src-dir', undefined),
    extraSrcDir: arg('--extra-src-dir', undefined),
    noDeploy: process.argv.includes('--no-deploy'),
    upgrade: process.argv.includes('--upgrade'),
    bigMlp: process.argv.includes('--big-mlp'),
    deep: process.argv.includes('--deep'),
    reuseData: process.argv.includes('--reuse-data'),
    resume: process.argv.includes('--resume'),
  });
}
