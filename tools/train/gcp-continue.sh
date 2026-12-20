#!/usr/bin/env bash
# Use only for the checked elite18-93-261218 round-1 handoff.
set -euo pipefail
cd "$HOME/cardbot"
umask 077
api() { curl -fsS --max-time 20 -H "Authorization: Bearer $(cat .console-token)" "http://127.0.0.1:8787/$1" "${@:2}"; }
uri='gs://cardbot-store-488731797705/elite18-93-261218/round-1/lalaevidence-f823e4bd3858'
systemctl --user start cardbot-console
sleep 2
api status | .venv/bin/python -c 'import sys,json;s=json.load(sys.stdin);assert s["snapshot"]=="f823e4bd3858" and not s["busy"] and not s.get("activeDeck")'
dir=$(mktemp -d "$PWD/handoff.XXXXXX")
tar -xf local-parts.tgz -C "$dir"
.venv/bin/python tools/train/gcp-receive.py "$dir"
.venv/bin/python tools/train/gcp-bind.py "$uri"
systemctl --user restart cardbot-console
sleep 3
api status | .venv/bin/python -c 'import sys,json;s=json.load(sys.stdin);assert len(s["choices"])==18 and s["selected"]=="lalaevidence" and set(range(0,1300,100)).issubset(s["remote"]) and not s["busy"];print(s["config"])'
api 'pipeline?deck=lalaevidence' -d "{\"uri\":\"$uri\",\"threads\":28,\"epochs\":85,\"start\":0,\"stop\":17000}"
sleep 6
api status | .venv/bin/python -c 'import json,sys;s=json.load(sys.stdin);print(s["phase"],s["active"],s["error"]);assert s["busy"] and s["job"]=="pipeline" and s["active"]>=1300'
