# -*- coding: utf-8 -*-
r"""
SVWB 桌面控制台 & 交互联调伴侣（含本地独立 UI 窗口 + 25ms 全局 F12 强杀急停 + 热重载）。

安全与透明设计：
1. 本地控制台仅监听 127.0.0.1:18765（纯本机回环，不对外开放）；
2. 仅接受 5 种固定本项目内白名单任务（绝不执行任意 shell / 系统命令）：
   - list_windows : 枚举当前可见窗口
   - capture      : 抓取当前游戏画面 -> logs/auto_play/live_raw.png + 解析结果 -> logs/auto_play/live_debug.png
   - action       : 调用 LiveBridgeHost 执行单个 SVWB 游戏动作
   - start_bot    : 拉起 run_live_bot.mjs（输出实时写入 logs/auto_play/live_bot.log）
   - stop_bot     : 强杀 run_live_bot.mjs 及其 Python 子进程树
3. 全局热键 F12 由独立 25ms 高频线程实时监测 (GetAsyncKeyState & 0x8001)，
   无论当前焦点在模拟器、游戏还是控制台，按一下 F12 或点红色「急停」按钮，
   立即写入 logs/auto_play/emergency_stop.flag 并 taskkill /F /T 彻底终止整个 Bot 进程树！
   控制台保持开启，随时可点「开始对战」重来。
"""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import threading
import time
from typing import Any, Dict, List, Optional
import webbrowser

from PIL import Image

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE))

import window_capture  # noqa: E402
import state_reader  # noqa: E402
import mouse_driver  # noqa: E402
import gamepad_driver  # noqa: E402
import live_bridge  # noqa: E402

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

LOGS = ROOT / "logs" / "auto_play"
COLLECT_DIR = ROOT / "logs" / "collect"
TRACKER_OUT_FILE = COLLECT_DIR / "frida_battle.jsonl"
TRACKER_LOG_FILE = LOGS / "battle_tracker.log"
CONFIG_FILE = LOGS / "companion_config.json"
TASK_FILE = LOGS / "companion_task.json"
RESULT_FILE = LOGS / "companion_result.json"
HEARTBEAT_FILE = LOGS / "companion_heartbeat.json"
BOT_LOG_FILE = LOGS / "live_bot.log"
EMERGENCY_FLAG_FILE = LOGS / "emergency_stop.flag"
UI_HTML_FILE = HERE / "console_ui.html"
UI_PORT = 18765
VK_F12 = 0x7B


def load_companion_config() -> Dict[str, Any]:
    if not CONFIG_FILE.exists():
        return {"gamePid": 0}
    try:
        data = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return data
    except Exception:
        pass
    return {"gamePid": 0}


def save_companion_config(cfg: Dict[str, Any]) -> None:
    try:
        write_json(CONFIG_FILE, cfg)
    except Exception:
        pass


