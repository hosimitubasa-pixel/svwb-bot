// SVWB 全自动无人值守实战与天梯数据采集主程序：
// 覆盖完整生命周期：【大厅/再战自动开局 -> 自动起手换牌 -> 全自动 A7+V 战斗 -> 防卡死自恢复 -> 自动结算记胜负并轮转日志 -> 自动开启下一局】
//
// 用法示例：
//   1. 全自动多局对战采集（默认鼠键后端，随时按 F12 紧急停机）：
//      node tools/live_host/run_live_bot.mjs --deck-index 153 --mode auto --max-games 20
//   2. 零风险只读参谋 HUD 模式（只读屏幕输出最优路线 + 录制日志，不发输入）：
//      node tools/live_host/run_live_bot.mjs --deck-index 153 --mode hud
//   3. 离线单帧端到端验证：
//      node tools/live_host/run_live_bot.mjs --deck-index 153 --offline-image logs/auto_play/live_raw.png

import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createSvwbLiveAdapter } from '../../src/adapter/svwb-live.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadEmblems, emblemDef, emblemForCard } from '../../src/knowledge/emblems.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { makeEmblem } from '../../src/core/emblem.js';
import { inferDecks } from '../../src/knowledge/infer.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { makeTeLeaf, makeTeOpts, teProfileForDeck } from '../train/te-defaults.mjs';
import { loadDeployModel } from '../../src/decide/deploy.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DEFAULT_PYTHON = join(ROOT, '.tools', 'python', 'python.exe');

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : dflt;
}
function hasFlag(name) {
  return process.argv.includes(name);
}

const DECK_IDX = Number(arg('--deck-index', 153));
const MODE = String(arg('--mode', 'auto')).toLowerCase(); // auto | hud
const BACKEND = String(arg('--backend', 'mouse')).toLowerCase(); // mouse | gamepad
const TITLE = arg('--title', '');
const OFFLINE_IMAGE = arg('--offline-image', '');
const POLL_MS = Math.max(400, Number(arg('--poll-ms', 1100)));
const MAX_GAMES = Math.max(0, Number(arg('--max-games', 0))); // 0 = 无限循环直至 F12/Ctrl+C
const NO_AUTO_START = hasFlag('--no-auto-start');

const ruleset = await loadRuleset();
const cards = loadCards();
loadEmblems();
const deckLib = loadDecks();
const myDeck = deckLib.decks[DECK_IDX];
if (!myDeck) {
  console.error(`[ERROR] 找不到卡组 deckIndex=${DECK_IDX}`);
  process.exit(1);
}

const weights = resolvePhi(myDeck);
const keyCards = resolvePhiKeyCards(myDeck);
let model = null;
let modelLabel = '无专属V表(纯A7)';
try {
  const dep = loadDeployModel(DECK_IDX);
  model = dep.model;
  modelLabel = dep.path || `deck#${DECK_IDX}`;
} catch {
  // 无专属部署表时退回纯 A7
}

const leafOpts = { weights, keywords: KEYWORD_VALUE };
const baseFn = model
  ? (st) => {
      const v = learnedPhiValue(st, { weights, keyCards }, model);
      return Math.abs(v) >= PHI_LEARNED_TERMINAL ? v : positionValue(st, leafOpts) + v;
    }
  : (st) => positionValue(st, leafOpts);

const prof = teProfileForDeck(myDeck);
const teLeaf = makeTeLeaf(baseFn, prof);
const teOpts = makeTeOpts(teLeaf.valueFn, { nodeCap: 6000, perFirstCap: 250, perFirst: 1 });

const preferDeckIds = [...new Set((myDeck.cards || []).map((c) => String(c.cardId || c.id || '')).filter(Boolean))];
const isWitchDeck = String(myDeck.heroClass || myDeck.cls || myDeck.name || '').includes('巫') || String(myDeck.name || '').includes('土');

const KW_TO_GRANT = {
  守护: 'guard',
  疾驰: 'storm',
  突进: 'rush',
  潜行: 'stealth',
  屏障: 'barrier',
  必杀: 'bane',
  吸血: 'drain',
  威压: 'intimidate',
};

