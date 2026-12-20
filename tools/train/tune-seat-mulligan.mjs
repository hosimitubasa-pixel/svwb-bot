// P2：全 15 强先/后手分离式起手留牌寻优管线（SVWB 5v5 纯轮换）
//
// 流程：
//   1. 每套卡组先用 mulliganMode='off' 跑 320 局（te=6000 vs strong te=6000）采集分座开局边际归因
//      (`openingFirstDelta`, `openingSecondDelta`)；
//   2. 生成先/后手分离候选留牌规格（{ first, second }），并纳入已有 MULLIGAN_PRESETS 同台比较；
//   3. 独立同种子 240 局配对验证，仅当 diff >= +2.5pp && t >= 1.5 && 单座无暴跌(>-6pp) 时通过；
//   4. 写出 summary.md 与 presets.json 供回填 src/decide/mulligan.js。

import { cpus } from 'node:os';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MULLIGAN_PRESETS } from '../../src/decide/mulligan.js';
import { loadDeckFile, buildMatchupSchedule, normalizeClassName } from './meta-pool.mjs';
import { createEvalPool, compareEvaluations } from './parallel-eval.mjs';
import { resolveAutoMulliganPreset } from './decider-factory.mjs';

export const ROSTER_15 = [
  { presetKey: 'ctrlroyal', name: '控制证据皇', deckPath: 'data/decks/zzzzz-meta-皇家-控制证据皇.json' },
  { presetKey: 'evidenceroyal2', name: '证据皇2', deckPath: 'data/decks/svwb-龟-证据皇家-01.json' },
  { presetKey: 'lala4', name: '拉拉土4', deckPath: 'data/decks/zzzz-meta-巫师-拉拉土4.json' },
  { presetKey: 'lalaevidence', name: '拉拉证据土', deckPath: 'data/decks/zzzzz-meta-巫师-拉拉证据土.json' },
  { presetKey: 'evobishop', name: '进化兔教1', deckPath: 'data/decks/svwb-主教-17.json' },
  { presetKey: 'rabbit', name: '兔教2', deckPath: 'data/decks/z-meta-主教-兔教2.json' },
  { presetKey: 'rabbit1', name: '兔教1', deckPath: 'data/decks/svwb-主教-13.json' },
  { presetKey: 'comboelf', name: '连击妖终极6', deckPath: 'data/training-decks/z-meta-精灵-连击妖终极6.json' },
  { presetKey: 'tempoelf', name: 'WGP冠军节奏妖', deckPath: 'data/training-decks/wgp2026-beita-tempoelf.json' },
  { presetKey: 'aggronm', name: '快攻梦魇1', deckPath: 'data/decks/svwb-梦魇-16.json' },
  { presetKey: 'facedragon', name: '打脸龙', deckPath: 'data/decks/tournament/503021-フェイスドラゴン.json' },
  { presetKey: 'evidenceroyal3', name: '证据皇3', deckPath: 'data/decks/svwb-皇家-16.json' },
  { presetKey: 'artifact', name: '造物仇1', deckPath: 'data/decks/svwb-复仇者-14.json' },
  { presetKey: 'midnm', name: '中速梦魇2', deckPath: 'data/decks/svwb-梦魇-14.json' },
  { presetKey: 'hangedelf', name: '连击妖倒吊人', deckPath: 'data/training-decks/z-meta-精灵-连击妖倒吊人.json' },
];
// Historical 15-seat replays depend on the old order.
export const ROSTER_16 = [
  ...ROSTER_15.slice(0, 10),
  { presetKey: 'gilvadragon', name: '打脸龙1', deckPath: 'data/decks/svwb-龙-13.json' },
  ...ROSTER_15.slice(10),
];
export const ELITE_ROSTER = [
  ...ROSTER_16,
  { presetKey: 'rampage', name: '人灭鱼', deckPath: 'data/decks/z-meta-复仇者-融合仇2.json' },
  { presetKey: 'sephie', name: '实验法', deckPath: 'data/decks/svwb-tour-14.json' },
];

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}

