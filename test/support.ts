import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, type AppConfig } from '../src/config.ts';
import { createHorizonAdmin, type HorizonAdmin } from '../src/horizon/admin.ts';
import { createHorizonReader, type HorizonReader } from '../src/horizon/reader.ts';
import { createHttpClient, type HttpClient } from '../src/http.ts';
import { memoryLogger, type Logger } from '../src/log.ts';
import { createSim, type SimHandle } from '../src/sim/server.ts';
import type { Clock } from '../src/time.ts';

export interface FakeClock extends Clock {
  set(iso: string): void;
  advance(ms: number): void;
}

export function fakeClock(startIso: string): FakeClock {
  let t = Date.parse(startIso);
  return {
    now: () => new Date(t),
    sleep: async (ms: number) => {
      t += ms;
    },
    set: (iso: string) => {
      t = Date.parse(iso);
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}

export interface SimFixture {
  readonly sim: SimHandle;
  readonly baseUrl: string;
  readonly clock: FakeClock;
  readonly config: AppConfig;
  readonly http: HttpClient;
  readonly reader: HorizonReader;
  readonly admin: HorizonAdmin;
  readonly log: Logger;
  readonly lines: string[];
  readonly dataDir: string;
  close(): Promise<void>;
}

/** Starts the SAMPLE simulator on an ephemeral localhost port. */
export async function startSim(startIso: string, env: Record<string, string> = {}): Promise<SimFixture> {
  const clock = fakeClock(startIso);
  const config = loadConfig({ FAROL_TREND_WINDOW_SEC: '60', FAROL_POST_COMMIT_DELAY_SEC: '15', ...env });
  const sim = createSim({
    clock,
    options: { slots: config.thresholds.collectionSlots, timezone: config.thresholds.timezone, historyDays: 8, retainDays: 10 },
    statePath: null,
  });
  const server: Server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://localhost');
    sim
      .handle(req, res, u.pathname, u.searchParams)
      .then((handled) => {
        if (!handled) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end('{"error":"not found"}');
        }
      })
      .catch((err: unknown) => {
        res.writeHead(500);
        res.end(String(err));
      });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no port');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const { logger: log, lines } = memoryLogger();
  const http = createHttpClient({ timeoutMs: 5000, clock, log, retryDelayMs: 1 });
  const dataDir = mkdtempSync(join(tmpdir(), 'farol-test-'));
  return {
    sim,
    baseUrl,
    clock,
    config,
    http,
    reader: createHorizonReader(baseUrl, http),
    admin: createHorizonAdmin({ mode: 'sample', baseUrl, http, token: sim.adminToken }),
    log,
    lines,
    dataDir,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