function enrichSideBoardAndEmblems(side, isMeWitch) {
  if (!side || typeof side !== 'object') return;
  if (Array.isArray(side.board)) {
    side.board = side.board.map((u) => {
      const numId = Number(u.cardId);
      const db = numId > 0 && typeof cards.byId === 'function' ? cards.byId(numId) : null;
      if (!db) return { ...u, cardId: numId || 0 };
      const mergedKws = [...new Set([...(db.keywords || []), ...(u.keywords || [])])];
      const grants = [...new Set([...(u.grants || [])])];
      for (const kw of mergedKws) {
        const g = KW_TO_GRANT[kw];
        if (g && g !== 'rush' && !grants.includes(g)) grants.push(g);
      }
      return {
        ...u,
        cardId: numId,
        name: db.name || u.name,
        cls: db.cls || u.cls,
        tribe: Array.isArray(db.tribe) ? db.tribe : (u.tribe || []),
        keywords: mergedKws,
        grants,
      };
    });
  }
  if (Array.isArray(side.amulets)) {
    side.amulets = side.amulets.map((a) => {
      const numId = Number(a.cardId);
      const db = numId > 0 && typeof cards.byId === 'function' ? cards.byId(numId) : null;
      const tribe = Array.isArray(db?.tribe) && db.tribe.length
        ? db.tribe
        : (Array.isArray(a.tribe) && a.tribe.length ? a.tribe : (isMeWitch && Number(a.stack) > 0 ? ['土之印'] : []));
      const isSigil = a.isEarthSigil ?? (tribe.includes('土之印') || (isMeWitch && Number(a.stack) > 0));
      return {
        ...a,
        cardId: numId || 0,
        name: db?.name || a.name,
        type: 'amulet',
        cls: db?.cls || a.cls,
        cost: db?.cost ?? a.cost,
        tribe,
        keywords: [...new Set([...(db?.keywords || []), ...(a.keywords || [])])],
        isEarthSigil: isSigil,
      };
    });
  }
  if (Array.isArray(side.emblems)) {
    side.emblems = side.emblems
      .map((e) => {
        if (!e) return null;
        if (e.effects && e.cardType === 'emblem') return e;
        const def = (e.name ? emblemDef(e.name) : null) || (e.grantCardId ?? e.cardId ? emblemForCard(e.grantCardId ?? e.cardId) : null);
        if (def) {
          const built = makeEmblem(def, { grantCardId: e.grantCardId ?? e.cardId ?? undefined });
          if (e.countdown != null) built.countdown = e.countdown;
          built.cardId = built.grantCardId ?? e.cardId ?? null;
          return built;
        }
        return {
          name: e.name || '未知纹章',
          cardType: 'emblem',
          countdown: e.countdown ?? null,
          grantCardId: e.grantCardId ?? e.cardId ?? null,
          cardId: e.grantCardId ?? e.cardId ?? null,
          effects: {},
        };
      })
      .filter(Boolean);
  }
}

function enrichStateWithCardDB(state) {
  const st = JSON.parse(JSON.stringify(state));
  if (Array.isArray(st?.me?.hand)) {
    st.me.hand = st.me.hand.map((h) => {
      const numId = Number(h.cardId);
      const db = typeof cards.byId === 'function' ? cards.byId(numId) : null;
      return db
        ? {
            ...db,
            cardId: numId,
            name: db.name || h.name,
            cost: h.cost ?? db.cost,
            type: db.type || h.type,
            attack: db.atk ?? db.attack ?? h.attack ?? 0,
            health: db.life ?? db.health ?? h.health ?? 0,
          }
        : { ...h, cardId: numId };
    });
  }
  enrichSideBoardAndEmblems(st.me, isWitchDeck);
  enrichSideBoardAndEmblems(st.opponent, false);
  return st;
}

/** 自动起手换牌决策：保留 1~2 费低费卡与唯一 3 费曲线，换掉 4+ 费或重复高费。 */
function decideMulliganReplaceIndices(mullCards) {
  if (!Array.isArray(mullCards) || !mullCards.length) return [];
  const replace = [];
  const seenLowIds = new Set();
  let kept3Cost = false;
  mullCards.forEach((c, idx) => {
    const cost = Number(c.cost ?? 99);
    const cid = String(c.cardId || c.name || idx);
    if (cost <= 2) {
      // 同名 2 费法术/低费最多留 1 张，优先保证曲线顺滑
      if (cost === 2 && seenLowIds.has(cid)) {
        replace.push(idx);
      } else {
        seenLowIds.add(cid);
      }
    } else if (cost === 3 && !kept3Cost) {
      kept3Cost = true;
    } else {
      replace.push(idx);
    }
  });
  return replace;
}