function buildSeatRule(cards, seatKey, mode) {
  const deltaKey = seatKey === 'second' ? 'openingSecondDelta' : 'openingFirstDelta';
  const gamesKey = seatKey === 'second' ? 'secondOpeningGames' : 'firstOpeningGames';
  const stable = cards.filter((c) => Number(c[gamesKey] ?? 0) >= 6 && Number(c.openingGames ?? 0) >= 12);

  if (mode === 'pos') {
    const keepIds = stable.filter((c) => c[deltaKey] > 0.015).map((c) => c.id);
    return { keepCardIds: keepIds };
  }
  if (mode === 'core') {
    const strong = stable.filter((c) => c[deltaKey] > 0.04).map((c) => c.id);
    const keepIds = strong.length > 0
      ? strong
      : stable.filter((c) => c[deltaKey] > 0).sort((a, b) => b[deltaKey] - a[deltaKey]).slice(0, 3).map((c) => c.id);
    const lowCap = seatKey === 'second' ? 2 : 1;
    const lowCards = stable.filter((c) => Number(c.cost ?? 99) <= lowCap);
    const lowAvg = lowCards.length > 0
      ? lowCards.reduce((acc, c) => acc + c[deltaKey], 0) / lowCards.length
      : -1;
    return lowAvg >= -0.02 ? { keepCardIds: keepIds, maxCost: lowCap } : { keepCardIds: keepIds };
  }
  if (mode === 'curve') {
    const keepIds = stable
      .filter((c) => c[deltaKey] >= 0.03 || (Number(c.cost ?? 99) <= 2 && c[deltaKey] >= -0.015))
      .map((c) => c.id);
    return { keepCardIds: keepIds };
  }
  // strict
  const maxL = seatKey === 'second' ? 2 : 1;
  const keepIds = stable
    .filter((c) => c[deltaKey] >= 0.05 || (Number(c.cost ?? 99) <= maxL && c[deltaKey] >= 0))
    .map((c) => c.id);
  return { keepCardIds: keepIds };
}

function canonRule(r) {
  const ids = [...new Set((r?.keepCardIds ?? []).map(String))].sort();
  const names = [...new Set((r?.keepNames ?? []).map(String))].sort();
  const mc = r?.maxCost != null ? Number(r.maxCost) : null;
  return { keepCardIds: ids, keepNames: names, ...(mc != null ? { maxCost: mc } : {}) };
}

function canonSpecSig(spec) {
  return JSON.stringify({
    ...(spec.first || spec.second
      ? { first: canonRule(spec.first ?? spec), second: canonRule(spec.second ?? spec) }
      : canonRule(spec)),
  });
}

function generateCandidates(deck, attrCards) {
  const out = [];
  const seen = new Set();
  const push = (tag, rawSpec) => {
    const hasIds = (r) => (r?.keepCardIds?.length ?? 0) > 0 || (r?.keepNames?.length ?? 0) > 0 || r?.maxCost != null;
    if (rawSpec.first && !hasIds(rawSpec.first) && rawSpec.second && !hasIds(rawSpec.second)) return;
    if (!rawSpec.first && !hasIds(rawSpec)) return;
    const sig = canonSpecSig(rawSpec);
    if (seen.has(sig)) return;
    seen.add(sig);
    out.push({ tag, spec: rawSpec });
  };

  for (const mode of ['pos', 'core', 'curve', 'strict']) {
    push(`seat_${mode}`, {
      label: mode,
      first: canonRule(buildSeatRule(attrCards, 'first', mode)),
      second: canonRule(buildSeatRule(attrCards, 'second', mode)),
    });
  }

  const autoKey = resolveAutoMulliganPreset(deck);
  if (typeof autoKey === 'string' && MULLIGAN_PRESETS[autoKey]) {
    const p = MULLIGAN_PRESETS[autoKey];
    push(`existing_${autoKey}`, {
      label: autoKey,
      ...(p.first ? { first: canonRule(p.first) } : {}),
      ...(p.second ? { second: canonRule(p.second) } : {}),
      keepCardIds: [...(p.keepCardIds ?? [])],
      keepNames: [...(p.keepNames ?? [])],
      ...(p.maxCost != null ? { maxCost: Number(p.maxCost) } : {}),
    });
  }
  return out;
}

