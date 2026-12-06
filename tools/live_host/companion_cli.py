# -*- coding: utf-8 -*-
"""通过 logs/auto_play/companion_task.json 与 desktop_companion.py 交互的轻量 CLI。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
import time

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

ROOT = Path(__file__).resolve().parent.parent.parent
LOGS = ROOT / "logs" / "auto_play"
LOGS.mkdir(parents=True, exist_ok=True)
TASK_FILE = LOGS / "companion_task.json"
RESULT_FILE = LOGS / "companion_result.json"


def send_task(payload: dict, timeout_sec: float = 25.0) -> dict:
    tid = f"{payload.get('op', 'task')}_{int(time.time() * 1000)}"
    payload = {"id": tid, **payload}
    TASK_FILE.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        time.sleep(0.3)
        if RESULT_FILE.exists():
            try:
                data = json.loads(RESULT_FILE.read_text(encoding="utf-8"))
                if data.get("id") == tid:
                    return data
            except Exception:
                pass
    return {"id": tid, "ok": False, "error": "timeout"}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("op", choices=["list_windows", "capture", "action", "start_bot", "stop_bot"])
    ap.add_argument("--action-json", type=str, default=None)
    ap.add_argument("--wait", type=float, default=0.6)
    ap.add_argument("--timeout", type=float, default=25.0)
    ap.add_argument("--deck-index", type=int, default=156)
    ap.add_argument("--mode", type=str, default="auto")
    ap.add_argument("--backend", type=str, default="mouse", choices=["mouse", "gamepad"])
    ap.add_argument("--max-games", type=int, default=0)
    ap.add_argument("--title", type=str, default=None)
    args = ap.parse_args()

    payload: dict = {"op": args.op, "backend": args.backend}
    if args.title:
        payload["title"] = args.title
    if args.op == "capture":
        payload["focus"] = True
    elif args.op == "action":
        payload["action"] = json.loads(args.action_json or "{}")
        payload["waitSec"] = args.wait
    elif args.op == "start_bot":
        payload["deckIndex"] = args.deck_index
        payload["mode"] = args.mode
        payload["backend"] = args.backend
        payload["maxGames"] = args.max_games

    res = send_task(payload, timeout_sec=args.timeout)
    print(json.dumps(res, ensure_ascii=False))


if __name__ == "__main__":
    main()
