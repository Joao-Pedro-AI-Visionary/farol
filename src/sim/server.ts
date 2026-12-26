// HTTP surface of the SAMPLE world, mirroring the Horizon routes Farol uses.
// Every response carries `X-Farol-Data: SAMPLE`. The admin routes demand the
// simulator's own random per-process token, never the real Horizon token.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import type { Clock } from '../time.ts';
import { localDayKey } from '../time.ts';
import { SimWorld, type BreakMode, type SimOptions, type SimState } from './world.ts';

export interface SimHandle {
  readonly world: SimWorld;
  /** Simulator admin token: in-process only, handed to the SAMPLE admin client directly. */
  readonly adminToken: string;
  /** Handles a request whose path has already had any mount prefix removed. Returns false if the path is not a sim route. */
  handle(req: IncomingMessage, res: ServerResponse, path: string, query: URLSearchParams): Promise<boolean>;
  breakPipeline(mode: BreakMode, opts: { stallAgeMin: number; healAfterMin: number }): string;
  save(): void;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-farol-data': 'SAMPLE', 'cache-control': 'no-store' });
  res.end(text);
}

async function readBody(req: IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const b = chunk as Buffer;
    size += b.length;
    if (size > max) throw new Error('body too large');
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function tokenOk(req: IncomingMessage, expected: string): boolean {
  const h = req.headers['authorization'];
  if (typeof h !== 'string' || !h.startsWith('Bearer ')) return false;
  const got = Buffer.from(h.slice(7));
  const want = Buffer.from(expected);
  return got.length === want.length && timingSafeEqual(got, want);
}

const intParam = (q: URLSearchParams, k: string, d: number, min: number, max: number): number | null => {
  const raw = q.get(k);
  if (raw === null || raw === '') return d;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
};

export function createSim(opts: { clock: Clock; options: SimOptions; statePath: string | null; seed?: number }): SimHandle {
  const { clock } = opts;
  let world: SimWorld;
  if (opts.statePath && existsSync(opts.statePath)) {
    world = new SimWorld(JSON.parse(readFileSync(opts.statePath, 'utf8')) as SimState, opts.options);
  } else {
    world = SimWorld.create(clock.now(), opts.options, opts.seed);
  }
  const adminToken = randomBytes(24).toString('hex');

  const save = (): void => {
    if (!opts.statePath) return;
    mkdirSync(dirname(opts.statePath), { recursive: true });
    const tmp = `${opts.statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(world.state));
    renameSync(tmp, opts.statePath);
  };

  return {
    world,
    adminToken,
    save,
    breakPipeline(mode, o) {
      const detail = world.breakPipeline(clock.now(), mode, o);
      save();
      return detail;
    },
    async handle(req, res, path, q) {
      const now = clock.now();
      const method = req.method ?? 'GET';
      if (method === 'GET' && path === '/api/feed') {
        const period = q.get('period') ?? 'all';
        const periodDays = period === '24h' ? 1 : period === '7d' ? 7 : period === '30d' ? 30 : period === 'all' ? null : -1;
        const page = intParam(q, 'page', 1, 1, 100_000);
        const pageSize = intParam(q, 'page_size', 20, 1, 100);
        if (periodDays === -1 || page === null || pageSize === null) {
          send(res, 400, { error: 'invalid feed query' });
          return true;
        }
        send(res, 200, world.feed(now, { periodDays, page, pageSize }));
        return true;
      }
      if (method === 'GET' && path === '/api/feed/timeline') {
        const days = intParam(q, 'days', 30, 1, 90);
        if (days === null) {
          send(res, 400, { error: 'days must be 1..90' });
          return true;
        }
        const tz = opts.options.timezone;
        send(res, 200, { days, timezone: tz, buckets: world.timeline(now, days, (d) => localDayKey(d, tz)) });
        return true;
      }
      if (method === 'GET' && path === '/api/stats') {
        send(res, 200, { score_threshold: 6, sources_enabled: 3, sources_total: 3, data: 'SAMPLE' });
        return true;
      }
      if (method === 'GET' && path === '/api/pipeline/pending-scores') {
        if (!tokenOk(req, adminToken)) {
          send(res, 401, { error: 'admin token required' });
          return true;
        }
        const limit = intParam(q, 'limit', 25, 1, 100);
        if (limit === null) {
          send(res, 400, { error: 'limit must be 1..100' });
          return true;
        }
        send(res, 200, { items: world.pending(now, limit) });
        return true;
      }
      const m = /^\/api\/items\/(\d+)(\/score)?$/.exec(path);
      if (m && m[1] !== undefined) {
        const id = Number(m[1]);
        if (m[2] === '/score') {
          if (method !== 'POST') {
            send(res, 405, { error: 'method not allowed' });
            return true;
          }
          if (!tokenOk(req, adminToken)) {
            send(res, 401, { error: 'admin token required' });
            return true;
          }
          let body: string;
          try {
            body = await readBody(req, 1 << 20);
          } catch {
            send(res, 413, { error: 'body too large' });
            return true;
          }
          const r = world.saveScore(now, id, body);
          save();
          send(res, r.status, r.json);
          return true;
        }
        if (method === 'GET') {
          const it = world.item(now, id);
          send(res, it ? 200 : 404, it ?? { error: 'not found' });
          return true;
        }
      }
      return false;
    },
  };
}
