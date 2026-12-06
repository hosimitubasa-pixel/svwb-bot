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
import { applyActionLocally } from '../../src/core/legality.js';
import { effectsOf, expandEffects, rememberEffects } from '../../src/core/effects.js';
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

const DECK_IDX = Number(arg('--deck-index', 156));
const MODE = String(arg('--mode', 'auto')).toLowerCase(); // auto | hud
const BACKEND = String(arg('--backend', 'mouse')).toLowerCase(); // mouse | gamepad
const TITLE = arg('--title', '');
const OFFLINE_IMAGE = arg('--offline-image', '');
const POLL_MS = Math.max(400, Number(arg('--poll-ms', 1100)));
const MAX_GAMES = Math.max(0, Number(arg('--max-games', 0))); // 0 = 无限循环直至 F12/Ctrl+C
const NO_AUTO_START = hasFlag('--no-auto-start');

const ruleset = await loadRuleset();
const cards = loadCards();
rememberEffects(cards);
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
  必杀: 'destroy',
  毁灭: 'destroy',
  吸血: 'drain',
  虹吸: 'drain',
  威压: 'intimidate',
};

function enrichSideBoardAndEmblems(side, isMeWitch) {
  if (!side || typeof side !== 'object') return;
  if (Array.isArray(side.board)) {
    side.board = side.board.map((u) => {
      const idStr = u.cardId != null && Number(u.cardId) !== 0 ? String(u.cardId) : '';
      const db = idStr && typeof cards.byId === 'function' ? cards.byId(idStr) : null;
      const maxAtk = Math.max(1, Number(db?.attackTimes) || 1);
      const baseFields = {
        type: 'follower',
        cardType: 'follower',
        originalCost: u.originalCost ?? db?.cost ?? 0,
        cost: u.cost ?? db?.cost ?? 0,
        attacksPerTurn: u.attacksPerTurn ?? maxAtk,
        attacksLeft: u.attacksLeft ?? (u.canAttack ? maxAtk : 0),
      };
      const hasStormGrant = (u.grants || []).includes('storm') || (u.grants || []).includes('canHitLeader');
      const canLeader = u.canAttackLeader === true && u.canAttack !== false;
      if (!db) {
        const grantsFallback = [...new Set([...(u.grants || []), ...(canLeader || hasStormGrant ? ['canHitLeader'] : [])])];
        return { ...u, ...baseFields, grants: grantsFallback, cardId: idStr || 0 };
      }
      const mergedKws = [...new Set([...(db.keywords || []), ...(u.keywords || [])])];
      const grants = [...new Set([...(u.grants || [])])];
      for (const kw of mergedKws) {
        const g = KW_TO_GRANT[kw];
        if (g && g !== 'rush' && !grants.includes(g)) grants.push(g);
      }
      if ((mergedKws.includes('疾驰') || grants.includes('storm') || canLeader) && !grants.includes('canHitLeader')) {
        grants.push('canHitLeader');
      }
      return {
        ...u,
        ...baseFields,
        cardId: idStr,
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
      let idStr = a.cardId != null && Number(a.cardId) !== 0 ? String(a.cardId) : '';
      let db = idStr && typeof cards.byId === 'function' ? cards.byId(idStr) : null;
      if (!db && isMeWitch && Number(a.stack) > 0 && typeof cards.byId === 'function') {
        const sigilDb = cards.byId('90031210');
        if (sigilDb) {
          db = sigilDb;
          idStr = '90031210';
        }
      }
      const tribe = Array.isArray(db?.tribe) && db.tribe.length
        ? db.tribe
        : (!db && Array.isArray(a.tribe) && a.tribe.length ? a.tribe : (!db && isMeWitch && Number(a.stack) > 0 ? ['土之印'] : []));
      const isSigil = db
        ? tribe.includes('土之印')
        : (a.isEarthSigil ?? (tribe.includes('土之印') || (isMeWitch && Number(a.stack) > 0)));
      return {
        ...a,
        cardId: idStr || 0,
        name: db?.name || a.name,
        type: 'amulet',
        cardType: 'amulet',
        cls: db?.cls || a.cls,
        originalCost: a.originalCost ?? db?.cost ?? 0,
        cost: db?.cost ?? a.cost,
        tribe,
        keywords: [...new Set([...(db?.keywords || []), ...(a.keywords || [])])],
        isEarthSigil: isSigil,
        ...(isSigil ? {} : { stack: 0 }),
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
          if (Array.isArray(e.unfired)) built.unfired = [...e.unfired];
          built.cardId = built.grantCardId ?? e.cardId ?? null;
          return built;
        }
        return {
          name: e.name || '未知纹章',
          cardType: 'emblem',
          countdown: e.countdown ?? null,
          grantCardId: e.grantCardId ?? e.cardId ?? null,
          cardId: e.grantCardId ?? e.cardId ?? null,
          ...(Array.isArray(e.unfired) ? { unfired: [...e.unfired] } : {}),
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
      const idStr = h.cardId != null ? String(h.cardId) : '';
      const db = idStr && typeof cards.byId === 'function' ? cards.byId(idStr) : null;
      if (db) {
        const normType = db.type === 'minion' ? 'follower' : (db.type || h.type);
        return {
          ...db,
          cardId: String(db.id ?? idStr),
          name: db.name || h.name,
          originalCost: h.originalCost ?? db.cost ?? h.cost,
          cost: h.cost ?? db.cost,
          type: normType,
          cardType: normType,
          attack: db.atk ?? db.attack ?? h.attack ?? 0,
          health: db.life ?? db.health ?? h.health ?? 0,
        };
      }
      const fallbackType = h.type === 'minion' ? 'follower' : h.type;
      return {
        ...h,
        cardId: idStr || h.cardId,
        type: fallbackType,
        ...(fallbackType ? { cardType: h.cardType ?? fallbackType } : {}),
      };
    });
  }
  enrichSideBoardAndEmblems(st.me, isWitchDeck);
  enrichSideBoardAndEmblems(st.opponent, false);
  return st;
}

/** 自动起手换牌决策：保留 1~2 费低费卡、唯一 3 费曲线，以及最多 1 张「万食的安纳提玛·拉拉安瑟姆」，换掉其余 4+ 费或重复高费。 */
function decideMulliganReplaceIndices(mullCards) {
  if (!Array.isArray(mullCards) || !mullCards.length) return [];
  const replace = [];
  const seenLowIds = new Set();
  let kept3Cost = false;
  let keptLala = false;
  mullCards.forEach((c, idx) => {
    const cost = Number(c.cost ?? 99);
    const cid = String(c.cardId || c.name || idx);
    const isLala = cid === '10734110' || c.name === '万食的安纳提玛·拉拉安瑟姆';
    if (isLala && !keptLala) {
      keptLala = true;
    } else if (cost <= 2) {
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

function fmtTargetLabel(a) {
  if (!a) return '';
  if (a.targetZone) return `目标:${a.targetZone}${a.targetIndex != null ? `[${a.targetIndex}]` : ''}`;
  if (a.targetIndex != null) return `目标[${a.targetIndex}]`;
  return '';
}

function fmtAction(a, state) {
  if (!a) return 'END_TURN';
  if (a.type === 'END_TURN') return '结束回合';
  if (a.type === 'USE_EXTRA_PP') return '使用额外能量点 (+1 PP)';
  if (a.type === 'PLAY_CARD') {
    const slotCard = state?.me?.hand?.[a.handIndex];
    const dbCard = a.cardId != null && typeof cards.byId === 'function' ? cards.byId(String(a.cardId)) : null;
    const h = slotCard && (!a.cardId || String(slotCard.cardId) === String(a.cardId)) ? slotCard : (dbCard || slotCard);
    const nm = h?.name || a.cardId || `#${a.handIndex}`;
    const rawCost = h?.cost ?? dbCard?.cost;
    const cost = rawCost != null ? `${rawCost}费` : '';
    const extra = [];
    if (Array.isArray(a.modeIndexes) && a.modeIndexes.length) {
      extra.push(`模式${a.modeIndexes.map((x) => Number(x) + 1).join('+')}`);
    } else if (a.modeIndex != null) {
      extra.push(`模式${Number(a.modeIndex) + 1}`);
    }
    const tgtLabel = fmtTargetLabel(a);
    if (tgtLabel) extra.push(tgtLabel);
    return `打出 [${a.handIndex}] ${cost}${nm}${extra.length ? ` (${extra.join(', ')})` : ''}`;
  }
  if (a.type === 'EVOLVE') {
    const extra = [];
    if (Array.isArray(a.modeIndexes) && a.modeIndexes.length) {
      extra.push(`模式${a.modeIndexes.map((x) => Number(x) + 1).join('+')}`);
    } else if (a.modeIndex != null) {
      extra.push(`模式${Number(a.modeIndex) + 1}`);
    }
    const tgtLabel = fmtTargetLabel(a);
    if (tgtLabel) extra.push(tgtLabel);
    return `${a.mode === 'super' ? '超进化' : '进化'} 己方随从[${a.attackerIndex}]${extra.length ? ` (${extra.join(', ')})` : ''}`;
  }
  if (a.type === 'ACTIVATE') {
    const tgtLabel = fmtTargetLabel(a);
    return `启动 护符[${a.amuletIndex}]${tgtLabel ? ` (${tgtLabel})` : ''}`;
  }
  if (a.type === 'ATTACK') {
    const tgt = a.targetKind === 'LEADER' ? '敌方主战者' : `敌方随从[${a.targetIndex}]`;
    return `攻击 己方[${a.attackerIndex}] -> ${tgt}`;
  }
  return JSON.stringify(a);
}

/** 按动作顺序模拟手牌弹出后再逐拍格式化，防止多步出牌后下标左移导致后续卡牌名错印。 */
function fmtMoveSequence(moves, initState) {
  if (!Array.isArray(moves)) return [];
  const simHand = Array.isArray(initState?.me?.hand) ? [...initState.me.hand] : [];
  return moves.map((a) => {
    const simState = initState ? { ...initState, me: { ...(initState.me || {}), hand: simHand } } : initState;
    const text = fmtAction(a, simState);
    if (a?.type === 'PLAY_CARD') {
      const idx = Number(a.handIndex);
      if (Number.isInteger(idx) && idx >= 0 && idx < simHand.length && (!a.cardId || String(simHand[idx]?.cardId) === String(a.cardId))) {
        simHand.splice(idx, 1);
      } else if (a.cardId != null) {
        const matchIdx = simHand.findIndex((c) => String(c?.cardId) === String(a.cardId));
        if (matchIdx >= 0) simHand.splice(matchIdx, 1);
      }
    }
    return text;
  });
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
      const tag = u.cardId ? `${u.name}(${u.attack}/${u.health})` : (u.isVanilla ? `白板(${u.attack}/${u.health})` : `${u.attack}/${u.health}`);
      const flags =
        `${showAtk && u.canAttack ? '*' : ''}` +
        `${u.superEvolved ? '[超]' : (u.evolved ? '[进]' : '')}` +
        `${u.grants?.includes('guard') ? '[守]' : ''}` +
        `${u.grants?.includes('stealth') ? '[潜]' : ''}` +
        `${(u.grants?.includes('destroy') || u.grants?.includes('bane')) ? '[必]' : ''}` +
        `${u.hasEffectFlag ? '[旗]' : ''}` +
        `${(u.badgeKind === 'last_words' || u.keywords?.includes('谢幕曲')) ? '[谢]' : ''}` +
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
    const INQ_STEPS = ['打3', '回2血', '回1EP'];
    const fmtEmb = (e) => {
      const isInq = Number(e.grantCardId ?? e.cardId) === 11033310 || e.name === '诺茵华薇儿的审讯';
      const done = Array.isArray(e.unfired) ? e.unfired.length : 0;
      const nextHint = isInq && done < INQ_STEPS.length ? `[下:${INQ_STEPS[done]}]` : '';
      return `${e.name}${e.grantCardId ? `#${e.grantCardId}` : ''}${e.countdown != null ? `(倒${e.countdown})` : ''}${nextHint}`;
    };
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
    const seq = [...fmtMoveSequence(cand.moves, st), '结束回合'].join(' -> ');
    console.log(`  #${rank + 1} [score=${Number(cand.score).toFixed(2)}] ${seq}`);
  });
  const bestMoves = res?.moves || [];
  return { state: st, res, moves: bestMoves, firstAction: bestMoves[0] || { type: 'END_TURN' } };
}

/** 判断单个动作执行后是否会产生新抽牌、衍生物或不可预测随机结果，从而必须中断连续动作重读重搜。 */
function actionNeedsReplanAfter(a, simState) {
  if (!a || typeof a !== 'object') return false;
  const t = String(a.type || '');
  if (t === 'END_TURN' || t === 'USE_EXTRA_PP') return false;

  const extractAfterTag = (text, tagRe) => {
    const m = tagRe.exec(text);
    if (!m) return '';
    const sub = text.slice(m.index + m[0].length);
    const nextTag = sub.search(/【(?:入场曲|谢幕曲|进化时|超进化时|启动|起动|模式|离场时)】/);
    return nextTag >= 0 ? sub.slice(0, nextTag) : sub;
  };

  if (t === 'PLAY_CARD') {
    const db = a.cardId != null && typeof cards.byId === 'function' ? cards.byId(String(a.cardId)) : null;
    if (!db) return true;
    let desc = String(db.description || db.skill || db.text || '').replace(/<sev>[\s\S]*?<\/sev>/g, '');
    const parts = desc.split(/(【(?:谢幕曲|进化时|超进化时|启动|起动)】)/);
    let playText = '';
    let skip = false;
    for (const p of parts) {
      if (/^【(?:谢幕曲|进化时|超进化时|启动|起动)】$/.test(p)) {
        skip = true;
      } else if (p.startsWith('【')) {
        skip = false;
        playText += p;
      } else if (!skip) {
        playText += p;
      }
    }
    const chosenModes = Array.isArray(a.modeIndexes) && a.modeIndexes.length
      ? a.modeIndexes.map((x) => Number(x))
      : (a.modeIndex != null ? [Number(a.modeIndex)] : []);
    if (chosenModes.length && /<ridx=\d+>/.test(playText)) {
      const selectedParts = [];
      for (const mi of chosenModes) {
        const rm = playText.match(new RegExp(`<ridx=${mi}>([\\s\\S]*?)<\\/ridx>`));
        if (rm) selectedParts.push(rm[1]);
      }
      playText = playText.replace(/<ridx=\d+>[\s\S]*?<\/ridx>/g, '') + ' ' + selectedParts.join(' ');
    }
    if (/抽取/.test(playText)) return true;
    return false;
  }

  if (t === 'ACTIVATE') {
    const am = simState?.me?.amulets?.[a.amuletIndex];
    const acid = String(a.cardId ?? am?.cardId ?? '');
    if (acid === '90001210') return true;
    const db = acid && typeof cards.byId === 'function' ? cards.byId(acid) : null;
    if (db) {
      const desc = String(db.description || db.skill || db.text || '');
      const actText = extractAfterTag(desc, /【(?:启动|起动)】/) || desc;
      if (/抽取/.test(actText)) return true;
    }
    return false;
  }

  if (t === 'EVOLVE') {
    const u = simState?.me?.board?.[a.attackerIndex];
    const ucid = u?.cardId ? String(u.cardId) : '';
    const db = ucid && typeof cards.byId === 'function' ? cards.byId(ucid) : null;
    if (!db) return false;
    const desc = [db.text, db.evoText, db.description, db.skill].filter(Boolean).join('\n');
    let evoText = '';
    if (a.mode === 'super') {
      const sevMatch = desc.match(/<sev>([\s\S]*?)<\/sev>/);
      evoText = sevMatch ? sevMatch[1] : extractAfterTag(desc, /【超进化时】/);
    } else {
      evoText = extractAfterTag(desc, /【进化时】/);
    }
    if (/与【入场曲】相同/.test(evoText)) {
      evoText += ' ' + extractAfterTag(desc, /【入场曲】/);
    }
    if (/抽取/.test(evoText)) return true;
    return false;
  }

  if (t === 'ATTACK') {
    return false;
  }

  return true;
}

/** 为未携带 targetIndex 的进化/超进化动作自动匹配敌方威胁最大或己方条件最优的合法随从目标（与 damage.js 同口径）。 */
function fillEvolveTargetIfNeeded(act, simState) {
  if (!act || act.type !== 'EVOLVE' || act.targetIndex != null) return act;
  const u = simState?.me?.board?.[act.attackerIndex];
  const fx = u ? effectsOf(u) : null;
  if (!fx) return act;
  const phases = act.mode === 'super'
    ? (fx.onSuperEvolveReplace ? ['onSuperEvolve'] : ['onEvolve', 'onSuperEvolve'])
    : ['onEvolve'];
  let needsEnemyTarget = false;
  let ownTargetOp = null;
  for (const ph of phases) {
    const ops = expandEffects(fx, { phase: ph });
    for (const op of ops) {
      if (
        (op?.op === 'destroy' || op?.op === 'damage' || op?.op === 'vanish')
        && op?.to === 'enemyFollowerChosen'
      ) {
        needsEnemyTarget = true;
        break;
      }
      if (!ownTargetOp && op?.to === 'selfFollowerChosen') {
        ownTargetOp = op;
      }
    }
    if (needsEnemyTarget) break;
  }
  if (needsEnemyTarget) {
    const oppBoard = Array.isArray(simState?.opponent?.board) ? simState.opponent.board : [];
    let bestIdx = -1;
    let bestScore = -Infinity;
    for (let i = 0; i < oppBoard.length; i += 1) {
      const f = oppBoard[i];
      if (!f || (Number(f.health) || 0) <= 0) continue;
      const grants = Array.isArray(f.grants) ? f.grants : [];
      const tempGrants = Array.isArray(f.tempGrants) ? f.tempGrants : [];
      if (grants.includes('stealth') || tempGrants.includes('stealth')) continue;
      const immune = grants.includes('immuneDestroy') || tempGrants.includes('immuneDestroy') ? -1000 : 0;
      const sc = immune + (Number(f.attack) || 0) * 1.5 + (Number(f.health) || 0) * 0.5;
      if (sc > bestScore) {
        bestScore = sc;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      act.targetZone = 'foe';
      act.targetIndex = bestIdx;
    }
    return act;
  }
  if (ownTargetOp) {
    const myBoard = Array.isArray(simState?.me?.board) ? simState.me.board : [];
    const wantTribe = typeof ownTargetOp.where?.tribe === 'string' ? ownTargetOp.where.tribe : '';
    const wantName = typeof ownTargetOp.where?.nameIncludes === 'string' ? ownTargetOp.where.nameIncludes : '';
    const isGrantStorm = ownTargetOp.op === 'grant' && ownTargetOp.keyword === '疾驰';
    let bestIdx = -1;
    let bestScore = -Infinity;
    for (let i = 0; i < myBoard.length; i += 1) {
      if (i === act.attackerIndex) continue;
      const f = myBoard[i];
      if (!f || (Number(f.health) || 0) <= 0) continue;
      const nm = String(f.name || '');
      if (wantTribe) {
        const tribes = Array.isArray(f.tribe) ? f.tribe : [];
        if (!tribes.includes(wantTribe) && !nm.includes(wantTribe)) continue;
      }
      if (wantName && !nm.includes(wantName)) continue;
      const grants = Array.isArray(f.grants) ? f.grants : [];
      const kws = Array.isArray(f.keywords) ? f.keywords : [];
      let sc = (Number(f.attack) || 0) * 10 + (Number(f.health) || 0);
      if (isGrantStorm) {
        if (f.hasAttackedThisTurn !== true) sc += 1000;
        if (!grants.includes('canHitLeader') && !grants.includes('storm') && !kws.includes('疾驰')) sc += 500;
      }
      if (sc > bestScore) {
        bestScore = sc;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      act.targetZone = 'own';
      act.targetIndex = bestIdx;
      if (isGrantStorm) act.grantStorm = true;
    }
  }
  return act;
}

/** 从一次 A7+V 搜索路线切出最大可连续执行的确定性动作队列（含末尾 END_TURN），仅在信息/局面随机变化处中断重搜。 */
function buildContinuousActionPlan(moves, initState) {
  const rawList = Array.isArray(moves) ? moves.map((m) => ({ ...m })) : [];
  if (!rawList.length || rawList[rawList.length - 1]?.type !== 'END_TURN') {
    rawList.push({ type: 'END_TURN' });
  }
  let simCur = initState ? JSON.parse(JSON.stringify(initState)) : initState;
  const simHand = Array.isArray(initState?.me?.hand) ? [...initState.me.hand] : [];
  const queue = [];
  let replanAfter = false;
  let hasCombatOrEvolve = false;

  for (const act of rawList) {
    const trackerOnline = Number(initState?.trackerSeq || 0) > 0;
    if (!trackerOnline && act.type === 'END_TURN' && hasCombatOrEvolve && queue.length > 0) {
      // 无 tracker 日志时，刚执行过进化/攻击先返回主循环 readState() 复核一次确认无吞操作/漏攻后再结束回合
      replanAfter = true;
      break;
    }
    const simState = simCur || (initState ? { ...initState, me: { ...(initState.me || {}), hand: simHand } } : initState);
    if (act.type === 'PLAY_CARD' && act.cardId == null) {
      const handSrc = simState?.me?.hand || simHand;
      const hc = handSrc[act.handIndex];
      if (hc?.cardId != null) act.cardId = hc.cardId;
    }
    if (act.type === 'EVOLVE') {
      fillEvolveTargetIfNeeded(act, simState);
    }
    queue.push(act);
    if (act.type === 'EVOLVE' || act.type === 'ATTACK') {
      hasCombatOrEvolve = true;
    }
    if (actionNeedsReplanAfter(act, simState)) {
      replanAfter = true;
      break;
    }
    if (simCur) {
      try {
        simCur = applyActionLocally(simCur, act, ruleset);
      } catch {
        simCur = null;
      }
    }
    if (act.type === 'PLAY_CARD') {
      const idx = Number(act.handIndex);
      if (Number.isInteger(idx) && idx >= 0 && idx < simHand.length && (!act.cardId || String(simHand[idx]?.cardId) === String(act.cardId))) {
        simHand.splice(idx, 1);
      } else if (act.cardId != null) {
        const mi = simHand.findIndex((c) => String(c?.cardId) === String(act.cardId));
        if (mi >= 0) simHand.splice(mi, 1);
      }
    }
  }
  return { queue, replanAfter };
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
let lastLiveState = null;

try {
  while (true) {
    try {
      const st = await adapter.readState();
      lastLiveState = st;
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

      // 只在自己回合搜索与操作：对方回合立即跳过搜索、GUARD 与一切动作执行
      if (st.activePlayer !== 'me') {
        macroNoProgressCount = 0;
        sameSigStuckCount = 0;
        lastMacroSig = '';
        const oppWaitTag = `opp:${st.turn}:${st.opponent?.resource ?? 0}`;
        if (lastBattleSig !== oppWaitTag) {
          lastBattleSig = oppWaitTag;
          console.log(`[Battle] 对方回合 T${st.turn ?? '?'}，等待对方操作结束...`);
        }
        await new Promise((r) => setTimeout(r, Math.min(POLL_MS, 400)));
        continue;
      }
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
          const { queue, replanAfter } = buildContinuousActionPlan(plan.moves, plan.state);
          const chainDesc = fmtMoveSequence(queue, plan.state).join(' -> ');
          console.log(`>> [AUTO-CHAIN] 连续执行 ${queue.length} 步 (结束后重搜=${replanAfter}): ${chainDesc}`);
          let emergencyHit = false;
          let endedTurn = false;
          const simHandRun = Array.isArray(plan.state?.me?.hand) ? [...plan.state.me.hand] : [];
          for (let qi = 0; qi < queue.length; qi += 1) {
            const act = { ...queue[qi] };
            const stepState = { ...plan.state, me: { ...(plan.state.me || {}), hand: simHandRun } };
            console.log(`>> [AUTO] (${qi + 1}/${queue.length}) 执行动作:`, fmtAction(act, stepState));
            const execRes = await adapter.doAction(act);
            console.log('>> [AUTO] 执行回执:', execRes);
            if (String(execRes?.note || '').includes('emergency_stop_f12')) {
              console.log('>> [F12] 检测到紧急停止，安全退出。');
              emergencyHit = true;
              break;
            }
            if (!execRes?.ok) {
              console.log(`>> [AUTO-CHAIN] 第 ${qi + 1} 步执行未成功，提前中断并重新读场重搜。`);
              break;
            }
            if (act.type === 'END_TURN') endedTurn = true;
            if (act.type === 'PLAY_CARD') {
              const idx = Number(act.handIndex);
              if (Number.isInteger(idx) && idx >= 0 && idx < simHandRun.length && (!act.cardId || String(simHandRun[idx]?.cardId) === String(act.cardId))) {
                simHandRun.splice(idx, 1);
              } else if (act.cardId != null) {
                const mi = simHandRun.findIndex((c) => String(c?.cardId) === String(act.cardId));
                if (mi >= 0) simHandRun.splice(mi, 1);
              }
            }
            if (qi + 1 < queue.length) {
              await new Promise((r) => setTimeout(r, 25));
            }
          }
          if (emergencyHit) break;
          if (endedTurn) {
            lastBattleSig = '';
          }
          await new Promise((r) => setTimeout(r, 40));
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
            console.log('>> [AUTO-RETRY] 执行动作: 结束回合');
            const retryRes = await adapter.doAction({ type: 'END_TURN' });
            console.log('>> [AUTO-RETRY] 执行回执:', retryRes);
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
    const fastWait = Number(lastLiveState?.trackerSeq || 0) > 0 && lastLiveState?.activePlayer === 'me'
      ? Math.min(POLL_MS, 180)
      : Math.min(POLL_MS, 450);
    await new Promise((r) => setTimeout(r, fastWait));
  }
} finally {
  await adapter.close();
}
