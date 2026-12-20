// Phase 4 黄金对拍与端到端吞吐验收脚本：
//   Tier 1: 同种子单局 1:1 语义一致性（JS createMockAdapter vs Rust MockGame）
//   Tier 2: parallel-eval 批量 evaluate / runPairMatches / harvestPhiVec 契约与三文件一致性
//   Tier 3: JS多核 Worker vs Rust rayon 端到端吞吐加速比基准

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { loadCards } from '../src/knowledge/cards.js';
import { rememberEffects } from '../src/core/effects.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';
import { PHI_VECTOR_DIM, PHI_VECTOR_NAMES } from '../src/decide/phi-vector.js';
import { loadLeagueRoster, loadMetaPool } from './train/meta-pool.mjs';
import {
  buildMulligan,
  buildRustDeciderSpec,
  buildRustMulliganSpec,
  createDecider,
  serializeDeckForRust,
} from './train/decider-factory.mjs';
import { createEvalPool } from './train/parallel-eval.mjs';
import { rustSimulateGameDebug } from './train/rust-bridge.mjs';

const TIER1_ONLY = process.argv.includes('--tier1-only');

function fmtAction(a) {
  if (!a) return 'null';
  const parts = [a.type];
  if (a.handIndex != null) parts.push(`h=${a.handIndex}`);
  if (a.playMode && a.playMode !== 'normal') parts.push(`pm=${a.playMode}`);
  if (a.attackerIndex != null) parts.push(`a=${a.attackerIndex}`);
  if (a.boardIndex != null) parts.push(`b=${a.boardIndex}`);
  if (a.amuletIndex != null) parts.push(`am=${a.amuletIndex}`);
  if (a.materialIndex != null) parts.push(`m=${a.materialIndex}`);
  if (a.superEvolve) parts.push('se=1');
  if (a.targetKind) parts.push(`tk=${a.targetKind}`);
  if (a.targetIndex != null) parts.push(`ti=${a.targetIndex}`);
  if (a.modeIndex != null) parts.push(`mi=${a.modeIndex}`);
  return parts.join(':');
}

async function runJsSingleTrace({ ruleset, cards, myDeck, oppDeck, seed, seat, maxTurns, mulliganMode, arm }) {
  const myDecider = arm === 'builtin'
    ? () => ({ type: 'END_TURN' })
    : createDecider(arm, { deck: myDeck, ruleset, cards, backend: 'js' });
  const oppDecider = arm === 'builtin'
    ? null
    : createDecider(arm, { deck: oppDeck, ruleset, cards, backend: 'js' });
  const mulligan = buildMulligan(mulliganMode, myDeck);

  const ad = createMockAdapter({
    ruleset,
    cards,
    decks: [myDeck, oppDeck],
    seed,
    mySeat: seat,
    maxTurns,
    opponentDecider: oppDecider,
    mulligan,
  });

  const st0 = await ad.readState();
  const openingHand = (st0?.me?.hand ?? []).map((h) => `${h.cardId ?? h.id}:${h.name}`);
  const trace = [];
  let myTurns = 0;
  let myRejects = 0;
  let stepGlobal = 0;

  while (!ad.isOver()) {
    myTurns += 1;
    for (let step = 0; step < 30 && !ad.isOver(); step += 1) {
      const st = await ad.readState();
      const act = myDecider(st, ruleset) ?? { type: 'END_TURN' };
      trace.push({
        step: stepGlobal++,
        turn: Number(st.turn ?? 0),
        meHp: Number(st.me?.health ?? 0),
        oppHp: Number(st.opponent?.health ?? 0),
        meRes: Number(st.me?.resource ?? 0),
        meMaxRes: Number(st.me?.maxResource ?? 0),
        meHand: (st.me?.hand ?? []).map((h) => `${h.name}@${h.cost}`),
        oppHandCount: Number(st.opponent?.handCount ?? 0),
        meBoard: (st.me?.board ?? []).map((u) => `${u.name}:${u.attack}/${u.health}`),
        oppBoard: (st.opponent?.board ?? []).map((u) => `${u.name}:${u.attack}/${u.health}`),
        meAmulets: (st.me?.amulets ?? []).map((a) => `${a.name}:${a.countdown ?? '-'}`),
        oppAmulets: (st.opponent?.amulets ?? []).map((a) => `${a.name}:${a.countdown ?? '-'}`),
        meEmblems: (st.me?.emblems ?? []).map((e) => e.name),
        oppEmblems: (st.opponent?.emblems ?? []).map((e) => e.name),
        meEp: Number(st.me?.epRemaining ?? 0),
        meSep: Number(st.me?.sepRemaining ?? 0),
        action: act,
      });
      const r = await ad.doAction(act);
      if (!r.ok) {
        myRejects += 1;
        await ad.doAction({ type: 'END_TURN' });
        break;
      }
      if (act.type === 'END_TURN') break;
    }
    if (myTurns >= maxTurns + 2) break;
  }

  const res = ad.result() ?? { winner: 'draw', reason: 'incomplete', turns: { me: myTurns, opponent: 0 }, health: { me: 0, opponent: 0 }, rejects: 0, deciderErrors: 0 };
  return {
    winner: res.winner ?? 'draw',
    reason: res.reason ?? '',
    turnsMe: Number(res.turns?.me ?? 0),
    turnsOpp: Number(res.turns?.opponent ?? 0),
    meHp: Number(res.health?.me ?? 0),
    oppHp: Number(res.health?.opponent ?? 0),
    rejects: Number(res.rejects ?? 0) + myRejects,
    deciderErrors: Number(res.deciderErrors ?? 0),
    openingHand,
    trace,
  };
}

