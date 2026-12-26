# Farol

**The lighthouse keeper of a morning deadline.** Farol is a personal agent that lives on a Fly.io Sprite and guards a real daily AI-news video pipeline against the way it actually fails. After each collection it wakes up on its own, diagnoses the pipeline with a decision table written in code, repairs the one failure it is allowed to repair behind a checkpoint, then verifies the repair or rolls it back and calls a human. It never publishes anything.

- **Live control room (public, read-only):** https://view--farol--default--joao-pedro-teixeira-rocha.sprites.app
- **Demo video (100 s, a real repair):** [`demo.mp4`](demo.mp4)
- **Code:** this repository

## What it does

The pipeline it guards is Radar: a collector fetches AI news twice a day (07:30 and 16:30, America/Sao_Paulo), an LLM scorer grades every item, and the best items become a short video. Its typical failure is quiet: the collector runs and the scorer stalls, so the items pile up unscored and the video has nothing fresh to show. Nobody finds out until the deadline has passed.

Each run, Farol:

1. **Wakes on a native Sprite automation** 45 minutes after each collection (`guard-0730` at 08:15, `guard-1630` at 17:15).
2. **Reads the real pipeline** (the public feed and, through the Custom API connector, the admin queue) and **diagnoses it with a decision table in code**. Four typed checks with fixed thresholds, first matching row wins, and every check writes its evidence to the decision log.
3. **Repairs only a stalled scoring queue**: a Sprite checkpoint, then it scores the pending items with the pipeline's own analyzer prompt, at most 25 per repair.
4. **Verifies in two phases**: before writing, the new score distribution has to look like the last 7 days; after writing, the queue has to drain and the items have to reach the feed. If either phase fails, it rolls back its own state and escalates, and there is no confident brief.
5. **Remembers** (Pinecone): every incident and every briefed story becomes a vector. A new incident recalls similar past ones, and **a stall seen 3 times in 7 days is escalated even when the repair verifies**, because the symptom is fixed but the cause needs a person. Stories already briefed are deduplicated.
6. **Grades its own call the next day**: it rereads what happened around yesterday's call and publishes `correct`, `wrong` or `unverifiable` in the control room.
7. **Archives** (Box) the brief, the incident report, the decision log and the run record of every run, including the failed ones.
8. **Reads the brief aloud** (Deepgram): a script built by code from the brief, best story first, about 60 seconds.

## Why this is an agent and not a cron

A cron job would run the same script every time. Farol observes, decides, acts and checks its own work, and **the decision is never the model's**:

| Question | Who decides | How |
|---|---|---|
| Is the pipeline healthy, is the collector stalled, or is the scoring queue stalled? | **Code** | The decision table in `src/diagnose.ts`, below. The LLM is never asked. |
| May Farol act? | **Code** | Only `fila_pontuacao_travada` (scoring stall) is repairable. Collector stalls and anything inconclusive are escalated. |
| What score does an item get? | The pipeline's LLM scorer | Same prompt as the pipeline. This is the only model work, and it is checked. |
| Did the repair work? | **Code** | Distribution against the last 7 days before writing; queue, stored scores and feed after writing. |
| Is this stall a pattern? | **Code**, on memory | Recall similarity ≥ 0.75, 3 incidents of the same state in 7 days means recurring. |
| Which stories lead the brief? | **Code** | The pipeline's own scores, duplicates removed. |
| Was yesterday's call right? | **Code** | A retrospective table run on facts read back the next day. |

The decision table, as it runs (the control room publishes it with the thresholds):

| Row | When | State |
|---|---|---|
| R1 | `collection_freshness` is unknown | `indeterminado` (refuse to guess) |
| R2 | `collection_freshness` fails | `coleta_parada` (collector stall, escalate) |
| R3 | `unscored_age` passes and `scorer_heartbeat` passes | `saudavel` (healthy) |
| R4 | `queue_trend` passes (draining) and `scorer_heartbeat` passes | `saudavel` (healthy) |
| R5 | (`unscored_age` fails or `scorer_heartbeat` fails) and `queue_trend` fails | `fila_pontuacao_travada` (repairable) |
| R6 | anything else | `indeterminado` |

