// Control room. Read-only except POST /break, which can only touch the SAMPLE
// simulator and is rate limited. With readOnly (FAROL_READONLY=on, the public
// view) only GET routes exist: every other method answers 404 before routing.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AppConfig } from '../config.ts';
import { DECISION_TABLE } from '../diagnose.ts';
import type { DataSource, MorningRun } from '../domain.ts';
import type { Logger } from '../log.ts';
import { BREAK_MODES, type BreakMode } from '../sim/world.ts';
import type { RunStore } from '../store.ts';
import { renderPage } from './page.ts';

export interface BreakOutcome {
  readonly accepted: boolean;
  readonly message: string;
  readonly runId: string | null;
}

export interface ControlRoomDeps {
  readonly config: AppConfig;
  readonly stores: Readonly<Record<DataSource, RunStore>>;
  readonly log: Logger;
  readonly now: () => Date;
  readonly fence: readonly string[];
  readonly pending: readonly string[];
  /** Null disables the break-it-now control entirely. */
  readonly breakIt: ((mode: BreakMode) => Promise<BreakOutcome>) | null;
  readonly breakCooldownLeftSec: () => number;
  /** The public view: no action route exists at all (any method but GET is a 404). */
  readonly readOnly?: boolean;
  /** Recent simulator events (breaks, heals), newest first, shown in the SAMPLE lane. */
  readonly simEvents?: () => readonly { readonly at: string; readonly kind: string; readonly detail: string }[];
}

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; media-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
} as const;

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS });
  res.end(JSON.stringify(body, null, 2));
}

async function readForm(req: IncomingMessage, max = 2048): Promise<URLSearchParams> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    const b = c as Buffer;
    size += b.length;
    if (size > max) throw new Error('form too large');
    chunks.push(b);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

/**
 * Browsers reach the private Sprite URL with a sign-in cookie, so a form on another
 * site could post here on the user's behalf. Modern browsers send Sec-Fetch-Site,
 * which is trusted first (the Sprite edge may rewrite Host, so Origin-vs-Host is only
 * the fallback for browsers without it). Non-browser clients send neither header.
 */
export function sameOrigin(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined) return site === 'same-origin' || site === 'none';
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  if (origin === 'null') return false;
  try {
    const host = req.headers['x-forwarded-host'] ?? req.headers.host;
    return new URL(origin).host === (Array.isArray(host) ? host[0] : host);
  } catch {
    return false;
  }
}

export function createControlRoom(deps: ControlRoomDeps): Server {
  let lastMessage: string | null = null;

  const findRun = (id: string): MorningRun | null => deps.stores.LIVE.getRun(id) ?? deps.stores.SAMPLE.getRun(id);

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const u = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    const path = u.pathname;

    if (deps.readOnly && method !== 'GET') {
      json(res, 404, { error: 'not found' });
      return;
    }
    if (method === 'GET' && path === '/healthz') {
      json(res, 200, { ok: true });
      return;
    }
    if (method === 'GET' && path === '/') {
      const live = deps.stores.LIVE.listRuns(60);
      const sample = deps.stores.SAMPLE.listRuns(60);
      const html = renderPage(
        {
          config: deps.config,
          now: deps.now(),
          lanes: [
            { source: 'LIVE', title: 'Real Radar pipeline', description: `Real production data from ${deps.config.liveBaseUrl}. Read through public routes; admin access: ${deps.config.liveAdmin.mode}; writes ${deps.config.repair.liveWritesEnabled ? 'enabled' : 'disabled'}.`, runs: live },
            { source: 'SAMPLE', title: 'Simulator', description: 'Synthetic pipeline with the same API shape, for break-it-now demos and tests. Nothing here is real news.', runs: sample, events: deps.simEvents?.() ?? [] },
          ],
          readOnly: deps.readOnly === true,
          breakForm: deps.breakIt && !deps.readOnly
            ? { enabled: !deps.config.repair.killSwitch, cooldownLeftSec: deps.breakCooldownLeftSec(), message: lastMessage }
            : null,
          inProgress: [...live, ...sample].some((r) => r.outcome === 'in_progress'),
          fence: deps.fence,
          pending: deps.pending,
        },
        u.searchParams.get('run'),
      );
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS });
      res.end(html);
      return;
    }
    if (method === 'GET' && path === '/api/runs') {
      const src = (u.searchParams.get('source') ?? 'live').toUpperCase();
      if (src !== 'LIVE' && src !== 'SAMPLE') {
        json(res, 400, { error: 'source must be live or sample' });
        return;
      }
      const limit = Math.min(100, Math.max(1, Number(u.searchParams.get('limit') ?? 20) || 20));
      json(res, 200, { source: src, runs: deps.stores[src].listRuns(limit) });
      return;
    }
    const am = /^\/api\/runs\/([A-Za-z0-9-]+)\/audio$/.exec(path);
    if (method === 'GET' && am && am[1] !== undefined) {
      const run = findRun(am[1]);
      const file = run?.audio ? join(deps.stores[run.source].root, 'audio', `${run.id}.wav`) : null;
      if (!run || !file || !existsSync(file)) {
        json(res, 404, { error: 'no audio brief for this run' });
        return;
      }
      const data = readFileSync(file);
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(data.length), 'cache-control': 'private, max-age=3600', ...SECURITY_HEADERS });
      res.end(data);
      return;
    }
    const m = /^\/api\/runs\/([A-Za-z0-9-]+)(\/log)?$/.exec(path);
    if (method === 'GET' && m && m[1] !== undefined) {
      const run = findRun(m[1]);
      if (!run) {
        json(res, 404, { error: 'run not found' });
        return;
      }
      json(res, 200, m[2] ? { run: run.id, source: run.source, entries: deps.stores[run.source].readLog(run.id) } : run);
      return;
    }
    if (method === 'GET' && path === '/api/decision-table') {
      json(res, 200, {
        thresholds: deps.config.thresholds,
        trend_window_sec: deps.config.observe.trendWindowSec,
        rows: DECISION_TABLE.map((r) => ({ id: r.id, when: r.when, state: r.state, why: r.why })),
      });
      return;
    }
    if (method === 'POST' && path === '/break') {
      if (!deps.breakIt) {
        json(res, 404, { error: 'break-it-now is disabled' });
        return;
      }
      if (!sameOrigin(req)) {
        deps.log.warn('break-it-now refused: cross-site request', { origin: req.headers.origin ?? null, sec_fetch_site: req.headers['sec-fetch-site'] ?? null });
        json(res, 403, { error: 'cross-site request refused' });
        return;
      }
      let form: URLSearchParams;
      try {
        form = await readForm(req);
      } catch {
        json(res, 413, { error: 'form too large' });
        return;
      }
      const mode = form.get('mode') ?? 'scoring';
      if (!(mode in BREAK_MODES)) {
        json(res, 400, { error: 'unknown mode' });
        return;
      }
      const out = await deps.breakIt(mode as BreakMode);
      lastMessage = out.message;
      res.writeHead(303, { location: out.accepted ? '/#sample' : '/#break', ...SECURITY_HEADERS });
      res.end();
      return;
    }
    json(res, 404, { error: 'not found' });
  };

  return createServer((req, res) => {
    handler(req, res).catch((err: unknown) => {
      deps.log.error('control room request failed', { error: err instanceof Error ? err.message : String(err) });
      if (!res.headersSent) json(res, 500, { error: 'internal error' });
      else res.end();
    });
  });
}