function diffTraces(jsRes, rsRes) {
  if (JSON.stringify(jsRes.openingHand) !== JSON.stringify(rsRes.openingHand)) {
    return `openingHand 不一致:\n  JS:   ${jsRes.openingHand.join(', ')}\n  Rust: ${rsRes.openingHand.join(', ')}`;
  }
  const n = Math.min(jsRes.trace.length, rsRes.trace.length);
  for (let i = 0; i < n; i += 1) {
    const j = jsRes.trace[i];
    const r = rsRes.trace[i];
    const sameState =
      j.turn === r.turn &&
      j.meHp === r.meHp &&
      j.oppHp === r.oppHp &&
      j.meRes === r.meRes &&
      j.meMaxRes === r.meMaxRes &&
      j.oppHandCount === r.oppHandCount &&
      j.meEp === r.meEp &&
      j.meSep === r.meSep &&
      JSON.stringify(j.meHand) === JSON.stringify(r.meHand) &&
      JSON.stringify(j.meBoard) === JSON.stringify(r.meBoard) &&
      JSON.stringify(j.oppBoard) === JSON.stringify(r.oppBoard) &&
      JSON.stringify(j.meAmulets) === JSON.stringify(r.meAmulets) &&
      JSON.stringify(j.oppAmulets) === JSON.stringify(r.oppAmulets) &&
      JSON.stringify(j.meEmblems) === JSON.stringify(r.meEmblems) &&
      JSON.stringify(j.oppEmblems) === JSON.stringify(r.oppEmblems);
    const sameAct = fmtAction(j.action) === fmtAction(r.action);
    if (!sameState || !sameAct) {
      return [
        `首个分叉点在 step=${i} (JS T${j.turn} vs Rust T${r.turn}):`,
        `  JS   hp=${j.meHp}/${j.oppHp} pp=${j.meRes}/${j.meMaxRes} ep=${j.meEp}/${j.meSep} oppH=${j.oppHandCount} act=${fmtAction(j.action)}`,
        `       meH=[${j.meHand.join(', ')}]`,
        `       meB=[${j.meBoard.join(', ')}] am=[${j.meAmulets.join(', ')}] emb=[${j.meEmblems.join(', ')}]`,
        `       oppB=[${j.oppBoard.join(', ')}] am=[${j.oppAmulets.join(', ')}] emb=[${j.oppEmblems.join(', ')}]`,
        `  Rust hp=${r.meHp}/${r.oppHp} pp=${r.meRes}/${r.meMaxRes} ep=${r.meEp}/${r.meSep} oppH=${r.oppHandCount} act=${fmtAction(r.action)}`,
        `       meH=[${r.meHand.join(', ')}]`,
        `       meB=[${r.meBoard.join(', ')}] am=[${r.meAmulets.join(', ')}] emb=[${r.meEmblems.join(', ')}]`,
        `       oppB=[${r.oppBoard.join(', ')}] am=[${r.oppAmulets.join(', ')}] emb=[${r.oppEmblems.join(', ')}]`,
      ].join('\n');
    }
  }
  if (jsRes.trace.length !== rsRes.trace.length) {
    return `trace 步数不一致: JS=${jsRes.trace.length} vs Rust=${rsRes.trace.length}`;
  }
  return 'trace 相同，仅终局统计字段有差异';
}