The checks are: the newest fetch covers the latest due slot (10 min tolerance), the oldest unscored item is at most 45 min old, two queue samples 60 s apart show it draining, and the scorer produced a score within 30 min of the oldest waiting item.

## Architecture

```
            Fly.io Sprite "farol" (Sprites 2, US$ 5 spend limit)
 ┌──────────────────────────────────────────────────────────────────┐
 │ automations guard-0730 / guard-1630 ──► farol run --source live  │
 │                                                                  │
 │ service http  :8080  private control room + break-it-now         │
 │ service view  :8081  public, FAROL_READONLY=on, GET routes only  │
 │                                                                  │
 │ observe ─► diagnose (decision table) ─► repair ─► verify         │
 │                 │                          │         └► rollback │
 │                 └► memory, brief, grade, archive, audio          │
 │                                                                  │
 │ http://sprite.internal/v1/gateway/<connector>/...                │
 └────────┬───────────────┬──────────────┬──────────────┬───────────┘
          ▼               ▼              ▼              ▼
   Horizon admin API   Pinecone         Box          Deepgram
   (Custom API)        (memory)       (archive)       (audio)
```

- TypeScript, strict, run directly by Node 24+ (no build step). No runtime dependencies.
- **LIVE and SAMPLE never mix.** LIVE is the real Radar pipeline. SAMPLE is a simulator with the same API shape, used by break-it-now and the tests, labeled on every screen. Separate stores, separate Pinecone namespaces, separate Box folders.
- **No key lives on the Sprite.** Every partner call goes through the Sprites connector gateway, which attaches the credential outside the Sprite. The clients refuse any other host and never send an auth header; the install script refuses an env file that holds a token.

## Connectors: function and proof

All four are structural: remove one and a function of the agent stops.

| Connector | Function in Farol | Proof you can check |
|---|---|---|
| **Custom API** (Horizon admin API) | Reads the scoring queue (`GET /api/pipeline/pending-scores`) and is the repair itself (`POST /api/items/{id}/score`). | LIVE runs in the control room say "queue read by admin". On 26 Dec the live queue was healthy (0 pending), so no write was made to production; see the limits below. |
| **Pinecone** | Incident memory (recall, recurrence) and story dedupe; the index `farol`, 1024 dimensions, embeddings from Pinecone's hosted `llama-text-embed-v2`. | Run `sample-20261226T190256Z-2f56` recalled the previous incident at similarity 0.962. Run `live-20261226T185813Z-dccf` skipped the 5 stories briefed one run earlier (similarity 1.0). The demo run escalates a recurring stall from 3 recalled incidents. |
| **Box** | Audit archive: `Farol/<LIVE\|SAMPLE>/<day>/<run-id>/` with `brief.md`, `incident-report.md`, `decision-log.jsonl`, `run.json`, `brief-audio.wav`. | Every run since 15:53 BRT on 26 Dec shows the Box connector in "Connector paths this run" and the archived path with each file and its size. Files were listed and read back through the gateway (`GET /2.0/folders/<id>/items`, `GET /2.0/files/<id>/content`). |
| **Deepgram** | The audio brief, Flux TTS voice `flux-haley-en`. | Each run with a confident brief has a player in the control room (`/api/runs/<id>/audio`). The word budget was calibrated on real output: 1.65 words per second, so 100 words is about 61 s. |

Each run probes its connectors first. If a gateway does not answer, **that run** uses a labeled local stand-in for memory or archive and says why ("fallback, Pinecone gateway did not answer the probe: ..."). Nothing is ever shown as Pinecone or Box when it was not.

## The fence

The safety rules are features, and the control room publishes them:

- **Never publishes.** No code path posts, records or sends anything public. The brief is a receipt for a human, not a post.
- **Repair allowlist.** The only write Farol can make is `POST /api/items/{id}/score`, and only on the `fila_pontuacao_travada` diagnosis.
- **Checkpoint and rollback.** A Sprite checkpoint before the first write (the demo run made `v11`), a snapshot of the agent state, two-phase verification, automatic rollback of agent state, and the written ids listed for a human (Horizon scores have no undo, so verification happens before writing too).
- **Spend limit.** A US$ 5 limit on the Sprite, at most 25 items and 25 model calls per repair, a 20-minute timeout on each automation, and the Sprite sleeps after each run.
- **Kill switch.** `FAROL_KILL_SWITCH=on` turns Farol into a diagnose-only agent and disables break-it-now.
- **LIVE writes are opt-in.** `FAROL_LIVE_WRITES` is off: a live stall is staged and verified as a dry run until a person turns writes on.
- **Memory never decides.** A recalled incident can only add an escalation. A memory, archive, audio or grading failure is recorded on the run and never changes the diagnosis or the repair.
- **The public view cannot act.** It is a separate service with `FAROL_READONLY=on`: any method but GET answers 404, there is no break-it-now form, and it never writes the simulator state. The private room sits behind Sprite sign-in.

## How to read the control room

- **Right now**: the last run of each lane, its state, the decision-table row and its cost (HTTP requests, model calls, connector calls, seconds).
- **LIVE, Real Radar pipeline**: the last 7 mornings of the real pipeline. Open a run to see each check with its evidence and threshold, the row that fired, the connector path each leg took, the brief, the audio and the archive.
- **SAMPLE, Simulator**: break-it-now runs. A repaired run shows each step: fence, Sprite checkpoint, local checkpoint, pending list, scoring, pre-write verification, writes, post-write verification, and the escalation when the stall is recurring.
- **Graded the next day**: the self-grade of an earlier call, with the facts it was graded on.
- **The fence** and **The decision table**: the rules above, rendered from the running config.
- Every run links its raw record (`/api/runs/<id>`) and decision log (`/api/runs/<id>/log`).

Break-it-now (private room only) stalls the simulator's scorer on demand and wakes Farol on it. From the click to a verified repair takes about 78 s, most of it the 60 s between the two queue samples. The demo video shows one, unedited except that wait, which is played at 6x and labeled.

## Honest limits

- **No LIVE repair has happened yet.** The real queue was healthy on every live run so far, and LIVE writes are off by design. No LLM connector is set up yet, so a real stall today would be escalated, not repaired. All repairs so far ran on the simulator, with a heuristic scorer (no model call), behind real Sprite checkpoints.
- **Thresholds for Pinecone are starting values.** One real point each so far (0.962 for the same incident, 1.0 for the same story). Paraphrases are not measured yet.
- **Box OAuth refresh gap.** The gateway refreshes the Box token on its own, but with a gap of about 3 minutes (measured: `500 oauth_unreachable`). The probe waits it out, up to 6 attempts, before falling back to the labeled stand-in.
- **First Pinecone call after idle returned 502** twice in four runs. The retry passed both times.
- **Young history.** The agent was built and deployed on 26 Dec 2026. The 7-morning timeline fills as the automations run, and a self-grade needs a call at least 20 hours old.
- **The LIVE lane reads production through public routes plus the admin read.** It is a guard for one pipeline, not a general monitoring product.

## Run it

```sh
npm ci
npm run check                     # typecheck + 121 tests (decision table edges, the 81 check combinations, repair loop integration, connector contracts)
npm run run:sample                # one run against the simulator
FAROL_READONLY=on npm start       # the control room on :8080, read-only
```

Deploy: `ops/deploy.sh` (private room and automations), `ops/deploy-view.sh` (the public view, which leaves the private service and the automations untouched).

## Build note

Built during Hack-mas (Fly.io, 26 Dec 2026 to 1 Jan 2027) with Claude Code, on Claude Opus 5.5. Every commit in this repository was made in the hackathon window.

## License

MIT
