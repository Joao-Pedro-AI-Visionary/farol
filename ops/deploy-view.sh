#!/bin/sh
# Deploy the PUBLIC READ-ONLY view of the Farol control room, as its own Sprite
# service, without touching the private `http` service or the two automations.
# Run from this repository on a machine with flyctl logged in.
#
#   1. refuses a dirty tree; ships `git archive HEAD` into its OWN release dir,
#      /home/sprite/farol-view-releases/<rev>, linked at /home/sprite/farol-view
#      (the private room and the automations run from /home/sprite/farol, which
#      this script never changes);
#   2. runs the whole test suite on the Sprite's Node inside that release;
#   3. registers the `view` service: `sprite-launch.sh view`, FAROL_READONLY=on,
#      port 8081, reading the same data directory (it never writes the
#      simulator state and has no action route: any method but GET is a 404);
#   4. makes only the `view` service public (--public-service view); the
#      Sprite's own URL (the `http` service) stays private (url-auth sprite);
#   5. verifies from outside, without sign-in: GET / -> 200, POST /break -> 404,
#      and the private URL still refuses anonymous access.
#
# Source: https://docs.fly.io/sprites/concepts/services.md (per-service URLs,
# SERVICE--SPRITE--default--ORG.sprites.app, --public-service), read 2026-12-26.
set -eu

FLY="${FLY:-$HOME/workspace/tools/flyctl/flyctl}"
SPRITE="${SPRITE:-farol}"
PORT=8081

cd "$(git rev-parse --show-toplevel)"
[ -f .sprite ] || { echo "no .sprite here: run 'fly sprites use $SPRITE' first" >&2; exit 1; }
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "refusing: uncommitted changes; only committed code is deployed" >&2
  exit 1
fi
REV=$(git rev-parse --short=12 HEAD)
sx() { "$FLY" sprites exec -s "$SPRITE" --no-stdin --no-port-forward -- "$@"; }

echo "== 1. ship view release $REV"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
git archive --format=tar.gz -o "$TMP/farol.tgz" HEAD
"$FLY" sprites exec -s "$SPRITE" --stdin --no-port-forward -- sh -c "cat > /tmp/farol-view-$REV.tgz" < "$TMP/farol.tgz"
sx sh -c "set -e
d=/home/sprite/farol-view-releases/$REV
rm -rf \"\$d\"; mkdir -p \"\$d\"
tar -xzf /tmp/farol-view-$REV.tgz -C \"\$d\"; rm -f /tmp/farol-view-$REV.tgz
echo $REV > \"\$d/REVISION\"
ln -sfn \"\$d\" /home/sprite/farol-view.next && mv -T /home/sprite/farol-view.next /home/sprite/farol-view
ls -1dt /home/sprite/farol-view-releases/* | tail -n +4 | xargs -r rm -rf
echo \"/home/sprite/farol-view -> \$(readlink /home/sprite/farol-view); private room still at \$(readlink /home/sprite/farol)\""

echo "== 2. test suite inside the view release"
sx sh -c "set -e
. /home/sprite/farol.env
cd /home/sprite/farol-view
\"\$NODE_BIN\" --test --test-reporter=tap 'test/**/*.test.ts' > /tmp/farol-view-tests.tap 2>&1 || { grep -E '^not ok|^# ' /tmp/farol-view-tests.tap | tail -n 40; exit 1; }
grep -E '^# (tests|pass|fail)' /tmp/farol-view-tests.tap"

echo "== 3. view service"
"$FLY" sprites services register -s "$SPRITE" view --port "$PORT" --restart always \
  --description "Farol control room, public read-only view (no action routes)" \
  -- /home/sprite/farol-view/ops/sprite-launch.sh view
"$FLY" sprites services restart -s "$SPRITE" view

echo "== 4. only the view is public"
"$FLY" sprites config update -s "$SPRITE" --url-auth sprite --public-service view >/dev/null
"$FLY" sprites config -s "$SPRITE" | grep -E '^(url-auth|private-access):'

echo "== 5. verify from outside, without sign-in"
ok=0
for i in 1 2 3 4 5 6 7 8 9 10; do
  if sx sh -c "curl -fsS -m 5 http://127.0.0.1:$PORT/healthz" 2>/dev/null; then ok=1; break; fi
  sleep 2
done
[ "$ok" = 1 ] || { echo "view did not answer on 127.0.0.1:$PORT" >&2; "$FLY" sprites services logs -s "$SPRITE" --no-tail view 2>&1 | tail -n 30; exit 1; }
echo
ORG=$(sed -n 's/.*"organization": *"\([^"]*\)".*/\1/p' .sprite)
VIEW="https://view--$SPRITE--default--$ORG.sprites.app"
PRIV=$("$FLY" sprites url -s "$SPRITE" 2>/dev/null | grep -Eo 'https://[^ ]+' | head -n 1)
code() { curl -s -o /dev/null -m 60 -w '%{http_code}' "$@"; }
c=$(code "$VIEW/"); echo "anonymous GET  $VIEW/ -> $c"
[ "$c" = 200 ] || { echo "refusing to finish: the public view answered $c" >&2; exit 1; }
c=$(code -X POST -d mode=scoring "$VIEW/break"); echo "anonymous POST $VIEW/break -> $c"
[ "$c" = 404 ] || { echo "refusing to finish: POST /break on the view answered $c, not 404" >&2; exit 1; }
c=$(code -H accept:application/json "$PRIV/api/runs"); echo "anonymous GET  $PRIV/api/runs -> $c (private room)"
case "$c" in 401|302|403) ;; *) echo "refusing to finish: the private URL answered $c without sign-in" >&2; exit 1 ;; esac
echo "view deployed $REV at $VIEW"
