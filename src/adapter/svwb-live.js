// SVWB 真实客户端适配器（Python 视觉 + ViGEmBus 虚拟手柄子进程 + JSON Lines 协议）。
//
// 严格遵守 docs/adapter-contract.md 全部纪律：
//   1. 仅通过外部画面感知 + 虚拟手柄输入交互，绝不读取内存或注入进程；
//   2. 严格屏蔽对手手牌（opponent.hand === null），由 assertNoHiddenInfo 强校验；
//   3. 内置天梯高分反馈闭环采集：
//      - 实时记录每一步真实 GameState 快照至 logs/collect/matches/live_<id>.jsonl
//      - 影子模拟差分（Shadow Sim Diff）：每步自动比对 applyActionLocally 预测值与真实结算，
//        发现任何规则/卡牌/识别偏差立刻写入 logs/collect/diff/ 供离线自动修 Bug！

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertNoHiddenInfo } from './index.js';
import { applyActionLocally } from '../core/legality.js';
import { inferDecks } from '../knowledge/infer.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DEFAULT_PYTHON = join(ROOT, '.tools', 'python', 'python.exe');
const BRIDGE_SCRIPT = join(ROOT, 'tools', 'live_host', 'live_bridge.py');

/**
 * 创建 SVWB 实战适配器。
 *
 * @param {object} [opts]
 * @param {string} [opts.pythonPath]  Python 路径，默认 .tools/python/python.exe
 * @param {string} [opts.title]       游戏窗口标题关键词
 * @param {number} [opts.hwnd]        指定窗口句柄
 * @param {boolean} [opts.dryInput]   true = 只读参谋模式（不下发虚拟手柄输入）
 * @param {object} [opts.ruleset]     传入 ruleset 即自动开启 Shadow Sim Reality Diff 抓虫
 * @param {number} [opts.deckIndex]   我方卡组编号（写入对局日志供赛后反事实重训）
 */