function fmtAction(a, state) {
  if (!a) return 'END_TURN';
  if (a.type === 'END_TURN') return '结束回合';
  if (a.type === 'USE_EXTRA_PP') return '使用额外能量点 (+1 PP)';
  if (a.type === 'PLAY_CARD') {
    const h = state?.me?.hand?.[a.handIndex];
    const nm = h?.name || a.cardId || `#${a.handIndex}`;
    const cost = h?.cost != null ? `${h.cost}费` : '';
    const extra = [];
    if (a.modeIndex != null) extra.push(`模式${a.modeIndex + 1}`);
    if (a.targetZone) extra.push(`目标:${a.targetZone}${a.targetIndex != null ? `[${a.targetIndex}]` : ''}`);
    return `打出 [${a.handIndex}] ${cost}${nm}${extra.length ? ` (${extra.join(', ')})` : ''}`;
  }
  if (a.type === 'EVOLVE') return `${a.mode === 'super' ? '超进化' : '进化'} 己方随从[${a.attackerIndex}]`;
  if (a.type === 'ACTIVATE') return `启动 护符[${a.amuletIndex}]`;
  if (a.type === 'ATTACK') {
    const tgt = a.targetKind === 'LEADER' ? '敌方主战者' : `敌方随从[${a.targetIndex}]`;
    return `攻击 己方[${a.attackerIndex}] -> ${tgt}`;
  }
  return JSON.stringify(a);
}

