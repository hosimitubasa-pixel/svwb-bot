@echo off
cd /d "%~dp0"
python -X utf8 -c "import json,urllib.request;assert 'targets' in json.load(urllib.request.urlopen('http://127.0.0.1:8766/status',timeout=3))" 2>nul
if errorlevel 1 (
  start "" pythonw -X utf8 tools/train/console/local.py --open
) else (
  start "" http://127.0.0.1:8766/
)
