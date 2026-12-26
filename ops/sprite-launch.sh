#!/bin/sh
# Runs Farol inside the Sprite. Used by the http service (`serve`) and by the
# two scheduled automations (`run --source live --trigger automation`).
# The environment comes from /home/sprite/farol.env, written by ops/deploy.sh;
# it holds no secret (connector gateways attach credentials outside the Sprite).
set -eu
ENV_FILE="${FAROL_ENV_FILE:-/home/sprite/farol.env}"
[ -r "$ENV_FILE" ] || { echo "farol: missing $ENV_FILE (run ops/deploy.sh)" >&2; exit 78; }
set -a
. "$ENV_FILE"
set +a
cd "$(dirname "$0")/.."
exec "${NODE_BIN:?NODE_BIN not set in $ENV_FILE}" src/cli.ts "$@"
