#!/bin/sh
# Runs INSIDE the Sprite after ops/deploy.sh unpacked a release into
# /home/sprite/farol. Checks the runtime, prepares the env file and data dir,
# refuses secrets in the env file, and runs the whole test suite on the
# Sprite's own Node before the service is restarted.
set -eu
APP=/home/sprite/farol
ENV_FILE=/home/sprite/farol.env
NODE=$(mise which node 2>/dev/null || command -v node)
"$NODE" -e 'const m=Number(process.versions.node.split(".")[0]); if (m < 24) { console.error("Node >= 24 required, found " + process.version); process.exit(1) } console.log("node " + process.version + " at " + process.execPath)'
mkdir -p /home/sprite/farol-data
[ -f "$ENV_FILE" ] || cp "$APP/ops/farol.env.example" "$ENV_FILE"
tmp=$(mktemp)
grep -v '^NODE_BIN=' "$ENV_FILE" > "$tmp" || true
echo "NODE_BIN=$NODE" >> "$tmp"
mv "$tmp" "$ENV_FILE"
chmod 600 "$ENV_FILE"
if grep -Eq '^[[:space:]]*(export[[:space:]]+)?[A-Z_]*(TOKEN|API_KEY|SECRET|PASSWORD)[A-Z_]*=.+' "$ENV_FILE"; then
  echo "refusing: $ENV_FILE holds a credential; credentials belong in Fly connectors" >&2
  exit 1
fi
cd "$APP"
echo "release $(cat REVISION)"
"$NODE" --test --test-reporter=tap "test/**/*.test.ts" > /tmp/farol-tests.tap 2>&1 || { grep -E '^not ok|^# ' /tmp/farol-tests.tap | tail -n 40; exit 1; }
grep -E '^# (tests|pass|fail)' /tmp/farol-tests.tap
# keep the five newest releases
ls -1dt /home/sprite/farol-releases/* 2>/dev/null | tail -n +6 | xargs -r rm -rf