export function createSvwbLiveAdapter(opts = {}) {
  const py = opts.pythonPath || DEFAULT_PYTHON;
  const args = [BRIDGE_SCRIPT];
  if (opts.title) args.push('--title', String(opts.title));
  if (opts.hwnd != null) args.push('--hwnd', String(opts.hwnd));
  if (opts.dryInput) args.push('--dry-input');
  if (opts.backend) args.push('--backend', String(opts.backend));
  if (Array.isArray(opts.preferDeckIds) && opts.preferDeckIds.length) {
    args.push('--prefer-deck-ids', opts.preferDeckIds.join(','));
  }

  const proc = spawn(py, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
  });
  const rl = createInterface({ input: proc.stdout });
  const pending = [];

  rl.on('line', (line) => {
    const waiter = pending.shift();
    if (!waiter) return;
    try {
      waiter.resolve(JSON.parse(line));
    } catch (err) {
      waiter.reject(new Error(`svwb-live JSON 解析失败: ${err.message} | raw=${line.slice(0, 120)}`));
    }
  });
  proc.on('exit', (code) => {
    while (pending.length) {
      pending.shift().reject(new Error(`svwb-live 宿主进程已退出 (code=${code})`));
    }
  });

  let matchId = `live_${Date.now()}`;
  const matchDir = join(ROOT, 'logs', 'collect', 'matches');
  const diffDir = join(ROOT, 'logs', 'collect', 'diff');
  mkdirSync(matchDir, { recursive: true });
  mkdirSync(diffDir, { recursive: true });
  let matchLogFile = join(matchDir, `${matchId}.jsonl`);
  let diffLogFile = join(diffDir, `${matchId}_diff.jsonl`);
  const summaryLogFile = join(matchDir, 'summary.jsonl');

  let lastState = null;
  let pendingDiffAction = null;
  let pendingDiffPrevState = null;
  let diffCountThisMatch = 0;

  function rpc(payload) {
    return new Promise((resolve, reject) => {
      pending.push({ resolve, reject });
      proc.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  function recordShadowDiff(prevState, action, nextRealState) {
    if (!opts.ruleset || !prevState || !nextRealState) return;
    if (prevState.phase !== 'battle' || nextRealState.phase !== 'battle') return;
    if (!action || ['END_TURN', 'MULLIGAN', 'CLICK_POINT', 'DISMISS_UI'].includes(action.type)) return;
    try {
      const pred = applyActionLocally(prevState, action, opts.ruleset);
      const diffs = [];
      if (pred.me?.resource !== nextRealState.me?.resource) {
        diffs.push(`myPP: pred=${pred.me?.resource} real=${nextRealState.me?.resource}`);
      }
      if (pred.me?.health !== nextRealState.me?.health) {
        diffs.push(`myHP: pred=${pred.me?.health} real=${nextRealState.me?.health}`);
      }
      if (pred.opponent?.health !== nextRealState.opponent?.health) {
        diffs.push(`opHP: pred=${pred.opponent?.health} real=${nextRealState.opponent?.health}`);
      }
      if (diffs.length > 0) {
        diffCountThisMatch += 1;
        appendFileSync(
          diffLogFile,
          `${JSON.stringify({ ts: Date.now(), turn: prevState.turn, action, diffs, prevState, nextRealState })}\n`,
          'utf8',
        );
      }
    } catch {
      // 影子模拟报错不阻断实战主循环
    }
  }

  return {
    name: 'svwb-live',
    get matchId() { return matchId; },
    get matchLogFile() { return matchLogFile; },
    summaryLogFile,

    finishMatchAndRotate(meta = {}) {
      const rec = {
        kind: 'MATCH_END',
        ts: Date.now(),
        matchId,
        deckIndex: opts.deckIndex ?? null,
        result: meta.result ?? 'unknown',
        turns: meta.turns ?? lastState?.turn ?? 0,
        diffs: diffCountThisMatch,
        logFile: matchLogFile,
      };
      appendFileSync(matchLogFile, `${JSON.stringify(rec)}\n`, 'utf8');
      appendFileSync(summaryLogFile, `${JSON.stringify(rec)}\n`, 'utf8');
      matchId = `live_${Date.now()}`;
      matchLogFile = join(matchDir, `${matchId}.jsonl`);
      diffLogFile = join(diffDir, `${matchId}_diff.jsonl`);
      lastState = null;
      pendingDiffAction = null;
      pendingDiffPrevState = null;
      diffCountThisMatch = 0;
      return rec;
    },

    async ping() {
      return rpc({ cmd: 'ping' });
    },

    async readState() {
      const r = await rpc({ cmd: 'state' });
      if (!r?.ok || !r.data) throw new Error(`svwb-live readState 失败: ${r?.note ?? 'unknown'}`);
      const st = assertNoHiddenInfo(r.data);
      if (pendingDiffAction && pendingDiffPrevState) {
        recordShadowDiff(pendingDiffPrevState, pendingDiffAction, st);
        pendingDiffAction = null;
        pendingDiffPrevState = null;
      }
      const inferred = inferDecks(st);
      appendFileSync(
        matchLogFile,
        `${JSON.stringify({
          kind: 'STATE',
          ts: Date.now(),
          deckIndex: opts.deckIndex ?? null,
          inferredOpp: inferred?.top ? { id: inferred.top.deckId, name: inferred.top.name, conf: Number(inferred.top.confidence.toFixed(3)) } : null,
          state: st,
        })}\n`,
        'utf8',
      );
      lastState = st;
      return st;
    },

    async doAction(action) {
      const before = lastState;
      const r = await rpc({ cmd: 'do', action });
      appendFileSync(
        matchLogFile,
        `${JSON.stringify({ kind: 'ACTION', ts: Date.now(), action, result: r })}\n`,
        'utf8',
      );
      if (r?.ok && opts.ruleset && before) {
        // 延迟至主循环下一次 readState 时比对 Shadow Diff，避免每步重复双倍 OCR
        pendingDiffPrevState = before;
        pendingDiffAction = action;
      }
      return { ok: Boolean(r?.ok), note: r?.note };
    },

    async close() {
      try {
        await rpc({ cmd: 'quit' });
      } catch {
        // ignore
      }
      proc.kill();
    },
  };
}