function planAndPrint(rawState) {
  const st = enrichStateWithCardDB(rawState);
  const inf = inferDecks(st, deckLib);
  const me = st.me || {};
  const op = st.opponent || {};

  console.log('\n================================================================');
  console.log(`[Cardbot Live | ${MODE.toUpperCase()}] 卡组: [${DECK_IDX}] ${myDeck.name} | 模型: ${modelLabel}`);
  console.log(
    `回合 T${st.turn ?? '?'} (${st.activePlayer === 'me' ? '我方回合' : '敌方回合'}) | ` +
      `我方 HP=${me.health} PP=${me.resource}/${me.maxResource} EP=${me.epRemaining} SEP=${me.sepRemaining} 手/库/墓=${me.handCount}/${me.deckCount}/${me.cemetery?.count ?? 0}`,
  );
  console.log(
    `敌方 HP=${op.health} PP=${op.resource}/${op.maxResource} EP=${op.epRemaining} SEP=${op.sepRemaining} 手/库/墓=${op.handCount}/${op.deckCount}/${op.cemetery?.count ?? 0}` +
      (inf?.top ? ` | 推断对手: ${inf.top.name} (${(inf.top.confidence * 100).toFixed(1)}%)` : ''),
  );
  console.log(
    '当前手牌:',
    (me.hand || []).map((c, i) => `[${i}] ${c.cost}费 ${c.name}`).join('  |  ') || '(无)',
  );
  if ((me.board?.length || 0) + (me.amulets?.length || 0) + (op.board?.length || 0) + (op.amulets?.length || 0) > 0) {
    const fmtUnit = (u, showAtk) => {
      const tag = u.cardId ? `${u.name}(${u.attack}/${u.health})` : `${u.attack}/${u.health}`;
      const flags =
        `${showAtk && u.canAttack ? '*' : ''}` +
        `${u.superEvolved ? '[超]' : (u.evolved ? '[进]' : '')}` +
        `${u.grants?.includes('guard') ? '[守]' : ''}` +
        `${u.grants?.includes('stealth') ? '[潜]' : ''}` +
        `${showAtk && u.grants?.includes('rush') && !u.canAttackLeader ? '[突]' : ''}`;
      return `${tag}${flags}`;
    };
    const fmtAmulet = (a) => {
      const nm = a.cardId ? `${a.name}#${a.cardId}` : '护符';
      return `${nm}(stack=${a.stack}${a.canActivate ? '*' : ''})`;
    };
    console.log(
      `战场: 我方随从=${(me.board || []).map((u) => fmtUnit(u, true)).join(',') || '无'} ` +
        `护符=${(me.amulets || []).map(fmtAmulet).join(',') || '无'} | ` +
        `敌方随从=${(op.board || []).map((u) => fmtUnit(u, false)).join(',') || '无'}` +
        ((op.amulets?.length || 0) ? ` 敌护符=${op.amulets.map(fmtAmulet).join(',')}` : ''),
    );
  }
  if ((me.emblems?.length || 0) + (op.emblems?.length || 0) > 0) {
    const fmtEmb = (e) => `${e.name}${e.grantCardId ? `#${e.grantCardId}` : ''}${e.countdown != null ? `(倒${e.countdown})` : ''}`;
    console.log(
      `纹章: 我方=[${(me.emblems || []).map(fmtEmb).join(', ') || '无'}] | 敌方=[${(op.emblems || []).map(fmtEmb).join(', ') || '无'}]`,
    );
  }

  if (st.activePlayer !== 'me') {
    console.log('>> 等待对手行动结束...');
    return null;
  }

  teLeaf.refresh(st);
  const t0 = performance.now();
  const res = enumerateTurnEnds(st, ruleset, teOpts);
  const dt = (performance.now() - t0).toFixed(1);

  const ranked = [];
  if (res?.perFirst instanceof Map) {
    for (const [, entry] of res.perFirst.entries()) {
      ranked.push({ score: entry.v, moves: entry.moves || [] });
    }
    ranked.sort((a, b) => b.score - a.score);
  }
  if (!ranked.length) {
    ranked.push({ score: res?.value ?? 0, moves: res?.moves || [] });
  }

  console.log(`A7+V 搜索完成 (${dt}ms, nodes=${res?.nodes ?? '?'}, exact=${res?.exact ?? '?'}):`);
  ranked.slice(0, 3).forEach((cand, rank) => {
    const seq = [...cand.moves.map((a) => fmtAction(a, st)), '结束回合'].join(' -> ');
    console.log(`  #${rank + 1} [score=${Number(cand.score).toFixed(2)}] ${seq}`);
  });
  const bestMoves = res?.moves || [];
  return { state: st, res, moves: bestMoves, firstAction: bestMoves[0] || { type: 'END_TURN' } };
}

// 从 A7 最优动作序列中提取可确定性连打的出牌前缀（不重读棋盘、不重排 handIndex）
function buildDeterministicBatch(moves, state) {
  if (!Array.isArray(moves) || moves.length < 2) return [];
  const batch = [];
  let playedFromHand = 0;
  for (const raw of moves) {
    if (!raw || typeof raw !== 'object') break;
    const a = { ...raw };
    const t = String(a.type || '');
    if (t !== 'PLAY_CARD') break;
    // 带模式选择/指向目标的出牌会改变后续棋盘索引语义，绝不纳入批量链
    if (a.modeIndex != null || a.targetIndex != null || a.targetZone != null) break;
    if (a.handIndex == null) break;
    const hi = Number(a.handIndex) - playedFromHand;
    if (!Number.isFinite(hi) || hi < 0) break;
    const card = state?.me?.hand?.[hi];
    if (a.cardId == null && card?.cardId != null) a.cardId = card.cardId;
    if (a.cardId == null) break;
    a.handIndex = hi;
    batch.push(a);
    playedFromHand += 1;
  }
  return batch.length >= 2 ? batch : [];
}

