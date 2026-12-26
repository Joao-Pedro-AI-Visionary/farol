// Box archive through the Sprites connector gateway. The Box connector is an
// OAuth connection held by Fly (upstream api.box.com); Farol holds no token
// and sends no Authorization header.
//
//   apiRoot    – <gateway>/2.0 : POST /folders            (create a folder)
//   uploadRoot – Box uploads live on upload.box.com/api/2.0; the Sprites gateway
//                serves them under <gateway>/upload (verified 2026-12-26 from the
//                Sprite, see STATUS.md), so config passes <gateway>/upload:
//                POST /files/content          (new file, multipart)
//                POST /files/{id}/content     (new version on a name conflict)
// Contract: Box API 2.0 (409 item_name_in_use carries the existing item's id in
// context_info.conflicts).

import { randomBytes } from 'node:crypto';
import { describeStatus, type HttpClient, type HttpResponse } from '../http.ts';
import { ArchiveError, assertSegments, type ArchiveFile, type DocumentArchive, type StoredFile } from './archive.ts';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function gatewayUrl(raw: string, what: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ArchiveError(`${what} is not a valid URL`);
  }
  if (u.hostname !== 'sprite.internal' && !LOCAL_HOSTS.has(u.hostname)) {
    throw new ArchiveError(`${what} must be the Sprites gateway (http://sprite.internal/v1/gateway/...): Farol holds no keys`);
  }
  return raw.replace(/\/+$/, '');
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The id of the existing item from a 409 item_name_in_use (an object for files, an array for folders). */
export function conflictId(json: unknown): string | null {
  if (!isObj(json) || !isObj(json['context_info'])) return null;
  const c = json['context_info']['conflicts'];
  const first = Array.isArray(c) ? c[0] : c;
  return isObj(first) && typeof first['id'] === 'string' ? first['id'] : null;
}

export function multipart(attributes: Obj, file: ArchiveFile): { data: Uint8Array; contentType: string } {
  const boundary = `farol-${randomBytes(12).toString('hex')}`;
  const head =
    `--${boundary}\r\nContent-Disposition: form-data; name="attributes"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(attributes)}\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.contentType}\r\n\r\n`;
  const data = Buffer.concat([Buffer.from(head), Buffer.from(file.data), Buffer.from(`\r\n--${boundary}--\r\n`)]);
  return { data: new Uint8Array(data), contentType: `multipart/form-data; boundary=${boundary}` };
}

/**
 * While the gateway refreshes the Box OAuth token it answers 500 {"error":"gateway error: :oauth_unreachable"};
 * measured 2026-12-26: token expired 19:27:44Z, calls failed until the refresh at 19:30:47Z. The probe waits
 * that out (bounded), so a run does not fall back to the stand-in for a refresh gap.
 */
export const OAUTH_REFRESH_WAIT = { attempts: 6, delayMs: 30_000 } as const;
const isOauthRefreshGap = (res: HttpResponse): boolean => res.status === 500 && JSON.stringify(res.json ?? '').includes('oauth_unreachable');

export function createBoxArchive(o: {
  apiRoot: string;
  uploadRoot?: string;
  rootFolderId: string;
  http: HttpClient;
  /** Tests pass a fake; defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
}): DocumentArchive {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const api = gatewayUrl(o.apiRoot, 'Box API URL');
  const upload = gatewayUrl(o.uploadRoot ?? o.apiRoot, 'Box upload URL');
  if (!/^\d{1,20}$/.test(o.rootFolderId)) throw new ArchiveError('Box root folder id must be numeric');
  let requests = 0;
  const send = async (url: string, opts: Parameters<HttpClient['request']>[2]): Promise<HttpResponse> => {
    requests++;
    return o.http.request('POST', url, { ...opts, retries: 0, timeoutMs: 60_000 });
  };

  const folder = async (parentId: string, name: string): Promise<string> => {
    const res = await send(`${api}/folders`, { body: { name, parent: { id: parentId } } });
    if (res.status === 201 || res.status === 200) {
      const id = isObj(res.json) ? res.json['id'] : null;
      if (typeof id !== 'string') throw new ArchiveError(`Box folder ${name}: response without id`);
      return id;
    }
    if (res.status === 409) {
      const id = conflictId(res.json);
      if (id) return id;
    }
    throw new ArchiveError(`Box folder ${name}: ${describeStatus(res)}`);
  };

  const entry = (res: HttpResponse, name: string): { id: string; size: number } => {
    const entries = isObj(res.json) ? res.json['entries'] : null;
    const e = Array.isArray(entries) ? entries[0] : null;
    if (!isObj(e) || typeof e['id'] !== 'string') throw new ArchiveError(`Box upload ${name}: response without entries[0].id`);
    return { id: e['id'], size: typeof e['size'] === 'number' ? e['size'] : Buffer.byteLength(name) };
  };

  const file = async (folderId: string, f: ArchiveFile): Promise<StoredFile> => {
    const res = await send(`${upload}/files/content`, { rawBody: multipart({ name: f.name, parent: { id: folderId } }, f) });
    if (res.status === 201 || res.status === 200) return { name: f.name, bytes: Buffer.byteLength(f.data), ref: entry(res, f.name).id };
    const existing = res.status === 409 ? conflictId(res.json) : null;
    if (!existing) throw new ArchiveError(`Box upload ${f.name}: ${describeStatus(res)}`);
    if (!/^\d{1,20}$/.test(existing)) throw new ArchiveError(`Box upload ${f.name}: unexpected conflict id`);
    const v = await send(`${upload}/files/${existing}/content`, { rawBody: multipart({ name: f.name }, f) });
    if (v.status !== 201 && v.status !== 200) throw new ArchiveError(`Box new version of ${f.name}: ${describeStatus(v)}`);
    return { name: f.name, bytes: Buffer.byteLength(f.data), ref: entry(v, f.name).id };
  };

  return {
    backend: 'box',
    description: `Box through the Sprites gateway, under folder ${o.rootFolderId}`,
    async probe() {
      for (let attempt = 1; ; attempt++) {
        requests++;
        const res = await o.http.request('GET', `${api}/folders/${o.rootFolderId}?fields=id`, { retries: 0, timeoutMs: 15_000 });
        if (res.status === 200) return;
        if (!isOauthRefreshGap(res) || attempt >= OAUTH_REFRESH_WAIT.attempts) {
          throw new ArchiveError(`Box probe: ${describeStatus(res)}${attempt > 1 ? ` (after ${attempt} attempts)` : ''}`);
        }
        await sleep(OAUTH_REFRESH_WAIT.delayMs);
      }
    },
    get requests() {
      return requests;
    },
    async store(path, files) {
      assertSegments(path, files.map((f) => f.name));
      let id = o.rootFolderId;
      for (const seg of path) id = await folder(id, seg);
      const stored: StoredFile[] = [];
      for (const f of files) stored.push(await file(id, f));
      return { folder: id, path: path.join('/'), files: stored };
    },
  };
}
