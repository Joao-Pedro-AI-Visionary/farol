// Admin client of the Horizon API: exactly two operations exist, and that is
// the repair allowlist. Nothing here can publish, collect, delete or change
// settings, because no such method exists.
//
//   GET  /api/pipeline/pending-scores?limit=N   (horizon-go fallback.go)
//   POST /api/items/{id}/score                  body = analysis contract
//
// Credentials, by mode:
//   gateway   – the Sprites Custom API connector attaches the token; Farol
//               sends no Authorization header and never sees the token.
//   env-token – token from HORIZON_ADMIN_TOKEN, held in this closure only.
//   sample    – the simulator's per-process token; never the real one.

import type { Analysis, PendingScore } from '../domain.ts';
import { describeStatus, type HttpClient } from '../http.ts';
import { registerSecret } from '../log.ts';
import { parsePendingScores, parseSaveResult } from './wire.ts';

export type AdminClientMode = 'gateway' | 'env-token' | 'sample';

export interface HorizonAdmin {
  readonly mode: AdminClientMode;
  listPending(limit: number): Promise<PendingScore[]>;
  saveScore(id: number, analysis: Analysis): Promise<{ saved: boolean }>;
}

export class AdminError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = 'AdminError';
    this.status = status;
  }
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function assertSafeTransport(baseUrl: string, mode: AdminClientMode): void {
  const u = new URL(baseUrl);
  if (mode === 'gateway') {
    // Sprites 2 gateway is plain http inside the VM: http://sprite.internal/v1/gateway/...
    if (u.hostname !== 'sprite.internal' && !LOCAL_HOSTS.has(u.hostname)) {
      throw new AdminError('gateway mode requires the Sprites gateway host sprite.internal');
    }
    return;
  }
  if (u.protocol !== 'https:' && !LOCAL_HOSTS.has(u.hostname)) {
    throw new AdminError('refusing to send an admin token over plain http to a non-local host');
  }
}

export function createHorizonAdmin(opts: {
  mode: AdminClientMode;
  baseUrl: string;
  http: HttpClient;
  /** Required for env-token and sample modes; must be absent for gateway mode. */
  token?: string;
}): HorizonAdmin {
  const base = opts.baseUrl.replace(/\/+$/, '');
  assertSafeTransport(base, opts.mode);
  const token = opts.token;
  if (opts.mode === 'gateway' && token !== undefined) throw new AdminError('gateway mode must not hold a token');
  if (opts.mode !== 'gateway' && (token === undefined || token === '')) throw new AdminError(`${opts.mode} mode needs a token`);
  registerSecret(token);
  const auth = (): Record<string, string> => (token ? { authorization: `Bearer ${token}` } : {});

  const failure = (what: string, status: number, detail: string): AdminError => {
    const hint = status === 401 || status === 403 ? ' (admin credentials rejected)' : status === 404 ? ' (score fallback not enabled on this Horizon)' : '';
    return new AdminError(`${what}: ${detail}${hint}`, status);
  };

  return {
    mode: opts.mode,
    async listPending(limit) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new AdminError('limit must be 1..100');
      const res = await opts.http.request('GET', `${base}/api/pipeline/pending-scores?limit=${limit}`, { headers: auth() });
      if (res.status !== 200) throw failure('pending-scores', res.status, describeStatus(res));
      return parsePendingScores(res.json);
    },
    async saveScore(id, analysis) {
      if (!Number.isInteger(id) || id <= 0) throw new AdminError(`invalid item id ${id}`);
      const body = { score: analysis.score, reason: analysis.reason, summary: analysis.summary, tags: analysis.tags };
      // No retry on writes: a timeout may hide a success, and the next run re-reads the queue anyway.
      const res = await opts.http.request('POST', `${base}/api/items/${id}/score`, { headers: auth(), body, retries: 0 });
      if (res.status !== 200) throw failure(`score item ${id}`, res.status, describeStatus(res));
      return parseSaveResult(res.json);
    },
  };
}
