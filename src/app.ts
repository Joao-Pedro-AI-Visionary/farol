// Composition root: wires config, clients, stores, the SAMPLE simulator and
// the repair loop for each data source. LIVE and SAMPLE get separate stores,
// separate HTTP base URLs and separate admin credentials.

import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { runMorning, type RepairFn } from './agent.ts';
import { createLocalArchive, type DocumentArchive } from './archive/archive.ts';
import { createBoxArchive } from './archive/box.ts';
import { createFollowups, type Followups } from './followup.ts';
import { createLocalMemory, type VectorMemory } from './memory/memory.ts';
import { createPineconeMemory } from './memory/pinecone.ts';
import { createLocalStateCheckpointer, createSpriteCheckpointer, type Checkpointer } from './checkpoint.ts';
import { loadConfig, readAdminToken, readLlmKey, type AppConfig, type Env } from './config.ts';
import type { DataSource, MorningRun, RunTrigger } from './domain.ts';
import { createHorizonAdmin, type HorizonAdmin } from './horizon/admin.ts';
import { createHorizonReader, type HorizonReader } from './horizon/reader.ts';
import { createHttpClient, type HttpClient } from './http.ts';
import { createLogger, type Logger } from './log.ts';
import { createRepair } from './repair.ts';
import { createLlmScorer, createSampleHeuristicScorer, type Scorer } from './scorer.ts';
import { createSim, type SimHandle } from './sim/server.ts';
import { RunStore } from './store.ts';
import { systemClock, type Clock } from './time.ts';

export interface SourceWiring {
  readonly source: DataSource;
  readonly http: HttpClient;
  readonly reader: HorizonReader;
  readonly admin: HorizonAdmin | null;
  readonly store: RunStore;
  readonly followups: Followups;
}

export interface App {
  readonly config: AppConfig;
  readonly log: Logger;
  readonly clock: Clock;
  readonly stores: Readonly<Record<DataSource, RunStore>>;
  readonly sim: SimHandle;
  readonly wiring: Readonly<Record<DataSource, SourceWiring>>;
  /** Runs one morning for a source. Returns null when another run of that source holds the lock. */
  runSource(source: DataSource, trigger: RunTrigger, note?: string): Promise<MorningRun | null>;
  fence(): string[];
  pending(): string[];
  close(): Promise<void>;
}

export interface AppOptions {
  readonly env?: Env;
  readonly clock?: Clock;
  readonly log?: Logger;
  /** Builds the repair loop for a source; null means diagnose-only. */
  readonly repairFor?: (app: Omit<App, 'runSource' | 'close'>, wiring: SourceWiring) => RepairFn | null;
  /** Replaces the memory or archive backend of a source (tests: failing or recording doubles). */
  readonly backendsFor?: (source: DataSource, defaults: { memory: VectorMemory; archive: DocumentArchive }) => { memory: VectorMemory; archive: DocumentArchive };
  /** False for a LIVE-only process (the automation): the simulator then lives in memory and its state file is never touched. */
  readonly persistSim?: boolean;
}

async function listenLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const a = server.address();
  if (a === null || typeof a === 'string') throw new Error('simulator has no port');
  return a.port;
}

