// Minimal JSON HTTP client on top of global fetch: per-request timeout,
// bounded retries for cold starts (network errors, 502/503/504), redirects
// always refused (a redirect could carry an Authorization header to another
// host), and a request counter that feeds the run's cost line.

import type { Logger } from './log.ts';
import { scrub } from './log.ts';
import type { Clock } from './time.ts';

export type HttpErrorKind = 'network' | 'timeout' | 'redirect' | 'parse';

export class HttpError extends Error {
  readonly kind: HttpErrorKind;
  readonly status: number | null;
  constructor(kind: HttpErrorKind, message: string, status: number | null = null) {
    super(scrub(message));
    this.name = 'HttpError';
    this.kind = kind;
    this.status = status;
  }
}

export interface HttpResponse {
  readonly status: number;
  /** Parsed JSON body, or null when the body is empty or not JSON. */
  readonly json: unknown;
  readonly ms: number;
  readonly headers: Headers;
}

export interface RequestOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  /** A non-JSON body (e.g. a multipart upload); mutually exclusive with `body`. */
  readonly rawBody?: { readonly data: string | Uint8Array; readonly contentType: string };
  readonly timeoutMs?: number;
  /** Retries for network errors and 502/503/504. GETs default to 2; writes default to 0. */
  readonly retries?: number;
}

export interface HttpClient {
  request(method: 'GET' | 'POST', url: string, opts?: RequestOptions): Promise<HttpResponse>;
  /** Requests sent so far, retries included. */
  readonly count: number;
}

const RETRY_STATUS = new Set([502, 503, 504]);

export function createHttpClient(opts: { timeoutMs: number; clock: Clock; log: Logger; retryDelayMs?: number }): HttpClient {
  let count = 0;
  const retryDelayMs = opts.retryDelayMs ?? 5000;

  async function once(method: 'GET' | 'POST', url: string, o: RequestOptions): Promise<HttpResponse> {
    count++;
    const started = Date.now();
    const headers: Record<string, string> = { accept: 'application/json', ...(o.headers ?? {}) };
    let body: string | Uint8Array | undefined;
    if (o.body !== undefined && o.rawBody !== undefined) throw new HttpError('parse', `${method} ${url}: both body and rawBody given`);
    if (o.body !== undefined) {
      body = JSON.stringify(o.body);
      headers['content-type'] = 'application/json';
    } else if (o.rawBody !== undefined) {
      body = o.rawBody.data;
      headers['content-type'] = o.rawBody.contentType;
    }
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(o.timeoutMs ?? opts.timeoutMs),
      });
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      const timedOut = e.name === 'TimeoutError' || e.name === 'AbortError';
      throw new HttpError(timedOut ? 'timeout' : 'network', `${method} ${url}: ${timedOut ? 'timed out' : e.message}`);
    }
    if (res.status >= 300 && res.status < 400) {
      throw new HttpError('redirect', `${method} ${url}: redirect refused (HTTP ${res.status})`, res.status);
    }
    const text = await res.text();
    let json: unknown = null;
    if (text.trim() !== '') {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { status: res.status, json, ms: Date.now() - started, headers: res.headers };
  }

  return {
    get count() {
      return count;
    },
    async request(method, url, o = {}) {
      const retries = o.retries ?? (method === 'GET' ? 2 : 0);
      let attempt = 0;
      for (;;) {
        try {
          const res = await once(method, url, o);
          if (RETRY_STATUS.has(res.status) && attempt < retries) {
            attempt++;
            opts.log.warn('http retry', { method, url, status: res.status, attempt });
            await opts.clock.sleep(retryDelayMs * attempt);
            continue;
          }
          return res;
        } catch (err) {
          const retryable = err instanceof HttpError && (err.kind === 'network' || err.kind === 'timeout');
          if (!retryable || attempt >= retries) throw err;
          attempt++;
          opts.log.warn('http retry', { method, url, error: err.message, attempt });
          await opts.clock.sleep(retryDelayMs * attempt);
        }
      }
    },
  };
}

/** Short, safe description of a non-2xx response for logs and evidence. */
export function describeStatus(res: HttpResponse): string {
  const msg = typeof res.json === 'object' && res.json !== null && 'error' in res.json ? String((res.json as { error: unknown }).error) : '';
  return scrub(`HTTP ${res.status}${msg ? `: ${msg.slice(0, 200)}` : ''}`);
}