// 1. 离线单帧验证模式
if (OFFLINE_IMAGE) {
  const out = execFileSync(
    DEFAULT_PYTHON,
    [join(ROOT, 'tools', 'live_host', 'calibrate.py'), '--image', OFFLINE_IMAGE, '--debug-out', join(ROOT, 'logs', 'auto_play', 'live_bot_offline_debug.png')],
    { encoding: 'utf8' },
  );
  const jsonStart = out.indexOf('{');
  const parsed = JSON.parse(out.slice(jsonStart));
  const meRaw = parsed.me;
  const opRaw = parsed.opponent;
  const state = {
    phase: parsed.phase || 'battle',
    turn: Math.max(1, meRaw.maxResource || 1),
    mySeat: meRaw.extraPpAvailable ? 'second' : 'first',
    activePlayer: parsed.activePlayer,
    playedByOpponent: [],
    me: {
      heroClass: meRaw.hand?.[0]?.cls || '巫师',
      health: meRaw.health,
      maxHealth: 20,
      resource: meRaw.resource,
      maxResource: meRaw.maxResource,
      epRemaining: meRaw.epRemaining,
      sepRemaining: meRaw.sepRemaining,
      evolvedThisTurn: false,
      hand: meRaw.hand || [],
      handCount: meRaw.handCount,
      deckCount: meRaw.deckCount,
      cemetery: { count: meRaw.cemeteryCount, entries: [] },
      board: [],
      amulets: [],
      emblems: [],
      extraPp: { available: meRaw.extraPpAvailable, uses: 0, total: 2, usedThisTurn: false },
      counters: {},
    },
    opponent: {
      heroClass: '未知',
      health: opRaw.health,
      maxHealth: 20,
      resource: opRaw.resource,
      maxResource: opRaw.maxResource,
      epRemaining: opRaw.epRemaining,
      sepRemaining: opRaw.sepRemaining,
      hand: null,
      handCount: opRaw.handCount,
      deckCount: opRaw.deckCount,
      cemetery: { count: opRaw.cemeteryCount, entries: [] },
      board: [],
      amulets: [],
      emblems: [],
    },
  };
  planAndPrint(state);
  process.exit(0);
}

// 2. 全自动无人值守多局主循环（大厅自动开局 -> 自动换牌 -> 自动战斗 -> 自动结算采集 -> 自动续局）
const adapter = createSvwbLiveAdapter({
  title: TITLE || undefined,
  dryInput: MODE !== 'auto',
  backend: BACKEND,
  ruleset,
  deckIndex: DECK_IDX,
  preferDeckIds,
});

console.log(`[LiveBot] 已启动 (${MODE.toUpperCase()} | backend=${BACKEND} | maxGames=${MAX_GAMES || '无限'} | autoStart=${!NO_AUTO_START})`);
console.log(`[LiveBot] 当前对局日志: ${adapter.matchLogFile}`);
console.log(`[LiveBot] 汇总战绩文件: ${adapter.summaryLogFile}`);
console.log('[LiveBot] 随时按 F12 立即中止自动操作，按 Ctrl+C 退出程序。');

const pingRes = await adapter.ping();
if (!pingRes?.ok) {
  console.error('[LiveBot] 宿主桥接握手失败:', pingRes);
  await adapter.close();
  process.exit(1);
}

let lastBattleSig = '';
let lastMacroSig = '';
let macroNoProgressCount = 0;
let sameSigStuckCount = 0;
let inActiveMatch = false;
let lastBattleTurn = 1;
let lastMyHp = 20;
let lastOpHp = 20;
let gamesCompleted = 0;
let wins = 0;
let losses = 0;
let lastResultRecordedTs = 0;
let lastMulliganTs = 0;

