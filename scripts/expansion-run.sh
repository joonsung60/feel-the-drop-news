#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
export FTD_SCOUT_DIR="${FTD_SCOUT_DIR:-$HOME/.local/state/ftd-scout}" TZ=Asia/Seoul
mkdir -p "$FTD_SCOUT_DIR"
exec 8>"$FTD_SCOUT_DIR/run.lock"
flock -n 8 || exit 0
py=correspondent/.venv/bin/python
if [[ ${1:-} != --resume ]]; then
  "$py" -B correspondent/expansion/scout.py
  "$py" -B correspondent/expansion/discover.py
  "$py" -B correspondent/expansion/pick.py
fi
node --env-file=bot/.env --env-file=.env.local --import ./worker/node_modules/tsx/dist/loader.mjs scripts/expansion-deliver.ts "$FTD_SCOUT_DIR" --deliver
