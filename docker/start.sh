#!/bin/sh
set -e

dump="$HOME/.pm2/dump.pm2"
if [ ! -f "$dump" ]; then
  "${0%/*}/install.sh" --yes --quiet || :
  if [ ! -f "$dump" ]; then
    echo "Zylos installation did not save a PM2 process list. Check the install output before retry." >&2
    exit 1
  fi
  pm2 kill
fi

exec pm2 resurrect --no-daemon