export async function createApp(opts: AppOptions = {}): Promise<App> {
  const env = opts.env ?? process.env;
  const config = loadConfig(env);
  const clock = opts.clock ?? systemClock;
  const log = opts.log ?? createLogger({ base: { app: 'farol' } });
  const stores = { LIVE: new RunStore(config.dataDir, 'LIVE'), SAMPLE: new RunStore(config.dataDir, 'SAMPLE') };

  const sim = createSim({
    clock,
    options: { slots: config.thresholds.collectionSlots, timezone: config.thresholds.timezone, historyDays: 8, retainDays: 10 },
    statePath: opts.persistSim === false ? null : join(stores.SAMPLE.root, 'sim-state.json'),
  });
  sim.save();
  const simServer = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://localhost');
    sim
      .handle(req, res, u.pathname, u.searchParams)
      .then((handled) => {
        if (!handled) {
          res.writeHead(404, { 'content-type': 'application/json', 'x-farol-data': 'SAMPLE' });
          res.end('{"error":"not found"}');
        }
      })
      .catch((err: unknown) => {
        log.error('simulator request failed', { error: err instanceof Error ? err.message : String(err) });
        res.writeHead(500);
        res.end();
      });
  });
  const simPort = await listenLoopback(simServer);
  const simBase = `http://127.0.0.1:${simPort}`;

  const timeoutMs = config.observe.requestTimeoutMs;
  const liveHttp = createHttpClient({ timeoutMs, clock, log: log.child({ source: 'LIVE' }) });
  const sampleHttp = createHttpClient({ timeoutMs: 10_000, clock, log: log.child({ source: 'SAMPLE' }), retryDelayMs: 200 });

  let liveAdmin: HorizonAdmin | null = null;
  if (config.liveAdmin.mode === 'gateway') {
    liveAdmin = createHorizonAdmin({ mode: 'gateway', baseUrl: config.liveAdmin.baseUrl, http: liveHttp });
  } else if (config.liveAdmin.mode === 'env-token') {
    const token = readAdminToken(env);
    if (token) liveAdmin = createHorizonAdmin({ mode: 'env-token', baseUrl: config.liveAdmin.baseUrl, http: liveHttp, token });
  }

  // Memory and archive: the partner service through its Sprites connector when configured, otherwise the
  // labeled local stand-in. One connector HTTP client, so those calls are counted apart from the pipeline's.
  const connectorHttp = createHttpClient({ timeoutMs: 60_000, clock, log: log.child({ component: 'connectors' }) });
  const s4 = config.stepFour;
  const followupsFor = (source: DataSource, reader: HorizonReader, store: RunStore): Followups => {
    const defaults = {
      memory: s4.pinecone ? createPineconeMemory({ ...s4.pinecone, http: connectorHttp }) : createLocalMemory({ dir: join(store.root, 'memory') }),
      archive: s4.box ? createBoxArchive({ ...s4.box, http: connectorHttp }) : createLocalArchive({ dir: join(store.root, 'archive') }),
    };
    const b = opts.backendsFor ? opts.backendsFor(source, defaults) : defaults;
    return createFollowups({ source, memory: b.memory, archive: b.archive, reader, store, thresholds: config.thresholds, config: s4.followup, scanMissLimit: config.observe.scanMissLimit });
  };
  const liveReader = createHorizonReader(config.liveBaseUrl, liveHttp);
  const sampleReader = createHorizonReader(simBase, sampleHttp);
  const wiring: Record<DataSource, SourceWiring> = {
    LIVE: { source: 'LIVE', http: liveHttp, reader: liveReader, admin: liveAdmin, store: stores.LIVE, followups: followupsFor('LIVE', liveReader, stores.LIVE) },
    SAMPLE: {
      source: 'SAMPLE',
      http: sampleHttp,
      reader: sampleReader,
      admin: createHorizonAdmin({ mode: 'sample', baseUrl: simBase, http: sampleHttp, token: sim.adminToken }),
      store: stores.SAMPLE,
      followups: followupsFor('SAMPLE', sampleReader, stores.SAMPLE),
    },
  };

  const fence = (): string[] => [
    'Repair allowlist: the only write Farol can make is POST /api/items/{id}/score, and only when the decision table says fila_pontuacao_travada. Collection stalls and anything inconclusive are escalated.',
    'Never publishes: there is no code path that posts, records or sends anything public.',
    `Batch cap: at most ${config.repair.maxItemsPerRepair} items per repair, one model call each.`,
    'Checkpoint before the first write, two-phase verification (score distribution before writing, feed freshness after), automatic rollback of agent state and escalation on failure.',
    `Writes to the LIVE pipeline need an explicit opt-in: currently ${config.repair.liveWritesEnabled ? 'enabled' : 'disabled (dry run: stage and verify, no writes)'}.`,
    `Kill switch: ${config.repair.killSwitch ? 'ENGAGED, diagnose only' : 'off'}.`,
    'Secrets: the admin token is read from the environment or, on the Sprite, attached by the connector gateway; it never enters code, logs or the repository. Pinecone and Box are reached only through the Sprites gateway, with no key in the Sprite.',
    'Memory and archive never decide: a recalled incident can only add an escalation (a recurring stall), and a memory, brief, grade or archive failure is recorded on the run without changing the diagnosis or the repair.',
  ];
  const pending = (): string[] => [
    'LIVE repair end to end against the real admin API: the Horizon admin token is not available yet, so LIVE runs diagnose through public routes only.',
    'Fly connectors (Custom API for the Horizon admin API, OpenRouter) are not connected in the Fly dashboard yet.',
    s4.pinecone
      ? `Memory: Pinecone index ${s4.pinecone.indexName} through the Sprites gateway.`
      : 'Memory: the Pinecone connection is not set up, so incident recall, story dedupe and self-grades run on a labeled local stand-in (hashed word vectors on the Sprite disk) behind the same interface.',
    s4.box
      ? `Archive: Box through the Sprites gateway, folder ${s4.box.rootFolderId}.`
      : 'Archive: the Box connection is not set up, so the brief, incident report and decision log of each run are archived to a labeled local stand-in (files on the Sprite disk) behind the same interface.',
    'Public read-only view for judges: this control room is private behind Sprite sign-in, because it can trigger break-it-now.',
    'Deepgram audio brief (build step 5).',
  ];

  const base = { config, log, clock, stores, sim, wiring, fence, pending };
  const scorerFor = (w: SourceWiring): Scorer | null => {
    const llm = config.llm ? createLlmScorer({ baseUrl: config.llm.baseUrl, model: config.llm.model, http: w.http, apiKey: readLlmKey(env) }) : null;
    if (w.source === 'LIVE') return llm; // never the heuristic scorer on real data
    return (env['FAROL_SAMPLE_SCORER'] ?? '').trim() === 'llm' && llm ? llm : createSampleHeuristicScorer();
  };
  const checkpointersFor = (w: SourceWiring): Checkpointer[] => {
    const list: Checkpointer[] = [createLocalStateCheckpointer({ stateDir: w.store.stateDir, checkpointsDir: join(w.store.root, 'checkpoints'), clock })];
    if ((env['FAROL_SPRITE_CHECKPOINT'] ?? '').trim().toLowerCase() === 'on') {
      list.unshift(createSpriteCheckpointer({ spriteName: env['SPRITE_NAME']?.trim() || 'farol', clock, required: true }));
    }
    return list;
  };
  const defaultRepair = (w: SourceWiring): RepairFn =>
    createRepair({
      source: w.source,
      admin: w.admin,
      reader: w.reader,
      scorer: scorerFor(w),
      checkpointers: checkpointersFor(w),
      stateDir: w.store.stateDir,
      config: config.repair,
      clock,
      log,
    });
  const repairs: Record<DataSource, RepairFn | null> = {
    LIVE: opts.repairFor ? opts.repairFor(base, wiring.LIVE) : defaultRepair(wiring.LIVE),
    SAMPLE: opts.repairFor ? opts.repairFor(base, wiring.SAMPLE) : defaultRepair(wiring.SAMPLE),
  };

  return {
    ...base,
    async runSource(source, trigger, note) {
      const w = wiring[source];
      const release = w.store.tryLock();
      if (!release) {
        log.warn('another run holds the lock', { source });
        return null;
      }
      try {
        return await runMorning({
          source,
          trigger,
          store: w.store,
          observe: { reader: w.reader, admin: w.admin, config: config.observe },
          http: w.http,
          thresholds: config.thresholds,
          deadlineAfterSlotMin: config.deadlineAfterSlotMin,
          clock,
          log,
          repair: repairs[source],
          followups: w.followups,
          ...(note !== undefined ? { note } : {}),
        });
      } finally {
        if (source === 'SAMPLE') sim.save();
        release();
      }
    },
    async close() {
      sim.save();
      await new Promise<void>((resolve) => simServer.close(() => resolve()));
    },
  };
}