async function runTier1(ruleset, cards) {
  console.log('=== Tier 1: 单局同种子 1:1 语义一致性（JS createMockAdapter vs Rust MockGame） ===');
  const roster = loadLeagueRoster();
  const byKey = new Map(roster.map((r) => [r.key, r.deck]));
  const dLala = byKey.get('拉拉土4') ?? roster[0].deck;
  const dElf = byKey.get('连击妖终极4') ?? roster[1].deck;
  const dRoyal = byKey.get('控制证据皇') ?? roster[2].deck;
  const dBishop = byKey.get('兔教2') ?? roster[3].deck;
  const dNm = byKey.get('中速梦魇') ?? roster[5].deck;
  const dNem = byKey.get('人灭仇') ?? roster[6].deck;

  const cases = [
    { name: '拉拉土4 vs 中速梦魇 (first, off, builtin)', myDeck: dLala, oppDeck: dNm, seed: 20260401, seat: 'first', mulligan: 'off', arm: 'builtin' },
    { name: '拉拉土4 vs 中速梦魇 (first, off, heurTuned)', myDeck: dLala, oppDeck: dNm, seed: 20260401, seat: 'first', mulligan: 'off', arm: 'heurTuned' },
    { name: '拉拉土4 vs 控制证据皇 (second, lala, heurTuned)', myDeck: dLala, oppDeck: dRoyal, seed: 20260407, seat: 'second', mulligan: 'lala', arm: 'heurTuned' },
    { name: '连击妖终极4 vs 兔教2 (first, off, heurTuned)', myDeck: dElf, oppDeck: dBishop, seed: 20260413, seat: 'first', mulligan: 'off', arm: 'heurTuned' },
    { name: '控制证据皇 vs 人灭仇 (second, off, heurTuned)', myDeck: dRoyal, oppDeck: dNem, seed: 20260419, seat: 'second', mulligan: 'off', arm: 'heurTuned' },
    { name: '兔教2 vs 拉拉土4 (first, off, heurTuned)', myDeck: dBishop, oppDeck: dLala, seed: 20260425, seat: 'first', mulligan: 'off', arm: 'heurTuned' },
    { name: '人灭仇 vs 连击妖终极4 (second, off, heurTuned)', myDeck: dNem, oppDeck: dElf, seed: 20260431, seat: 'second', mulligan: 'off', arm: 'heurTuned' },
  ];

  let failCount = 0;
  for (const tc of cases) {
    const jsRes = await runJsSingleTrace({
      ruleset,
      cards,
      myDeck: tc.myDeck,
      oppDeck: tc.oppDeck,
      seed: tc.seed,
      seat: tc.seat,
      maxTurns: 45,
      mulliganMode: tc.mulligan,
      arm: tc.arm,
    });
    const rsRes = rustSimulateGameDebug({
      myDeck: serializeDeckForRust(tc.myDeck),
      oppDeck: serializeDeckForRust(tc.oppDeck),
      seed: tc.seed,
      seat: tc.seat,
      maxTurns: 45,
      mulligan: buildRustMulliganSpec(tc.mulligan, tc.myDeck),
      myDecider: buildRustDeciderSpec(tc.arm, { deck: tc.myDeck, ruleset, cards }),
      oppDecider: buildRustDeciderSpec(tc.arm, { deck: tc.oppDeck, ruleset, cards }),
      captureTrace: true,
    });

    const match =
      jsRes.winner === rsRes.winner &&
      jsRes.turnsMe === rsRes.turnsMe &&
      jsRes.turnsOpp === rsRes.turnsOpp &&
      jsRes.meHp === rsRes.meHp &&
      jsRes.oppHp === rsRes.oppHp &&
      rsRes.rejects === 0 &&
      rsRes.deciderErrors === 0;

    if (match) {
      console.log(
        `  [PASS] ${tc.name}: winner=${rsRes.winner} T=${rsRes.turnsMe}/${rsRes.turnsOpp} HP=${rsRes.meHp}/${rsRes.oppHp} steps=${rsRes.trace.length}`,
      );
    } else {
      failCount += 1;
      console.error(
        `  [FAIL] ${tc.name}:\n    JS:   winner=${jsRes.winner} T=${jsRes.turnsMe}/${jsRes.turnsOpp} HP=${jsRes.meHp}/${jsRes.oppHp} rejects=${jsRes.rejects}\n    Rust: winner=${rsRes.winner} T=${rsRes.turnsMe}/${rsRes.turnsOpp} HP=${rsRes.meHp}/${rsRes.oppHp} rejects=${rsRes.rejects}\n  ${diffTraces(jsRes, rsRes)}`,
      );
    }
  }
  assert.equal(failCount, 0, `Tier 1 有 ${failCount} 组同种子对局不一致`);
}

