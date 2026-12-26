#!/bin/sh
# Farol on a Fly.io Sprite (Sprites 2). STATUS: NOT RUN YET.
# The Fly.io account is blocked on billing, so no Sprite exists. Every command
# below is written from the official docs (read 2026-12-26) and has to be run
# and verified once the account is unblocked:
#   https://docs.fly.io/sprites/sprites-2/automations.md
#   https://docs.fly.io/sprites/concepts/checkpoints.md
#   https://docs.fly.io/sprites/concepts/services.md
#   https://docs.fly.io/sprites/concepts/connectors.md
#   https://docs.fly.io/sprites/sprites-2/spend-limits
#
# Run from a machine with flyctl >= 0.5.34, logged in to the personal org.
# No secret appears in this file: the Horizon admin token lives only in the
# Custom API connector, inside the Fly org.
set -eu

ORG="${ORG:?set ORG to the personal Fly org}"
SPRITE="${SPRITE:-farol}"
REPO="${REPO:?set REPO to the public git URL of this repository}"

# 1. Create the Sprite and cap its spend before anything runs (free-plan trap:
#    passing the $5 converts the org to Developer and bills the whole month).
fly sprites create -o "$ORG" "$SPRITE" --skip-console
fly sprites spend-limit set "$SPRITE" 3

# 2. Code and runtime (the base image is Ubuntu; Node 24 is required for type stripping).
fly sprites exec -o "$ORG" -s "$SPRITE" -- sh -lc "git clone '$REPO' /home/sprite/farol && cd /home/sprite/farol && node --version && npm ci --omit=dev"

# 3. Connectors (Fly dashboard, once): a Custom API connector for the Horizon
#    admin API (base URL https://horizon-api-bzpg.onrender.com, auth "header",
#    prefix "Bearer"), with an access policy allowing only
#    GET /api/pipeline/pending-scores and POST /api/items/*/score;
#    and the managed OpenRouter connector for the scoring model.
#    Then, inside the Sprite, find the gateway URLs:
#      sprite-env connectors find custom_api
#      sprite-env connectors find openrouter
#    and write them, with no secret, to /home/sprite/farol/farol.env:
#      HORIZON_ADMIN_GATEWAY_URL=http://sprite.internal/v1/gateway/<provider>/<connection_id>
#      FAROL_LLM_BASE_URL=http://sprite.internal/v1/gateway/openrouter/<connection_id>/api/v1
#      FAROL_LLM_MODEL=<model id>
#      FAROL_DATA_DIR=/home/sprite/farol-data
#      FAROL_LIVE_WRITES=off   # flip to on only after the first supervised LIVE repair
#      FAROL_SPRITE_CHECKPOINT=on   # sprite-env checkpoint before every repair (required)
#      SPRITE_NAME=farol

# 4. The control room as the Sprite's public http service (port 8080, 0.0.0.0).
fly sprites exec -o "$ORG" -s "$SPRITE" -- sh -lc \
  "sprite-env service register http --port 8080 --protocol http --restart always -- /bin/sh -lc 'cd /home/sprite/farol && set -a && . ./farol.env && set +a && node src/cli.ts serve'"
fly sprites config update -o "$ORG" "$SPRITE" --url-auth public

# 5. The morning wake: a native automation, São Paulo time, 45 min before the
#    07:30 deadline, with a deliberate timeout and sleep-if-woken. 20m because a
#    real cold start of the Render API was measured at 212 s to first response
#    (run live-20261226T170843Z-a4bd: 365 s in total, diagnosis only).
#    Open question to verify on the Sprite: the docs say `sprite-env checkpoints
#    create` returns 409 "through the HTTP exec API". If an exec automation
#    counts as that, the run must be triggered through the http service instead.
fly sprites automations create -o "$ORG" "$SPRITE" morning \
  --cron '45 6 * * *' --timezone America/Sao_Paulo \
  --exec --after sleep_if_woken --timeout 20m \
  -- /bin/sh -lc 'cd /home/sprite/farol && set -a && . ./farol.env && set +a && node src/cli.ts run --source live --trigger automation'

# 6. Verify.
fly sprites automations run -o "$ORG" "$SPRITE" morning
fly sprites automations get -o "$ORG" "$SPRITE" morning
fly sprites url -o "$ORG" "$SPRITE"
