#!/bin/sh
# Deploy Farol to its Fly.io Sprite (Sprites 2). Idempotent: re-run after
# every commit. Run from this repository, on a machine with flyctl logged in;
# the org and Sprite come from the local .sprite file (`fly sprites use farol`,
# never committed). Executed for real on 2026-12-26; see STATUS.md.
#
# What it does, in order:
#   1. refuses a dirty tree (only committed code ships) and shows the spend limit;
#   2. ships `git archive HEAD` into /home/sprite/farol-releases/<rev> and points
#      /home/sprite/farol at it;
#   3. runs ops/sprite-install.sh inside the Sprite: Node check, env file without
#      secrets, the full test suite on the Sprite's own Node;
#   4. registers the control room as the Sprite's `http` service (port 8080);
#   5. keeps the Sprite URL PRIVATE (url-auth sprite). Break-it-now and every
#      other action route must never be public; the public read-only judge view
#      is a separate step (FAROL_READONLY=on on its own service);
#   6. (re)creates the two native automations, America/Sao_Paulo:
#        guard-0730  08:15 daily, guards the 07:30 collection (morning video)
#        guard-1630  17:15 daily, guards the 16:30 collection (afternoon video)
#      each an exec of one LIVE diagnosis run, 20 min timeout (a Render cold
#      start was measured at 212 s to first response, 365 s for the whole run),
#      sleep_if_woken afterwards;
#   7. verifies: service health from inside, the URL refuses anonymous access,
#      automations listed.
#
# Sources (read 2026-12-26): https://docs.fly.io/sprites/concepts/services.md,
# https://docs.fly.io/sprites/concepts/checkpoints.md, `fly sprites ... --help`.
set -eu

FLY="${FLY:-$HOME/workspace/tools/flyctl/flyctl}"
SPRITE="${SPRITE:-farol}"
TZ_SP="America/Sao_Paulo"
LAUNCH=/home/sprite/farol/ops/sprite-launch.sh

cd "$(git rev-parse --show-toplevel)"
[ -f .sprite ] || { echo "no .sprite here: run 'fly sprites use $SPRITE' first" >&2; exit 1; }
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "refusing: uncommitted changes; only committed code is deployed" >&2
  exit 1
fi
REV=$(git rev-parse --short=12 HEAD)
sx() { "$FLY" sprites exec -s "$SPRITE" --no-stdin --no-port-forward -- "$@"; }

echo "== 1. spend limit"
"$FLY" sprites spend-limit -s "$SPRITE"

echo "== 2. ship release $REV"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
git archive --format=tar.gz -o "$TMP/farol.tgz" HEAD
# Streamed over exec stdin so the file belongs to the sprite user
# (`fly sprites file push` writes it as root, mode 0660, unreadable to the app).
"$FLY" sprites exec -s "$SPRITE" --stdin --no-port-forward -- sh -c "cat > /tmp/farol-$REV.tgz" < "$TMP/farol.tgz"
sx sh -c "set -e
d=/home/sprite/farol-releases/$REV
rm -rf \"\$d\"; mkdir -p \"\$d\"
tar -xzf /tmp/farol-$REV.tgz -C \"\$d\"; rm -f /tmp/farol-$REV.tgz
echo $REV > \"\$d/REVISION\"
ln -sfn \"\$d\" /home/sprite/farol.next && mv -T /home/sprite/farol.next /home/sprite/farol
echo \"/home/sprite/farol -> \$(readlink /home/sprite/farol)\""

echo "== 3. install and test inside the Sprite"
sx sh -lc /home/sprite/farol/ops/sprite-install.sh

echo "== 4. control room service"
"$FLY" sprites services register -s "$SPRITE" http --port 8080 --restart always \
  --description "Farol control room (private)" -- "$LAUNCH" serve
"$FLY" sprites services restart -s "$SPRITE" http

echo "== 5. keep the URL private"
"$FLY" sprites config update -s "$SPRITE" --url-auth sprite >/dev/null
"$FLY" sprites config -s "$SPRITE" | grep -E '^(url-auth|private-access):'

echo "== 6. automations"
existing=$("$FLY" sprites automations list -s "$SPRITE" 2>/dev/null || true)
for spec in "guard-0730|15 8 * * *|07:30" "guard-1630|15 17 * * *|16:30"; do
  name=${spec%%|*}; rest=${spec#*|}; cron=${rest%%|*}
  if printf '%s\n' "$existing" | grep -q "$name"; then
    "$FLY" sprites automations delete -s "$SPRITE" --yes "$name" >/dev/null
  fi
  "$FLY" sprites automations create -s "$SPRITE" "$name" \
    --cron "$cron" --timezone "$TZ_SP" --exec --after sleep_if_woken --timeout 20m \
    -- "$LAUNCH" run --source live --trigger automation
done
"$FLY" sprites automations list -s "$SPRITE"

echo "== 7. verify"
ok=0
for i in 1 2 3 4 5 6 7 8 9 10; do
  if sx sh -c 'curl -fsS -m 5 http://127.0.0.1:8080/healthz' 2>/dev/null; then ok=1; break; fi
  sleep 2
done
[ "$ok" = 1 ] || { echo "control room did not answer on 127.0.0.1:8080" >&2; "$FLY" sprites services logs -s "$SPRITE" --no-tail http 2>&1 | tail -n 30; exit 1; }
echo
URL=$("$FLY" sprites url -s "$SPRITE" 2>/dev/null | grep -Eo 'https://[^ ]+' | head -n 1)
# The anonymous probes run from inside the Sprite but go out through the public
# edge, like any visitor (some local egress proxies hold sprites.app POSTs open).
probe() { sx sh -c "curl -s -o /dev/null -m 20 -w '%{http_code}' $1 '$URL$2'"; }
code=$(probe "-H accept:application/json" /api/runs)
echo "anonymous GET  $URL/api/runs -> $code"
case "$code" in 401|302|403) ;; *) echo "refusing to finish: the Sprite URL answered $code without sign-in" >&2; exit 1 ;; esac
code=$(probe "-X POST -d mode=scoring" /break)
echo "anonymous POST $URL/break -> $code"
case "$code" in 401|302|403) ;; *) echo "refusing to finish: break-it-now answered $code without sign-in" >&2; exit 1 ;; esac
echo "deployed $REV"