export async function runTuneSeatMulligan({
  targets = null,
  attrGames = 320,
  valGames = 240,
  teNodeCap = 6000,
  workers = Math.min(18, Math.max(1, cpus().length - 2)),
  seed = 20261500,
  outDir = join('logs', 'league', 'seat-mulligan-20261209'),
} = {}) {
  mkdirSync(outDir, { recursive: true });
  const targetSet = Array.isArray(targets) && targets.length > 0
    ? new Set(targets)
    : (typeof targets === 'string' && targets.trim()
        ? new Set(targets.split(',').map((s) => s.trim()).filter(Boolean))
        : null);
  const selectedRoster = targetSet
    ? ROSTER_15.filter((e) => targetSet.has(e.presetKey) || targetSet.has(e.name))
    : ROSTER_15;
  if (selectedRoster.length === 0) {
    throw new Error(`tune-seat-mulligan: 未匹配到目标: ${targets}`);
  }
  const evalPool = createEvalPool({
    workers,
    profile: 'strong',
    includeLalaMirror: true,
    oppArm: 'te',
    oppTeNodeCap: teNodeCap,
    backend: 'rust',
  });

  const rows = [];
  const acceptedPresets = {};

  try {
    for (let i = 0; i < selectedRoster.length; i += 1) {
      const entry = selectedRoster[i];
      const deck = loadDeckFile(entry.deckPath);
      const cls = normalizeClassName(deck);
      console.log(`\n[P2-Mulligan ${i + 1}/${selectedRoster.length}] [${cls}] ${entry.name} (${entry.presetKey})...`);

      const attrRes = await evalPool.evaluate(deck, {
        meArm: 'te',
        teNodeCap,
        mulliganMode: 'off',
        games: attrGames,
        baseSeed: seed + i * 10007,
        deckKey: `attr-${entry.presetKey}`,
      });
      const attrCards = attrRes.cardAttribution ?? [];
      const cands = generateCandidates(deck, attrCards);

      const valSched = buildMatchupSchedule(evalPool.pool, valGames, seed + 500000 + i * 10009).schedule;
      const baseRes = await evalPool.evaluate(deck, {
        meArm: 'te',
        teNodeCap,
        mulliganMode: 'off',
        schedule: valSched,
        deckKey: `val-${entry.presetKey}-off`,
      });

      const tested = [];
      for (const c of cands) {
        const res = await evalPool.evaluate(deck, {
          meArm: 'te',
          teNodeCap,
          mulliganMode: c.spec,
          schedule: valSched,
          deckKey: `val-${entry.presetKey}-${c.tag}`,
        });
        const cmp = compareEvaluations(res, baseRes, evalPool.pool);
        const firstDiff = res.firstWr - baseRes.firstWr;
        const secondDiff = res.secondWr - baseRes.secondWr;
        const pass = cmp.pairedDiff >= 0.025 && cmp.tStat >= 1.5 && Math.min(firstDiff, secondDiff) > -0.06;
        tested.push({
          tag: c.tag,
          spec: c.spec,
          wr: res.weightedWinrate,
          diff: cmp.pairedDiff,
          t: cmp.tStat,
          firstDiff,
          secondDiff,
          pass,
        });
        console.log(
          `  [${c.tag.padEnd(22)}] 胜率=${(res.weightedWinrate * 100).toFixed(2)}% (基线=${(baseRes.weightedWinrate * 100).toFixed(2)}%) ` +
          `差=${cmp.pairedDiff >= 0 ? '+' : ''}${(cmp.pairedDiff * 100).toFixed(2)}pp (t=${cmp.tStat.toFixed(2)}, 先=${(firstDiff * 100).toFixed(1)}pp, 后=${(secondDiff * 100).toFixed(1)}pp) ${pass ? 'PASS' : '—'}`,
        );
      }

      const passing = tested.filter((x) => x.pass).sort((a, b) => b.diff - a.diff);
      const bestAll = [...tested].sort((a, b) => b.diff - a.diff)[0] ?? null;
      const winner = passing[0] ?? null;
      const nameById = new Map((deck.cards ?? []).map((c) => [String(c.id ?? c.cardId), c.name]));

      if (winner) {
        acceptedPresets[entry.presetKey] = {
          label: entry.presetKey,
          ...(winner.spec.first ? { first: winner.spec.first } : {}),
          ...(winner.spec.second ? { second: winner.spec.second } : {}),
          ...(winner.spec.keepCardIds ? { keepCardIds: winner.spec.keepCardIds } : {}),
          ...(winner.spec.maxCost != null ? { maxCost: winner.spec.maxCost } : {}),
        };
      }

      const describeRule = (r) => {
        if (!r) return '—';
        const names = (r.keepCardIds ?? []).map((id) => nameById.get(String(id)) || id);
        return `${r.maxCost != null ? `≤${r.maxCost}费 + ` : ''}${names.join('/') || '无额外'}`;
      };

      rows.push({
        presetKey: entry.presetKey,
        name: entry.name,
        cls,
        baseWr: baseRes.weightedWinrate,
        bestTag: (winner ?? bestAll)?.tag ?? 'none',
        bestWr: (winner ?? bestAll)?.wr ?? baseRes.weightedWinrate,
        bestDiff: (winner ?? bestAll)?.diff ?? 0,
        bestT: (winner ?? bestAll)?.t ?? 0,
        firstDiff: (winner ?? bestAll)?.firstDiff ?? 0,
        secondDiff: (winner ?? bestAll)?.secondDiff ?? 0,
        passed: Boolean(winner),
        firstDesc: winner ? describeRule(winner.spec.first ?? winner.spec) : '沿用默认/不换',
        secondDesc: winner ? describeRule(winner.spec.second ?? winner.spec) : '沿用默认/不换',
        tested,
      });
    }
  } finally {
    await evalPool.close();
  }

  const pct = (x) => `${(x * 100).toFixed(2)}%`;
  const pp = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(2)}pp`;
  const md = [
    '# P2 全 15 强先/后手分离式起手留牌寻优战报',
    '',
    `- 评测环境: 纯轮换 15 强 (${attrGames}局分座归因 + ${valGames}局独立同种子配对检验, 双边 te=${teNodeCap})`,
    '- 准入门禁: 配对胜率差 `>= +2.50pp` 且 `t >= 1.50` 且先/后单座降幅 `> -6.0pp`',
    `- 通过门禁套数: **${Object.keys(acceptedPresets).length} / ${selectedRoster.length}**`,
    '',
    '| 职业 | 卡组 | presetKey | 不换基线 | 最优策略 | 新胜率 | 总提升 | t 值 | 先手变 | 后手变 | 门禁 | 先手留牌摘要 | 后手留牌摘要 |',
    '|---|---|---|---:|---|---:|---:|---:|---:|---:|---|---|---|',
    ...rows.map((r) =>
      `| ${r.cls} | ${r.name} | \`${r.presetKey}\` | ${pct(r.baseWr)} | \`${r.bestTag}\` | ${pct(r.bestWr)} | ` +
      `**${pp(r.bestDiff)}** | ${r.bestT.toFixed(2)} | ${pp(r.firstDiff)} | ${pp(r.secondDiff)} | ` +
      `${r.passed ? '**PASS**' : 'REJECT'} | ${r.firstDesc} | ${r.secondDesc} |`,
    ),
  ].join('\n');

  writeFileSync(join(outDir, 'summary.md'), md, 'utf8');
  writeFileSync(join(outDir, 'presets.json'), JSON.stringify({ acceptedPresets, rows }, null, 2), 'utf8');
  console.log(`\n[P2 完成] 通过 ${Object.keys(acceptedPresets).length}/${selectedRoster.length} | 报告: ${join(outDir, 'summary.md')}`);
  return { acceptedPresets, rows };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runTuneSeatMulligan({
    targets: arg('--targets', null),
    attrGames: Number(arg('--attr-games', 320)),
    valGames: Number(arg('--val-games', 240)),
    teNodeCap: Number(arg('--te-cap', 6000)),
    workers: Number(arg('--workers', Math.min(18, Math.max(1, cpus().length - 2)))),
    seed: Number(arg('--seed', 20261500)),
    outDir: arg('--out-dir', join('logs', 'league', 'seat-mulligan-20261209')),
  });
}
