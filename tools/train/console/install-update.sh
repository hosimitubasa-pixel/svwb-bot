#!/usr/bin/env bash
# Run in ~/cardbot with the console idle. Does not replace the engine or data.
set -euo pipefail
cd "$HOME/cardbot"
umask 077
if [[ $(loginctl show-user "$USER" -p Linger --value) != yes ]]; then
  loginctl enable-linger "$USER" || sudo loginctl enable-linger "$USER"
fi
test "$(loginctl show-user "$USER" -p Linger --value)" = yes
if systemctl --user is-active --quiet cardbot-console; then
  curl -fsS -H "Authorization: Bearer $(cat .console-token)" http://127.0.0.1:8787/status |
    .venv/bin/python -c 'import json,sys; assert not json.load(sys.stdin).get("activeDeck"),"console busy"'
fi
mkdir -p "$HOME/.config/systemd/user"
cp tools/train/console/cardbot-console.service "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable cardbot-console
systemctl --user restart cardbot-console
for attempt in {1..30}; do
  if curl -fsS -H "Authorization: Bearer $(cat .console-token)" http://127.0.0.1:8787/status 2>/dev/null |
    .venv/bin/python -c 'import json,sys; d=sys.stdin.read();sys.exit(0 if d and "cycle" in json.loads(d) else 1)';then
      loginctl show-user "$USER" -p Linger
      systemd-run --user --collect --unit=cardbot-accept --working-directory="$PWD" "$PWD/.venv/bin/python" -u tools/train/gcp-accept.py
      exit 0
  fi
  sleep 1
done
exit 1