try {
  while (true) {
    try {
      const st = await adapter.readState();
      const phase = st.phase || 'battle';

      if (phase === 'loading') {
        await new Promise((r) => setTimeout(r, Math.min(POLL_MS, 650)));
        continue;
      }

      // === 阶段 A：起手换牌 (Mulligan) ===
      if (phase === 'mulligan') {
        inActiveMatch = true;
        lastBattleSig = '';
        sameSigStuckCount = 0;
        const mcards = st.mulliganCards || st.me?.hand || [];
        const rep = decideMulliganReplaceIndices(mcards);
        console.log(
          `\n[MULLIGAN] 检测到起手换牌 (${st.mySeat === 'second' ? '后手' : '先手'}):`,
          mcards.map((c, i) => `[${i}] ${c.cost}费 ${c.name}`).join(' | '),
          '-> 替换下标:',
          rep,
        );
        if (MODE === 'auto' && Date.now() - lastMulliganTs > 4000) {
          lastMulliganTs = Date.now();
          const r = await adapter.doAction({ type: 'MULLIGAN', replaceIndices: rep });
          console.log('>> [MULLIGAN] 执行回执:', r);
          if (r?.note === 'emergency_stop_f12') break;
        }
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }

      // === 阶段 B：对局结算 (Result) -> 自动落盘战绩 + 轮转日志 + 推进至下一局 ===
      if (phase === 'result') {
        if (inActiveMatch && Date.now() - lastResultRecordedTs > 6000) {
          lastResultRecordedTs = Date.now();
          inActiveMatch = false;
          let mres = st.matchResult || 'unknown';
          if (mres === 'unknown' && (lastMyHp !== lastOpHp)) {
            mres = lastOpHp < lastMyHp ? 'win' : 'loss';
          }
          gamesCompleted += 1;
          if (mres === 'win') wins += 1;
          else if (mres === 'loss') losses += 1;
          const rec = adapter.finishMatchAndRotate({ result: mres, turns: Math.max(lastBattleTurn, st.turn || 1) });
          lastBattleTurn = 1;
          lastMyHp = 20;
          lastOpHp = 20;
          console.log(
            `\n🏆 [MATCH END #${gamesCompleted}] 结果=${mres} | 累计战绩 ${wins}胜-${losses}负 | 已落盘: ${rec.logFile}`,
          );
          if (MAX_GAMES > 0 && gamesCompleted >= MAX_GAMES) {
            console.log(`[LiveBot] 已完成设定的 ${MAX_GAMES} 局目标，自动停止！`);
            break;
          }
        }
        if (MODE === 'auto' && !NO_AUTO_START && st.actionButton) {
          console.log(`>> [RESULT] 自动点击推进按钮: "${st.actionButton.text}" @ (${st.actionButton.cx}, ${st.actionButton.cy})`);
          const r = await adapter.doAction({
            type: 'CLICK_POINT',
            x: st.actionButton.cx,
            y: st.actionButton.cy,
            label: st.actionButton.text,
          });
          if (r?.note === 'emergency_stop_f12') break;
        }
        await new Promise((r) => setTimeout(r, 1400));
        continue;
      }

      // === 阶段 C：大厅 / 选单 / 再战界面 (Lobby) -> 自动点击开始下一局 ===
      if (phase === 'lobby') {
        if (MODE === 'auto' && !NO_AUTO_START && st.actionButton) {
          console.log(`>> [LOBBY] 自动点击开局/推进按钮: "${st.actionButton.text}" @ (${st.actionButton.cx}, ${st.actionButton.cy})`);
          const r = await adapter.doAction({
            type: 'CLICK_POINT',
            x: st.actionButton.cx,
            y: st.actionButton.cy,
            label: st.actionButton.text,
          });
          if (r?.note === 'emergency_stop_f12') break;
        } else {
          console.log('[LOBBY] 等待开局...', st.actionButton ? `(检测到按钮: ${st.actionButton.text})` : '');
        }
        await new Promise((r) => setTimeout(r, 1800));
        continue;
      }

      // === 阶段 D：正式战斗 (Battle) ===
      inActiveMatch = true;
      if (Number(st.turn) > lastBattleTurn) lastBattleTurn = Number(st.turn);
      if (Number.isFinite(st.me?.health)) lastMyHp = Number(st.me.health);
      if (Number.isFinite(st.opponent?.health)) lastOpHp = Number(st.opponent.health);
      const macroSig = JSON.stringify([
        st.activePlayer,
        st.me?.resource,
        st.me?.health,
        st.opponent?.health,
        st.me?.handCount,
        st.me?.cemetery?.count,
        st.opponent?.cemetery?.count,
        st.me?.epRemaining,
        st.me?.sepRemaining,
      ]);
      if (macroSig !== lastMacroSig) {
        lastMacroSig = macroSig;
        macroNoProgressCount = 0;
      } else if (MODE === 'auto' && st.activePlayer === 'me') {
        macroNoProgressCount += 1;
        if (macroNoProgressCount === 3) {
          console.log('>> [GUARD] 宏观局面连续 3 步无实质推进，点击空白处复位弹窗/选中态...');
          await adapter.doAction({ type: 'DISMISS_UI' });
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        if (macroNoProgressCount >= 5) {
          console.log('>> [GUARD] 宏观局面连续 5 步无实质推进，强制执行 END_TURN 防烧绳/防死循环！');
          await adapter.doAction({ type: 'END_TURN' });
          macroNoProgressCount = 0;
          sameSigStuckCount = 0;
          lastBattleSig = '';
          lastMacroSig = '';
          await new Promise((r) => setTimeout(r, 900));
          continue;
        }
      }
      const sig = JSON.stringify([
        st.activePlayer,
        st.me?.resource,
        st.me?.maxResource,
        st.me?.health,
        st.opponent?.health,
        (st.me?.hand || []).map((c) => `${c.cardId}:${c.cost}`),
        (st.me?.board || []).map((u) => `${u.attack}/${u.health}/${u.canAttack}`),
        (st.me?.amulets || []).map((a) => `${a.stack}/${a.canActivate}`),
        (st.opponent?.board || []).map((u) => `${u.attack}/${u.health}`),
      ]);

      if (sig !== lastBattleSig) {
        lastBattleSig = sig;
        sameSigStuckCount = 0;
        const plan = planAndPrint(st);
        if (MODE === 'auto' && plan?.firstAction) {
          const batch = buildDeterministicBatch(plan.moves, plan.state);
          let execRes;
          if (batch.length >= 2) {
            console.log(`>> [AUTO] 确定性连打 ${batch.length} 步:`, batch.map((a) => fmtAction(a, plan.state)).join(' -> '));
            execRes = await adapter.doAction({ type: 'BATCH', actions: batch });
          } else {
            const act = { ...plan.firstAction };
            if (act.type === 'PLAY_CARD' && act.cardId == null) {
              const hc = plan.state?.me?.hand?.[act.handIndex];
              if (hc?.cardId != null) act.cardId = hc.cardId;
            }
            console.log('>> [AUTO] 执行动作:', fmtAction(act, plan.state));
            execRes = await adapter.doAction(act);
          }
          console.log('>> [AUTO] 执行回执:', execRes);
          if (String(execRes?.note || '').includes('emergency_stop_f12')) {
            console.log('>> [F12] 检测到紧急停止，安全退出。');
            break;
          }
          // 动作后仅等待 160ms 立即进入下一拍（不再额外叠加 1100ms POLL_MS 死睡！）
          await new Promise((r) => setTimeout(r, 160));
          continue;
        }
      } else if (MODE === 'auto' && st.activePlayer === 'me') {
        // 防卡死自恢复护栏：我方回合内执行动作后局面连续无变化时自动复位 UI 或兜底结束回合
        sameSigStuckCount += 1;
        if (sameSigStuckCount === 1) {
          // 允许重试规划一次（如出牌动画尚未完全落定）
          const plan = planAndPrint(st);
          if (plan?.firstAction && plan.firstAction.type !== 'END_TURN') {
            const act = { ...plan.firstAction };
            if (act.type === 'PLAY_CARD' && act.cardId == null) {
              const hc = plan.state?.me?.hand?.[act.handIndex];
              if (hc?.cardId != null) act.cardId = hc.cardId;
            }
            console.log('>> [AUTO-RETRY] 执行动作:', fmtAction(act, plan.state));
            const execRes = await adapter.doAction(act);
            console.log('>> [AUTO-RETRY] 执行回执:', execRes);
            if (execRes?.note === 'emergency_stop_f12') break;
          } else if (plan?.firstAction?.type === 'END_TURN') {
            await adapter.doAction({ type: 'END_TURN' });
            sameSigStuckCount = 0;
          }
        } else if (sameSigStuckCount === 2) {
          console.log('>> [GUARD] 局面连续无变化，点击空白处复位弹窗/选中态...');
          await adapter.doAction({ type: 'DISMISS_UI' });
        } else if (sameSigStuckCount >= 4) {
          console.log('>> [GUARD] 连续 4 次无进展，兜底执行 END_TURN 防烧绳！');
          await adapter.doAction({ type: 'END_TURN' });
          sameSigStuckCount = 0;
          lastBattleSig = '';
        }
      }
    } catch (err) {
      console.error('[LiveBot] 读帧/决策异常（自动重试）:', err.message);
    }
    await new Promise((r) => setTimeout(r, Math.min(POLL_MS, 650)));
  }
} finally {
  await adapter.close();
}
