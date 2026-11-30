// 记忆层：短期局面记忆 + 长期复盘规则的存储。
//
// 短期记忆：本局内对手用过什么、我方交掉了哪些关键牌。直接喂给渲染层。
// 长期记忆：跨对局的「经验规则」。
//
// ⚠️ 设计约束（对应 README 已知风险 2）：
//    LLM 自己总结「为什么输」很容易得出错误因果。因此长期规则**不能直接生效**，
//    只能写入 candidateLessons 待验证池，经 A/B 验证后才允许进入 activeLessons。
//
//    状态机：candidate --验证通过--> active --验证失败--> rejected
//    本文件只负责存储与状态流转；验证方法在 memory/verify.js，触发条件在 memory/lessons.js。

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { config } from '../../config.js';

const LOGS_DIR = fileURLToPath(config.paths.logs);
const LESSONS_PATH = join(LOGS_DIR, 'lessons.json');

function ensureLogsDir() {
  if (!existsSync(LOGS_DIR)) mkdirSync(LOGS_DIR, { recursive: true });
}

function saveLessons(lib) {
  ensureLogsDir();
  writeFileSync(LESSONS_PATH, JSON.stringify(lib, null, 2), 'utf8');
  return lib;
}

/** 本局内的短期记忆。 */
export class MatchMemory {
  /**
   * @param {string} gameId
   * @param {{compact?: boolean}} [opts] compact 会去掉 rendered 字段。
   *   自对弈（纯启发式、没有 LLM 参与）必须开它：rendered 是「LLM 当时看到的原文」，
   *   只在真的有 LLM 参与时才有追溯价值，否则它会让日志膨胀约 30 倍
   *   （实测 200 局不带 compact 是 259 MB，单局 1.3 MB）。
   */
  constructor(gameId, { compact = false, snapshot = false } = {}) {
    this.gameId = gameId;
    this.compact = compact;
    this.snapshot = snapshot;
    this.opponentCards = []; // 对手已打出的卡（累计，用于卡组推断）
    this.events = []; // 全量事件流
  }

  /** 从状态同步一次（状态里的 playedByOpponent 是权威来源，这里只做兜底追加）。 */
  sync(state) {
    for (const c of state.playedByOpponent ?? []) {
      if (!this.opponentCards.includes(c)) this.opponentCards.push(c);
    }
    return this;
  }

  /** 落盘一条决策记录（JSONL）。 */
  record(entry) {
    ensureLogsDir();
    const e = { ...entry };
    if (this.compact) e.rendered = undefined;
    // state 只在明确要求时落盘：它是离线挖掘的唯一输入，但会让日志再涨一个量级
    if (!this.snapshot) e.state = undefined;
    const line = JSON.stringify({ ts: new Date().toISOString(), gameId: this.gameId, ...e });
    appendFileSync(join(LOGS_DIR, `${this.gameId}.jsonl`), line + '\n', 'utf8');
  }
}

/**
 * 长期经验规则库。
 * status: 'candidate'（AI 提出，未验证）| 'active'（已验证，允许注入 prompt）| 'rejected'
 */
export function loadLessons() {
  if (!existsSync(LESSONS_PATH)) {
    return { active: [], candidate: [], rejected: [] };
  }
  const lib = JSON.parse(readFileSync(LESSONS_PATH, 'utf8'));
  // 容错：手改过的文件可能缺字段，补齐而不是崩掉
  return { active: [], candidate: [], rejected: [], ...lib };
}

/** 生成下一个经验编号（L001、L002……），扫全部三个池避免撞号。 */
function nextLessonId(lib) {
  const all = [...lib.active, ...lib.candidate, ...lib.rejected];
  let max = 0;
  for (const l of all) {
    const m = /^L(\d+)$/.exec(l.id ?? '');
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `L${String(max + 1).padStart(3, '0')}`;
}

/**
 * 提出一条候选规则。注意：它不会立刻影响决策。
 *
 * 同一 (trigger, text) 已存在时不再重复入库——否则每跑一次对局都会重提同一条，
 * 待验证池会被同一条经验的副本淹掉。
 */
export function proposeLesson(lesson) {
  const lib = loadLessons();
  const all = [...lib.active, ...lib.candidate, ...lib.rejected];
  const dup = all.find((l) => l.trigger === lesson.trigger && l.text === lesson.text);
  if (dup) return { id: dup.id, status: dup.status, duplicated: true };

  const id = nextLessonId(lib);
  lib.candidate.push({ ...lesson, id, status: 'candidate', proposedAt: new Date().toISOString() });
  saveLessons(lib);
  return { id, status: 'candidate', duplicated: false };
}

/** 在三个池里按 id 找一条。 */
export function findLesson(id) {
  const lib = loadLessons();
  return [...lib.active, ...lib.candidate, ...lib.rejected].find((l) => l.id === id) ?? null;
}

/** 把一条经验从一个池移到另一个池，并附上验证证据。 */
function moveLesson(id, to, evidence) {
  const lib = loadLessons();
  const idx = lib.candidate.findIndex((l) => l.id === id);
  if (idx < 0) return null; // 只在 candidate 里流转，active/rejected 不可重复改判

  const [lesson] = lib.candidate.splice(idx, 1);
  const moved = {
    ...lesson,
    status: to,
    verifiedAt: new Date().toISOString(),
    verification: evidence ?? null,
  };
  lib[to].push(moved);
  saveLessons(lib);
  return moved;
}

/** 验证通过 → 允许注入 prompt。 */
export function promoteLesson(id, evidence) {
  return moveLesson(id, 'active', evidence);
}

/** 验证不通过或明显有害 → 不再检验，也不会进 prompt。 */
export function rejectLesson(id, evidence) {
  return moveLesson(id, 'rejected', evidence);
}

/**
 * 取出可以注入 prompt 的规则文本。
 * 只有 active 的规则能进——这是防止「AI 用自己编的教训把自己带偏」的闸门。
 *
 * ⚠️ 注意这只返回**全部** active 规则，不判触发条件。
 *    真正注入 prompt 的是 memory/lessons.js 的 triggeredLessons()。
 */
export function activeLessonLines() {
  return loadLessons().active.map((l) => l.text);
}