def write_json(path: Path, data: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def load_deck_catalog() -> List[Dict[str, Any]]:
    """与 Node 的 loadDecks() 保持完全一致的下标顺序。"""
    try:
        out = subprocess.check_output(
            [
                "node",
                "-e",
                "import { loadDecks } from './src/knowledge/decks.js';"
                "const lib = loadDecks();"
                "console.log(JSON.stringify(lib.decks.map((d, i) => ({ index: i, name: d.name || ('Deck #' + i) }))));",
            ],
            cwd=str(ROOT),
            stderr=subprocess.DEVNULL,
            timeout=6,
            encoding="utf-8",
        )
        return json.loads(out.strip())
    except Exception:
        # 兜底直接扫目录
        decks_dir = ROOT / "data" / "decks"
        items: List[Dict[str, Any]] = []
        if decks_dir.exists():
            idx = 0
            for p in sorted(decks_dir.glob("*.json")):
                if p.name.startswith("_"):
                    continue
                try:
                    raw = json.loads(p.read_text(encoding="utf-8"))
                    items.append({"index": idx, "name": raw.get("name") or p.stem})
                    idx += 1
                except Exception:
                    pass
        return items or [{"index": 156, "name": "拉拉土4"}]


def kill_process_tree(pid: int) -> None:
    """Windows 下强杀整棵进程树（Node + live_bridge.py 子进程瞬间全清，绝不残留鼠标控制）。"""
    if pid <= 0:
        return
    try:
        subprocess.run(
            ["taskkill", "/F", "/T", "/PID", str(pid)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=4,
            check=False,
        )
    except Exception:
        pass


def parse_log_snapshot(lines: List[str]) -> Dict[str, str]:
    snap = {"me": "-", "op": "-", "board": "", "hand": "", "emblem": "", "lastAction": "", "source": "log", "rendered": ""}
    for ln in reversed(lines):
        if not snap["lastAction"] and (">> [AUTO] 执行动作:" in ln or "[MULLIGAN]" in ln):
            snap["lastAction"] = ln.split(":", 1)[-1].strip() if ":" in ln else ln.strip()
        if not snap["emblem"] and ln.startswith("纹章:"):
            snap["emblem"] = ln.strip()
        if not snap["board"] and ln.startswith("战场:"):
            snap["board"] = ln.strip()
        if snap["op"] == "-" and ln.startswith("敌方 HP="):
            snap["op"] = ln.replace("敌方 ", "").strip()
        if snap["me"] == "-" and "我方 HP=" in ln:
            snap["me"] = ln.strip()
        if snap["lastAction"] and snap["emblem"] and snap["board"] and snap["me"] != "-" and snap["op"] != "-":
            break
    return snap


def read_latest_tracker_record(max_age_sec: float = 0.0) -> Optional[Dict[str, Any]]:
    """读取 battle_tracker.py 输出的最新一条 JSONL 记录。"""
    if not COLLECT_DIR.exists():
        return None
    files = sorted(COLLECT_DIR.glob("frida_battle*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True)
    for fpath in files:
        try:
            with fpath.open("rb") as fh:
                fh.seek(0, 2)
                sz = fh.tell()
                if sz <= 0:
                    continue
                fh.seek(max(0, sz - 32768))
                chunk = fh.read().decode("utf-8", errors="ignore")
            for ln in reversed(chunk.splitlines()):
                s = ln.strip()
                if not s:
                    continue
                rec = json.loads(s)
                st = rec.get("state") or {}
                ts_v = float(st.get("ts") or 0.0)
                if max_age_sec > 0 and ts_v > 0 and (time.time() - ts_v) > max_age_sec:
                    return None
                if isinstance(st.get("players"), list) and len(st["players"]) >= 2:
                    return rec
                break
        except Exception:
            continue
    return None


def _fmt_tracker_field(cards: List[Dict[str, Any]]) -> str:
    if not cards:
        return "无"
    parts = []
    for i, c in enumerate(cards):
        name = c.get("name") or f"#{c.get('card_id') or '?'}"
        stat = f"({c.get('atk', 0)}/{c.get('life', 0)})"
        tags = []
        if c.get("is_evolved"):
            tags.append("进")
        if c.get("has_guard"):
            tags.append("守")
        if c.get("has_drain"):
            tags.append("吸")
        if c.get("has_killer"):
            tags.append("杀")
        if c.get("has_sneak"):
            tags.append("潜")
        if c.get("has_last_word"):
            tags.append("谢")
        if c.get("stack"):
            tags.append(f"蓄{c['stack']}")
        if c.get("countdown"):
            tags.append(f"倒{c['countdown']}")
        tag_s = f"[{','.join(tags)}]" if tags else ""
        parts.append(f"[{i}]{name}{stat}{tag_s}")
    return " ".join(parts)


def _fmt_tracker_crests(p: Dict[str, Any]) -> str:
    items = (p.get("crests") or []) + (p.get("extra_crests") or [])
    if not items:
        return "无"
    out = []
    for c in items:
        name = c.get("name") or f"#{c.get('card_id') or '?'}"
        cd = c.get("countdown")
        out.append(f"{name}({cd})" if cd is not None else str(name))
    return ", ".join(out)


def build_snapshot(bot_lines: List[str]) -> Dict[str, Any]:
    """优先使用 battle_tracker 脚本采集的内存状态构建场面快照，未进入对局时回退日志。"""
    log_snap = parse_log_snapshot(bot_lines)
    rec = read_latest_tracker_record(max_age_sec=0.0)
    if not rec:
        return log_snap
    st = rec["state"]
    players = st["players"]
    me_p, op_p = players[0], players[1]
    turn_no = int(st.get("turn_no") or rec.get("turn") or 0)
    side_s = "我方回合" if st.get("is_ally_turn") else "对方回合"
    me_first = "先手" if me_p.get("is_first_side") else "后手"
    op_first = "先手" if op_p.get("is_first_side") else "后手"
    me_str = (
        f"T{turn_no} {side_s} | {me_first} HP={me_p.get('life', 0)}/{me_p.get('max_life', 20)} "
        f"PP={me_p.get('pp', 0)}/{me_p.get('max_pp', 0)} "
        f"EP={me_p.get('ep', 0)} SEP={me_p.get('sep', 0)} "
        f"手/库/墓={len(me_p.get('hand') or [])}/{me_p.get('deck_count', 0)}/{me_p.get('cemetery', 0)}"
    )
    op_str = (
        f"{op_first} HP={op_p.get('life', 0)}/{op_p.get('max_life', 20)} "
        f"PP={op_p.get('pp', 0)}/{op_p.get('max_pp', 0)} "
        f"EP={op_p.get('ep', 0)} SEP={op_p.get('sep', 0)} "
        f"手/库/墓={len(op_p.get('hand') or [])}/{op_p.get('deck_count', 0)}/{op_p.get('cemetery', 0)}"
    )
    hand_parts = []
    for i, c in enumerate(me_p.get("hand") or []):
        name = c.get("name") or f"#{c.get('card_id') or '?'}"
        hand_parts.append(f"[{i}]{c.get('cost', 0)}费 {name}")
    hand_str = " | ".join(hand_parts) if hand_parts else "无"
    board_str = f"我方: {_fmt_tracker_field(me_p.get('field') or [])}  ||  敌方: {_fmt_tracker_field(op_p.get('field') or [])}"
    me_crest = _fmt_tracker_crests(me_p)
    op_crest = _fmt_tracker_crests(op_p)
    emblem_str = f"我方=[{me_crest}] | 敌方=[{op_crest}]"
    rendered = str(rec.get("rendered") or "").strip()
    if me_crest != "无" or op_crest != "无":
        rendered = (rendered + f"\n纹章: {emblem_str}").strip()
    return {
        "me": me_str,
        "op": op_str,
        "board": board_str,
        "hand": hand_str,
        "emblem": emblem_str,
        "lastAction": log_snap.get("lastAction") or "",
        "source": "tracker",
        "turn": turn_no,
        "seq": int(rec.get("seq") or 0),
        "ts": float(st.get("ts") or 0.0),
        "rendered": rendered,
    }


def read_tail_lines(path: Path, max_lines: int = 180) -> List[str]:
    if not path.exists():
        return []
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
        lines = text.splitlines()
        return lines[-max_lines:]
    except Exception:
        return []


def launch_ui_window(url: str) -> None:
    """优先使用 Edge/Chrome --app 模式弹出独立紧凑控制台小窗，找不到则回退系统浏览器。"""
    candidates = [
        shutil.which("msedge"),
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        shutil.which("chrome"),
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    ]
    for exe in candidates:
        if exe and Path(exe).exists():
            try:
                subprocess.Popen(
                    [exe, f"--app={url}", "--window-size=490,820"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                return
            except Exception:
                pass
    try:
        webbrowser.open(url)
    except Exception:
        pass


class CompanionController:
    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.host: Optional[live_bridge.LiveBridgeHost] = None
        self.bot_proc: Optional[subprocess.Popen] = None
        self.bot_log_fp = None
        self.tracker_proc: Optional[subprocess.Popen] = None
        self.tracker_log_fp = None
        cfg = load_companion_config()
        try:
            self.game_pid: int = max(0, int(cfg.get("gamePid") or 0))
        except Exception:
            self.game_pid = 0
        self.emergency_stopped: bool = False
        self.decks_cache: List[Dict[str, Any]] = load_deck_catalog()
        self.watched_files = [
            HERE / "window_capture.py",
            HERE / "state_reader.py",
            HERE / "mouse_driver.py",
            HERE / "gamepad_driver.py",
            HERE / "live_bridge.py",
        ]
        self.last_mtimes = self._snapshot_mtimes()
        # 启动时清除上次残留急停标记
        self._clear_emergency_flag()

    def _snapshot_mtimes(self) -> Dict[Path, float]:
        return {p: (p.stat().st_mtime if p.exists() else 0.0) for p in self.watched_files}

    def _set_emergency_flag(self, reason: str = "F12") -> None:
        try:
            LOGS.mkdir(parents=True, exist_ok=True)
            EMERGENCY_FLAG_FILE.write_text(f"{reason}@{int(time.time() * 1000)}\n", encoding="utf-8")
        except Exception:
            pass

    def _clear_emergency_flag(self) -> None:
        try:
            if EMERGENCY_FLAG_FILE.exists():
                EMERGENCY_FLAG_FILE.unlink()
        except Exception:
            pass

    def is_bot_running(self) -> bool:
        with self.lock:
            return bool(self.bot_proc is not None and self.bot_proc.poll() is None)

    def ensure_host(self, backend: str = "mouse", title: Optional[str] = None) -> live_bridge.LiveBridgeHost:
        with self.lock:
            cur_mtimes = self._snapshot_mtimes()
            if cur_mtimes != self.last_mtimes:
                print("[RELOAD] 检测到 live_host 模块更新，自动热重载...")
                if self.host is not None:
                    self.host.close()
                    self.host = None
                importlib.reload(window_capture)
                importlib.reload(state_reader)
                importlib.reload(mouse_driver)
                importlib.reload(gamepad_driver)
                importlib.reload(live_bridge)
                self.last_mtimes = cur_mtimes
            if self.host is None or self.host.backend != backend:
                if self.host is not None:
                    self.host.close()
                self.host = live_bridge.LiveBridgeHost(title_keyword=title, dry_input=False, backend=backend)
            return self.host

    def start_bot(self, deck_index: int = 156, mode: str = "auto", backend: str = "mouse", max_games: int = 1) -> Dict[str, Any]:
        with self.lock:
            self.stop_bot(mark_emergency=False)
            self._clear_emergency_flag()
            self.emergency_stopped = False
            cmd = [
                "node",
                str(HERE / "run_live_bot.mjs"),
                "--deck-index", str(int(deck_index)),
                "--mode", str(mode or "auto"),
                "--backend", str(backend or "mouse"),
            ]
            if int(max_games) > 0:
                cmd += ["--max-games", str(int(max_games))]
            LOGS.mkdir(parents=True, exist_ok=True)
            self.bot_log_fp = open(BOT_LOG_FILE, "a", encoding="utf-8")
            self.bot_proc = subprocess.Popen(
                cmd,
                cwd=str(ROOT),
                stdout=self.bot_log_fp,
                stderr=subprocess.STDOUT,
            )
            pid = self.bot_proc.pid
            print(f"[START] Bot 已启动 pid={pid} deck={deck_index} mode={mode} maxGames={max_games}")
            return {"ok": True, "pid": pid, "logFile": str(BOT_LOG_FILE)}

    def stop_bot(self, mark_emergency: bool = True, reason: str = "MANUAL") -> Dict[str, Any]:
        with self.lock:
            if mark_emergency:
                self._set_emergency_flag(reason)
                self.emergency_stopped = True
            killed_pid = None
            if self.bot_proc is not None:
                pid = self.bot_proc.pid
                if self.bot_proc.poll() is None:
                    killed_pid = pid
                    kill_process_tree(pid)
                    try:
                        self.bot_proc.wait(timeout=2)
                    except Exception:
                        pass
                self.bot_proc = None
            if self.bot_log_fp is not None:
                try:
                    if mark_emergency:
                        self.bot_log_fp.write(f"\n[F12/STOP] 已触发紧急停止 ({reason})，进程树已终止。\n")
                        self.bot_log_fp.flush()
                    self.bot_log_fp.close()
                except Exception:
                    pass
                self.bot_log_fp = None
            elif mark_emergency:
                try:
                    with open(BOT_LOG_FILE, "a", encoding="utf-8") as fp:
                        fp.write(f"\n[F12/STOP] 已触发紧急停止 ({reason})。\n")
                except Exception:
                    pass
            if killed_pid:
                print(f"[STOP] 已强杀 Bot 进程树 pid={killed_pid} ({reason})")
                return {"ok": True, "note": f"bot_killed_tree_{killed_pid}"}
            return {"ok": True, "note": "bot_not_running"}

    def clear_log(self) -> Dict[str, Any]:
        with self.lock:
            try:
                BOT_LOG_FILE.write_text("", encoding="utf-8")
            except Exception:
                pass
            return {"ok": True}

    def is_tracker_running(self) -> bool:
        with self.lock:
            return bool(self.tracker_proc is not None and self.tracker_proc.poll() is None)

    def start_tracker(self, game_pid: Optional[int] = None) -> Dict[str, Any]:
        with self.lock:
            self.stop_tracker()
            if game_pid is not None:
                self.game_pid = max(0, int(game_pid))
                cfg = load_companion_config()
                cfg["gamePid"] = self.game_pid
                save_companion_config(cfg)

            LOGS.mkdir(parents=True, exist_ok=True)
            COLLECT_DIR.mkdir(parents=True, exist_ok=True)
            cmd = [
                sys.executable,
                str(HERE / "battle_tracker.py"),
                "--out", str(TRACKER_OUT_FILE),
                "--split-matches",
                "--interval", "0.06",
                "--no-debounce",
                "--quiet",
            ]
            if self.game_pid > 0:
                cmd += ["--pid", str(self.game_pid)]
            env = os.environ.copy()
            env["PYTHONUNBUFFERED"] = "1"
            self.tracker_log_fp = open(TRACKER_LOG_FILE, "w", encoding="utf-8")
            self.tracker_proc = subprocess.Popen(
                cmd,
                cwd=str(ROOT),
                stdout=self.tracker_log_fp,
                stderr=subprocess.STDOUT,
                env=env,
            )
            tpid = self.tracker_proc.pid
            target_desc = str(self.game_pid) if self.game_pid > 0 else "自动识别"
            print(f"[TRACKER] battle_tracker 已启动 proc_pid={tpid} target_game_pid={target_desc}")
            return {"ok": True, "trackerPid": tpid, "gamePid": self.game_pid}

    def stop_tracker(self) -> Dict[str, Any]:
        with self.lock:
            killed_pid = None
            if self.tracker_proc is not None:
                pid = self.tracker_proc.pid
                if self.tracker_proc.poll() is None:
                    killed_pid = pid
                    kill_process_tree(pid)
                    try:
                        self.tracker_proc.wait(timeout=2)
                    except Exception:
                        pass
                self.tracker_proc = None
            if self.tracker_log_fp is not None:
                try:
                    self.tracker_log_fp.close()
                except Exception:
                    pass
                self.tracker_log_fp = None
            return {"ok": True, "killedPid": killed_pid}

    def get_tracker_status(self) -> Dict[str, Any]:
        with self.lock:
            running = self.is_tracker_running()
            tpid = self.tracker_proc.pid if (running and self.tracker_proc is not None) else None
            rc = None if running else (self.tracker_proc.poll() if self.tracker_proc is not None else None)
            gpid = self.game_pid
        tlines = read_tail_lines(TRACKER_LOG_FILE, max_lines=12)
        status_line = ""
        for ln in reversed(tlines):
            s = ln.strip()
            if s:
                status_line = s
                break
        if not status_line:
            status_line = "正在连接..." if running else "未运行"
        return {
            "running": running,
            "pid": tpid,
            "exitCode": rc,
            "gamePid": gpid,
            "statusLine": status_line,
            "logTail": tlines[-6:],
        }

    def get_status(self) -> Dict[str, Any]:
        with self.lock:
            running = self.is_bot_running()
            pid = self.bot_proc.pid if (running and self.bot_proc is not None) else None
            emerg = self.emergency_stopped
        gw = None
        try:
            w = window_capture.find_svwb_window()
            if w is not None:
                gw = {"hwnd": w.hwnd, "w": w.client_width, "h": w.client_height, "title": w.title}
        except Exception:
            pass
        lines = read_tail_lines(BOT_LOG_FILE, max_lines=160)
        return {
            "ok": True,
            "botRunning": running,
            "botPid": pid,
            "emergencyStopped": emerg,
            "gameWindow": gw,
            "tracker": self.get_tracker_status(),
            "snapshot": build_snapshot(lines),
            "logLines": lines,
        }

    def shutdown(self) -> None:
        self.stop_bot(mark_emergency=False)
        self.stop_tracker()
        with self.lock:
            if self.host is not None:
                self.host.close()
                self.host = None


def start_f12_watcher(ctrl: CompanionController, stop_evt: threading.Event) -> threading.Thread:
    """独立 25ms 高频热键守护线程：无论焦点在哪个窗口，短按 F12 100% 瞬间急停并强杀 Bot 进程树。"""
    # 清空启动前可能残留的按键历史位
    window_capture.user32.GetAsyncKeyState(VK_F12)

    def _loop() -> None:
        last_fire = 0.0
        while not stop_evt.is_set():
            try:
                st = window_capture.user32.GetAsyncKeyState(VK_F12)
                if st & 0x8001:
                    now = time.time()
                    if now - last_fire >= 0.45:
                        last_fire = now
                        print("\n[F12] 全局急停热键触发！立即强杀 Bot 进程树（控制台保持开启）...")
                        ctrl.stop_bot(mark_emergency=True, reason="F12")
            except Exception:
                pass
            time.sleep(0.025)

    t = threading.Thread(target=_loop, name="F12Watcher", daemon=True)
    t.start()
    return t


def start_http_server(ctrl: CompanionController) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def _send_json(self, obj: Dict[str, Any], code: int = 200) -> None:
            body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _read_json(self) -> Dict[str, Any]:
            n = int(self.headers.get("Content-Length") or 0)
            if n <= 0:
                return {}
            try:
                return json.loads(self.rfile.read(n).decode("utf-8"))
            except Exception:
                return {}

        def do_GET(self) -> None:
            if self.path == "/" or self.path.startswith("/?"):
                html = UI_HTML_FILE.read_bytes() if UI_HTML_FILE.exists() else b"<h1>console_ui.html missing</h1>"
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(html)))
                self.end_headers()
                self.wfile.write(html)
            elif self.path == "/api/status":
                self._send_json(ctrl.get_status())
            elif self.path == "/api/decks":
                self._send_json({"ok": True, "decks": ctrl.decks_cache})
            else:
                self._send_json({"ok": False, "error": "not_found"}, code=404)

        def do_POST(self) -> None:
            payload = self._read_json()
            if self.path == "/api/start":
                res = ctrl.start_bot(
                    deck_index=int(payload.get("deckIndex", 156)),
                    mode=str(payload.get("mode", "auto")),
                    backend=str(payload.get("backend", "mouse")),
                    max_games=int(payload.get("maxGames", 1)),
                )
                self._send_json(res)
            elif self.path == "/api/stop":
                res = ctrl.stop_bot(mark_emergency=True, reason="UI_STOP")
                self._send_json(res)
            elif self.path == "/api/restart":
                ctrl.clear_log()
                res = ctrl.start_bot(
                    deck_index=int(payload.get("deckIndex", 156)),
                    mode=str(payload.get("mode", "auto")),
                    backend=str(payload.get("backend", "mouse")),
                    max_games=int(payload.get("maxGames", 1)),
                )
                self._send_json(res)
            elif self.path == "/api/clear_log":
                self._send_json(ctrl.clear_log())
            elif self.path == "/api/tracker/restart":
                raw_pid = str(payload.get("gamePid") or "").strip()
                try:
                    gpid = int(raw_pid) if raw_pid else 0
                except ValueError:
                    self._send_json({"ok": False, "error": "invalid_pid"}, code=400)
                    return
                self._send_json(ctrl.start_tracker(game_pid=max(0, gpid)))
            elif self.path == "/api/tracker/stop":
                self._send_json(ctrl.stop_tracker())
            else:
                self._send_json({"ok": False, "error": "not_found"}, code=404)

    class CompanionHTTPServer(ThreadingHTTPServer):
        allow_reuse_address = False

    server = CompanionHTTPServer(("127.0.0.1", UI_PORT), Handler)
    threading.Thread(target=server.serve_forever, name="ConsoleHTTP", daemon=True).start()
    return server


def _kill_other_companions() -> None:
    """清理之前遗留的旧版 desktop_companion.py 实例，避免 18765 端口被旧进程抢占。"""
    if sys.platform != "win32":
        return
    cur_pid = os.getpid()
    ps_cmd = (
        "Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | "
        f"Where-Object {{ $_.ProcessId -ne {cur_pid} -and $_.CommandLine -like '*desktop_companion.py*' }} | "
        "Select-Object -ExpandProperty ProcessId"
    )
    try:
        out = subprocess.check_output(
            ["powershell", "-NoProfile", "-Command", ps_cmd],
            stderr=subprocess.DEVNULL,
            timeout=4,
            encoding="utf-8",
        )
        for ln in out.splitlines():
            s = ln.strip()
            if s.isdigit():
                old_pid = int(s)
                if old_pid > 0 and old_pid != cur_pid:
                    print(f"[INIT] 清理旧版桌面伴侣实例 pid={old_pid}")
                    kill_process_tree(old_pid)
        time.sleep(0.25)
    except Exception:
        pass


def main() -> None:
    LOGS.mkdir(parents=True, exist_ok=True)
    _kill_other_companions()
    ctrl = CompanionController()
    stop_evt = threading.Event()
    start_f12_watcher(ctrl, stop_evt)
    if os.environ.get("CARDBOT_NO_TRACKER") != "1":
        ctrl.start_tracker()

    server: Optional[ThreadingHTTPServer] = None
    url = f"http://127.0.0.1:{UI_PORT}"
    try:
        server = start_http_server(ctrl)
    except OSError as exc:
        print(f"[WARN] 本地控制台端口 {UI_PORT} 启动失败 ({exc})，将继续以纯文件联调模式运行。")

    print("================================================================")
    print("  SVWB 桌面控制台 & 联调伴侣已启动")
    print(f"  图形控制台地址: {url}")
    print("  全局热键 F12 : 随时强杀 Bot 进程树（控制台保持运行，可随时重开）")
    print("  联调任务通道 : logs/auto_play/companion_task.json")
    print("================================================================")

    if server is not None and os.environ.get("CARDBOT_NO_UI") != "1":
        launch_ui_window(url)

    # 启动时记录已有 task id，防止一双击启动就自动误跑上次遗留任务
    last_id = None
    if TASK_FILE.exists():
        try:
            old_task = json.loads(TASK_FILE.read_text(encoding="utf-8").strip() or "{}")
            if isinstance(old_task, dict) and old_task.get("id"):
                last_id = str(old_task["id"])
        except Exception:
            pass

    last_hb = 0.0
    try:
        while True:
            now = time.time()
            if now - last_hb >= 1.5:
                last_hb = now
                write_json(HEARTBEAT_FILE, {
                    "alive": True,
                    "ts": int(now * 1000),
                    "botRunning": ctrl.is_bot_running(),
                    "emergencyStopped": ctrl.emergency_stopped,
                    "uiUrl": url,
                })

            if TASK_FILE.exists():
                try:
                    raw = TASK_FILE.read_text(encoding="utf-8").strip()
                    task = json.loads(raw) if raw else None
                except Exception:
                    task = None

                if isinstance(task, dict) and task.get("id") and str(task.get("id")) != last_id:
                    tid = str(task["id"])
                    op = str(task.get("op") or "")
                    last_id = tid
                    print(f"\n[TASK {tid}] op={op} | payload={json.dumps(task, ensure_ascii=False)}")
                    res: Dict[str, Any] = {"id": tid, "op": op, "ts": int(time.time() * 1000)}
                    try:
                        if op == "list_windows":
                            wins = window_capture.list_visible_windows()
                            res["ok"] = True
                            res["windows"] = [
                                {"hwnd": w.hwnd, "w": w.client_width, "h": w.client_height, "title": w.title}
                                for w in wins
                            ]
                        elif op == "capture":
                            h = ctrl.ensure_host(backend=str(task.get("backend") or "mouse"), title=task.get("title"))
                            if task.get("focus", True):
                                h._ensure_game_focus()
                            arr = h._grab_rgb()
                            Image.fromarray(arr).save(LOGS / "live_raw.png")
                            st = h.read_state()
                            h.reader.read_frame(arr, scan_board=True, save_debug_path=LOGS / "live_debug.png")
                            res["ok"] = True
                            res["state"] = st
                            res["rawImage"] = str(LOGS / "live_raw.png")
                            res["debugImage"] = str(LOGS / "live_debug.png")
                        elif op == "action":
                            ctrl._clear_emergency_flag()
                            h = ctrl.ensure_host(backend=str(task.get("backend") or "mouse"), title=task.get("title"))
                            h._ensure_game_focus()
                            Image.fromarray(h._grab_rgb()).save(LOGS / "action_before.png")
                            before = h.read_state()
                            act_res = h.do_action(task.get("action") or {})
                            time.sleep(float(task.get("waitSec", 0.6)))
                            Image.fromarray(h._grab_rgb()).save(LOGS / "action_after.png")
                            after = h.read_state()
                            res["ok"] = bool(act_res.get("ok"))
                            res["actionResult"] = act_res
                            res["before"] = before
                            res["after"] = after
                        elif op == "start_bot":
                            res.update(
                                ctrl.start_bot(
                                    deck_index=int(task.get("deckIndex", 153)),
                                    mode=str(task.get("mode", "auto")),
                                    backend=str(task.get("backend", "mouse")),
                                    max_games=int(task.get("maxGames", 0)),
                                )
                            )
                        elif op == "stop_bot":
                            res.update(ctrl.stop_bot(mark_emergency=True, reason="TASK_STOP"))
                        else:
                            res["ok"] = False
                            res["note"] = f"rejected_non_whitelist_op:{op}"
                    except Exception as exc:
                        res["ok"] = False
                        res["error"] = str(exc)

                    write_json(RESULT_FILE, res)
                    print(f"[DONE {tid}] ok={res.get('ok')} note={res.get('actionResult', {}).get('note') or res.get('note') or res.get('error', '')}")

            time.sleep(0.25)
    except KeyboardInterrupt:
        print("\n[EXIT] 收到 Ctrl+C，正在安全关闭...")
    finally:
        stop_evt.set()
        if server is not None:
            server.shutdown()
        ctrl.shutdown()
        write_json(HEARTBEAT_FILE, {"alive": False, "ts": int(time.time() * 1000), "botRunning": False})


if __name__ == "__main__":
    main()