async function runTier2And3(ruleset, cards) {
  const roster = loadLeagueRoster();
  const lalaDeck = roster.find((r) => r.key === '拉拉土4')?.deck ?? roster[0].deck;
  const workers = Math.min(8, Math.max(1, cpus().length - 2));

  console.log(`\n=== Tier 2: 批量 evaluate / runPairMatches / harvestPhiVec 契约与双后端对比 (JS workers=${workers} vs Rust rayon) ===`);

  const jsPool = createEvalPool({ profile: 'weighted', workers, oppArm: 'heurTuned', backend: 'js' });
  const rustPool = createEvalPool({ profile: 'weighted', workers, oppArm: 'heurTuned', backend: 'rust' });

  try {
    // 2a. heurTuned 批量 evaluate 精确对齐检查（mulligan: 'off' 避开 JS mock-game.js L2834 换回牌变成 HandCard 的已知缺陷）
    const hJs = await jsPool.evaluate(lalaDeck, {
      meArm: 'heurTuned',
      mulliganMode: 'off',
      games: 18,
      baseSeed: 20260601,
    });
    const hRust = await rustPool.evaluate(lalaDeck, {
      meArm: 'heurTuned',
      mulliganMode: 'off',
      games: 18,
      baseSeed: 20260601,
    });
    const meanHp = (r) => r.gamesList.reduce((acc, g) => acc + g.hpDiff, 0) / Math.max(1, r.gamesList.length);
    console.log(
      `  heurTuned evaluate (18局): JS wr=${(hJs.weightedWinrate * 100).toFixed(2)}% hp=${meanHp(hJs).toFixed(2)} | Rust wr=${(hRust.weightedWinrate * 100).toFixed(2)}% hp=${meanHp(hRust).toFixed(2)} rejects=${hRust.rejects}/${hJs.rejects}`,
    );
    if (Math.abs(hJs.weightedWinrate - hRust.weightedWinrate) >= 1e-9 || Math.abs(meanHp(hJs) - meanHp(hRust)) >= 1e-9) {
      const sched = (await import('./train/meta-pool.mjs')).buildMatchupSchedule(rustPool.pool, 18, 20260601).schedule;
      for (let i = 0; i < hJs.gamesList.length; i += 1) {
        const a = hJs.gamesList[i];
        const b = hRust.gamesList[i];
        if (a.winner !== b.winner || a.hpDiff !== b.hpDiff || a.turns !== b.turns) {
          const t = sched[i];
          const oppDeck = rustPool.pool[t.oppIndex].deck;
          console.error(`    DIFF gameIdx=${i} opp=${t.oppId} seed=${t.seed} seat=${t.seat}: JS=(${a.winner},${a.hpDiff},${a.turns}) vs Rust=(${b.winner},${b.hpDiff},${b.turns})`);
          const jd = await runJsSingleTrace({ ruleset, cards, myDeck: lalaDeck, oppDeck, seed: t.seed, seat: t.seat, maxTurns: 45, mulliganMode: 'off', arm: 'heurTuned' });
          const rd = rustSimulateGameDebug({
            myDeck: serializeDeckForRust(lalaDeck),
            oppDeck: serializeDeckForRust(oppDeck),
            seed: t.seed,
            seat: t.seat,
            maxTurns: 45,
            mulligan: buildRustMulliganSpec('off', lalaDeck),
            myDecider: buildRustDeciderSpec('heurTuned', { deck: lalaDeck, ruleset, cards }),
            oppDecider: buildRustDeciderSpec('heurTuned', { deck: oppDeck, ruleset, cards }),
            captureTrace: true,
          });
          console.error('    ' + diffTraces(jd, rd).replace(/\n/g, '\n    '));
          break;
        }
      }
    }
    assert.equal(hRust.rejects, 0);
    assert.equal(hRust.deciderErrors, 0);
    assert.equal(hRust.games, 18);
    assert.ok(Math.abs(hJs.weightedWinrate - hRust.weightedWinrate) < 1e-9, 'heurTuned 批量加权胜率必须完全一致');
    assert.ok(Math.abs(meanHp(hJs) - meanHp(hRust)) < 1e-9, 'heurTuned 批量血差必须完全一致');
    assert.ok(Math.abs(hJs.compositeScore - hRust.compositeScore) < 1e-9, 'heurTuned 综合分必须完全一致');

    // 2b. TE 批量 evaluate + 加速比基准（Tier 3 评测部分）
    const teGames = 36;
    const teJs = await jsPool.evaluate(lalaDeck, {
      meArm: 'te',
      teNodeCap: 6000,
      mulliganMode: 'lala',
      games: teGames,
      baseSeed: 20260701,
    });
    const teRust = await rustPool.evaluate(lalaDeck, {
      meArm: 'te',
      teNodeCap: 6000,
      mulliganMode: 'lala',
      games: teGames,
      baseSeed: 20260701,
    });
    const evalSpeedup = teJs.elapsedMs / Math.max(0.1, teRust.elapsedMs);
    console.log(
      `  te evaluate (${teGames}局, cap=6000): JS ${(teJs.elapsedMs / 1000).toFixed(2)}s wr=${(teJs.weightedWinrate * 100).toFixed(2)}% | Rust ${(teRust.elapsedMs / 1000).toFixed(2)}s wr=${(teRust.weightedWinrate * 100).toFixed(2)}% | 加速=${evalSpeedup.toFixed(2)}x | rejects=${teRust.rejects}`,
    );
    assert.equal(teRust.rejects, 0);
    assert.equal(teRust.deciderErrors, 0);
    assert.equal(teRust.games, teGames);

    // 2c. runPairMatches 双后端契约对比
    const pairDecks = roster.slice(0, 4).map((r) => r.deck);
    const pairTasks = [];
    let matchIdx = 0;
    for (let a = 0; a < 4; a += 1) {
      for (let b = a + 1; b < 4; b += 1) {
        pairTasks.push({ matchIdx: matchIdx++, aIdx: a, bIdx: b, seed: 20260800 + matchIdx, seat: 'first' });
        pairTasks.push({ matchIdx: matchIdx++, aIdx: a, bIdx: b, seed: 20260900 + matchIdx, seat: 'second' });
      }
    }
    const tPairJs0 = performance.now();
    const pJs = await jsPool.runPairMatches({
      rosterKey: 'p4-test',
      rosterDecks: pairDecks,
      tasks: pairTasks,
      meArm: 'heurTuned',
      oppArm: 'heurTuned',
    });
    const pairJsMs = performance.now() - tPairJs0;

    const tPairRs0 = performance.now();
    const pRust = await rustPool.runPairMatches({
      rosterKey: 'p4-test',
      rosterDecks: pairDecks,
      tasks: pairTasks,
      meArm: 'heurTuned',
      oppArm: 'heurTuned',
    });
    const pairRustMs = performance.now() - tPairRs0;

    assert.equal(pJs.length, pairTasks.length);
    assert.equal(pRust.length, pairTasks.length);
    for (let i = 0; i < pairTasks.length; i += 1) {
      assert.equal(pRust[i].rejects, 0);
      assert.equal(pRust[i].deciderErrors, 0);
      assert.equal(pRust[i].winner, pJs[i].winner, `pair match[${i}] winner 不一致`);
      assert.equal(pRust[i].hpDiff, pJs[i].hpDiff, `pair match[${i}] hpDiff 不一致`);
    }
    console.log(
      `  runPairMatches (${pairTasks.length}局 heurTuned): 逐局100%一致 | JS=${pairJsMs.toFixed(1)}ms vs Rust=${pairRustMs.toFixed(1)}ms (${(pairJsMs / Math.max(0.1, pairRustMs)).toFixed(2)}x)`,
    );

    // 2d & Tier 3. harvestPhiVec 反事实采样对比与三文件验证
    const tmpDir = join(process.cwd(), 'data', 'tmp_phase4_verify');
    rmSync(tmpDir, { recursive: true, force: true });
    mkdirSync(tmpDir, { recursive: true });
    try {
      const jsOut = join(tmpDir, 'js_harvest');
      const rsOut = join(tmpDir, 'rust_harvest');
      const hvGames = 16;
      const hvJs = await jsPool.harvestPhiVec(lalaDeck, {
        meArm: 'te',
        teNodeCap: 3000,
        forks: 3,
        topK: 4,
        forkNodeCap: 1200,
        forkPerFirstCap: 150,
        harvestOppArm: 'r12mix',
        games: hvGames,
        baseSeed: 20260950,
        outPrefix: jsOut,
      });
      const hvRust = await rustPool.harvestPhiVec(lalaDeck, {
        meArm: 'te',
        teNodeCap: 3000,
        forks: 3,
        topK: 4,
        forkNodeCap: 1200,
        forkPerFirstCap: 150,
        harvestOppArm: 'r12mix',
        games: hvGames,
        baseSeed: 20260950,
        outPrefix: rsOut,
      });

      const hvSpeedup = hvJs.elapsedMs / Math.max(0.1, hvRust.elapsedMs);
      console.log(
        `  harvestPhiVec (${hvGames}局): JS ${(hvJs.elapsedMs / 1000).toFixed(2)}s samples=${hvJs.samples} groups=${hvJs.validGroups} | Rust ${(hvRust.elapsedMs / 1000).toFixed(2)}s samples=${hvRust.samples} groups=${hvRust.validGroups} | 加速=${hvSpeedup.toFixed(2)}x`,
      );
      assert.equal(hvRust.rejects, 0);
      assert.equal(hvRust.deciderErrors, 0);
      assert.equal(hvRust.replayFails, 0);
      assert.ok(hvRust.samples > 0, 'harvestPhiVec 应产出有效样本');
      assert.ok(existsSync(`${rsOut}.x.f32`) && existsSync(`${rsOut}.y.f32`) && existsSync(`${rsOut}.json`));
      assert.equal(statSync(`${rsOut}.x.f32`).size, hvRust.samples * PHI_VECTOR_DIM * 4);
      assert.equal(statSync(`${rsOut}.y.f32`).size, hvRust.samples * 5 * 4);
      const rsMeta = JSON.parse(readFileSync(`${rsOut}.json`, 'utf8'));
      assert.equal(rsMeta.dim, PHI_VECTOR_DIM);
      assert.deepEqual(rsMeta.names, PHI_VECTOR_NAMES);
      assert.equal(rsMeta.samples, hvRust.samples);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    await jsPool.close();
    await rustPool.close();
  }
}

async function main() {
  const ruleset = await loadRuleset();
  const cards = loadCards();
  rememberEffects(cards);

  await runTier1(ruleset, cards);
  if (!TIER1_ONLY) {
    await runTier2And3(ruleset, cards);
  }
  console.log('\nPhase 4 全部验收通过！');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
