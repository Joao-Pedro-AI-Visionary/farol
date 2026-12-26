// The Pinecone and Box clients against local stubs that speak their REST
// contracts, plus the local stand-ins. This proves the request shapes, the
// parsing and the no-key rule; calls to the real services wait on the Fly
// connector setup (STATUS.md).

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { ArchiveError, createLocalArchive } from '../src/archive/archive.ts';
import { conflictId, createBoxArchive } from '../src/archive/box.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpClient } from '../src/http.ts';
import { memoryLogger } from '../src/log.ts';
import { cosine, createLocalMemory, hashedEmbedding, MemoryError } from '../src/memory/memory.ts';
import { createPineconeMemory, PINECONE_API_VERSION } from '../src/memory/pinecone.ts';
import { systemClock } from '../src/time.ts';

interface Seen {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

type Handler = (s: Seen) => { status: number; body: unknown };

async function stub(handler: () => Handler): Promise<{ base: string; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const s: Seen = { method: req.method ?? '', path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) };
      seen.push(s);
      const r = handler()(s);
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (a === null || typeof a === 'string') throw new Error('no port');
  return { base: `http://127.0.0.1:${a.port}`, seen, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const http = createHttpClient({ timeoutMs: 5000, clock: systemClock, log: memoryLogger().logger, retryDelayMs: 1 });
const json = (s: Seen): Record<string, unknown> => JSON.parse(s.body.toString('utf8')) as Record<string, unknown>;
const noKeyHeaders = (s: Seen): void => {
  assert.equal(s.headers['authorization'], undefined);
  assert.equal(s.headers['api-key'], undefined);
};

describe('Pinecone client (through the Sprites gateway)', () => {
  let srv: Awaited<ReturnType<typeof stub>>;
  let handler: Handler = () => ({ status: 200, body: {} });
  before(async () => {
    srv = await stub(() => handler);
  });
  after(() => srv.close());
  beforeEach(() => srv.seen.splice(0));

  const client = (dimension = 4) =>
    createPineconeMemory({ inferenceUrl: `${srv.base}/gw/pinecone/conn_1`, indexUrl: `${srv.base}/gw/pinecone-index/conn_1`, indexName: 'farol', model: 'llama-text-embed-v2', dimension, http });

  it('embeds with hosted inference in batches of 96, with the API version header and no key', async () => {
    handler = (s) => {
      const inputs = (json(s)['inputs'] as unknown[]).length;
      return { status: 200, body: { model: 'llama-text-embed-v2', data: Array.from({ length: inputs }, (_, i) => ({ values: [i, 1, 0, 0] })), usage: { total_tokens: 10 } } };
    };
    const texts = Array.from({ length: 100 }, (_, i) => `story ${i}`);
    const out = await client().embed(texts, 'passage');
    assert.equal(out.length, 100);
    assert.equal(srv.seen.length, 2);
    for (const s of srv.seen) {
      assert.equal(s.method, 'POST');
      assert.equal(s.path, '/gw/pinecone/conn_1/embed');
      assert.equal(s.headers['x-pinecone-api-version'], PINECONE_API_VERSION);
      noKeyHeaders(s);
      const b = json(s);
      assert.equal(b['model'], 'llama-text-embed-v2');
      assert.deepEqual(b['parameters'], { input_type: 'passage', truncate: 'END', dimension: 4 });
    }
    assert.deepEqual((json(srv.seen[0]!)['inputs'] as unknown[])[0], { text: 'story 0' });
    assert.equal((json(srv.seen[1]!)['inputs'] as unknown[]).length, 4);
  });

  it('rejects embeddings of the wrong dimension', async () => {
    handler = () => ({ status: 200, body: { data: [{ values: [1, 2] }] } });
    await assert.rejects(client().embed(['x'], 'query'), MemoryError);
  });

  it('upserts into a namespace, queries with an exact-match filter, and parses matches', async () => {
    handler = (s) =>
      s.path.endsWith('/vectors/upsert')
        ? { status: 200, body: { upsertedCount: (json(s)['vectors'] as unknown[]).length } }
        : { status: 200, body: { namespace: 'farol-live-incidents', matches: [{ id: 'incident-a', score: 0.91, metadata: { run_id: 'a', state: 'coleta_parada', n: 3, odd: { nested: 1 } } }] } };
    const c = client();
    await c.upsert('farol-live-incidents', [{ id: 'incident-a', values: [1, 0, 0, 0], metadata: { kind: 'incident', run_id: 'a' } }]);
    const m = await c.query('farol-live-incidents', [1, 0, 0, 0], 5, { kind: 'incident' });
    assert.deepEqual(m, [{ id: 'incident-a', score: 0.91, metadata: { run_id: 'a', state: 'coleta_parada', n: 3 } }]);
    const [up, q] = srv.seen;
    assert.equal(up?.path, '/gw/pinecone-index/conn_1/vectors/upsert');
    assert.deepEqual(json(up!), { namespace: 'farol-live-incidents', vectors: [{ id: 'incident-a', values: [1, 0, 0, 0], metadata: { kind: 'incident', run_id: 'a' } }] });
    assert.equal(q?.path, '/gw/pinecone-index/conn_1/query');
    assert.deepEqual(json(q!), { namespace: 'farol-live-incidents', vector: [1, 0, 0, 0], topK: 5, includeMetadata: true, includeValues: false, filter: { kind: { $eq: 'incident' } } });
    srv.seen.forEach(noKeyHeaders);
    assert.equal(c.requests, 2);
  });

  it('fails loudly on a short upsert and on an error status, without retrying forever', async () => {
    handler = () => ({ status: 200, body: { upsertedCount: 0 } });
    await assert.rejects(client().upsert('farol-live-stories', [{ id: 's', values: [1, 0, 0, 0], metadata: {} }]), /upsertedCount 0/);
    handler = () => ({ status: 403, body: { error: 'connector denies this path' } });
    await assert.rejects(client().query('farol-live-stories', [1, 0, 0, 0], 3), /HTTP 403/);
  });

  it('updates metadata only for a stored id', async () => {
    handler = (s) => (s.method === 'GET' ? { status: 200, body: { vectors: s.path.includes('ids=incident-a') ? { 'incident-a': { id: 'incident-a' } } : {} } } : { status: 200, body: {} });
    const c = client();
    assert.equal(await c.updateMetadata('farol-live-incidents', 'incident-a', { grade: 'correct' }), true);
    assert.equal(await c.updateMetadata('farol-live-incidents', 'incident-zz', { grade: 'wrong' }), false);
    const upd = srv.seen.find((s) => s.path.endsWith('/vectors/update'));
    assert.deepEqual(json(upd!), { id: 'incident-a', namespace: 'farol-live-incidents', setMetadata: { grade: 'correct' } });
    assert.equal(srv.seen.filter((s) => s.path.endsWith('/vectors/update')).length, 1);
  });

  it('refuses anything but the Sprites gateway, and bad namespaces', () => {
    assert.throws(() => createPineconeMemory({ inferenceUrl: 'https://api.pinecone.io', indexUrl: 'https://farol-x.svc.pinecone.io', indexName: 'farol', model: 'm', dimension: 4, http }), /Sprites gateway/);
    assert.doesNotThrow(() => createPineconeMemory({ inferenceUrl: 'http://sprite.internal/v1/gateway/pinecone/c1', indexUrl: 'http://sprite.internal/v1/gateway/pinecone/c1', indexName: 'farol', model: 'm', dimension: 4, http }));
    return assert.rejects(client().query('../etc', [1, 0, 0, 0], 3), /invalid namespace/);
  });
});

describe('Box client (through the Sprites gateway)', () => {
  let srv: Awaited<ReturnType<typeof stub>>;
  let handler: Handler = () => ({ status: 201, body: {} });
  before(async () => {
    srv = await stub(() => handler);
  });
  after(() => srv.close());
  beforeEach(() => srv.seen.splice(0));

  const client = () => createBoxArchive({ apiRoot: `${srv.base}/gw/box/conn_9/2.0`, rootFolderId: '0', http });

  it('creates the folder path, reusing folders that exist, and uploads each file as multipart', async () => {
    let nextId = 100;
    handler = (s) => {
      if (s.path.endsWith('/folders')) {
        const name = String(json(s)['name']);
        if (name === 'Farol') return { status: 409, body: { type: 'error', code: 'item_name_in_use', context_info: { conflicts: [{ type: 'folder', id: '42', name: 'Farol' }] } } };
        return { status: 201, body: { type: 'folder', id: String(nextId++), name } };
      }
      return { status: 201, body: { total_count: 1, entries: [{ type: 'file', id: String(9000 + nextId++), size: s.body.length }] } };
    };
    const r = await client().store(['Farol', 'LIVE', '2026-12-26', 'live-20261226T112000Z-ab12'], [
      { name: 'brief.md', contentType: 'text/markdown', data: '# Brief\n' },
      { name: 'run.json', contentType: 'application/json', data: '{"id":"x"}' },
    ]);
    const folders = srv.seen.filter((s) => s.path.endsWith('/folders'));
    assert.deepEqual(folders.map((s) => json(s)), [
      { name: 'Farol', parent: { id: '0' } },
      { name: 'LIVE', parent: { id: '42' } },
      { name: '2026-12-26', parent: { id: '100' } },
      { name: 'live-20261226T112000Z-ab12', parent: { id: '101' } },
    ]);
    assert.equal(r.folder, '102');
    assert.equal(r.path, 'Farol/LIVE/2026-12-26/live-20261226T112000Z-ab12');
    const up = srv.seen.filter((s) => s.path.endsWith('/files/content'));
    assert.equal(up.length, 2);
    assert.equal(up[0]?.path, '/gw/box/conn_9/2.0/files/content');
    assert.match(String(up[0]?.headers['content-type']), /^multipart\/form-data; boundary=farol-[0-9a-f]+$/);
    const body = up[0]!.body.toString('utf8');
    assert.match(body, /name="attributes"\r\nContent-Type: application\/json\r\n\r\n\{"name":"brief.md","parent":\{"id":"102"\}\}/);
    assert.match(body, /name="file"; filename="brief.md"\r\nContent-Type: text\/markdown\r\n\r\n# Brief\n\r\n--farol-/);
    assert.deepEqual(r.files.map((f) => f.name), ['brief.md', 'run.json']);
    assert.equal(r.files[0]?.bytes, 8);
    srv.seen.forEach(noKeyHeaders);
  });

  it('uploads a new version when a file of that name exists', async () => {
    handler = (s) => {
      if (s.path.endsWith('/folders')) return { status: 201, body: { id: '7' } };
      if (s.path.endsWith('/2.0/files/content')) return { status: 409, body: { code: 'item_name_in_use', context_info: { conflicts: { type: 'file', id: '5555' } } } };
      return { status: 201, body: { entries: [{ id: '5555', size: 3 }] } };
    };
    const r = await client().store(['Farol'], [{ name: 'brief.md', contentType: 'text/markdown', data: 'new' }]);
    assert.equal(r.files[0]?.ref, '5555');
    assert.ok(srv.seen.some((s) => s.path === '/gw/box/conn_9/2.0/files/5555/content'));
  });

  it('surfaces Box errors, refuses unsafe names and non-gateway hosts', async () => {
    handler = () => ({ status: 403, body: { error: 'access_denied_insufficient_permissions' } });
    await assert.rejects(client().store(['Farol'], [{ name: 'brief.md', contentType: 'text/markdown', data: 'x' }]), /Box folder Farol: HTTP 403/);
    await assert.rejects(client().store(['..', 'x'], []), ArchiveError);
    await assert.rejects(client().store(['Farol'], [{ name: 'a/b.md', contentType: 'text/plain', data: '' }]), ArchiveError);
    assert.throws(() => createBoxArchive({ apiRoot: 'https://api.box.com/2.0', rootFolderId: '0', http }), /Sprites gateway/);
    assert.throws(() => createBoxArchive({ apiRoot: 'http://sprite.internal/v1/gateway/box/c/2.0', rootFolderId: 'abc', http }), /numeric/);
    assert.equal(conflictId({ context_info: { conflicts: [{ id: '1' }] } }), '1');
    assert.equal(conflictId({ context_info: { conflicts: { id: '2' } } }), '2');
    assert.equal(conflictId({}), null);
  });
});

describe('local stand-ins and configuration', () => {
  it('the stand-in memory persists, filters, updates metadata and checks dimensions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farol-mem-'));
    try {
      const m = createLocalMemory({ dir });
      const [a, b] = await m.embed(['Scoring queue stalled, 14 items wait', 'Collection stalled, the collector missed its slot'], 'passage');
      await m.upsert('farol-sample-incidents', [
        { id: 'a', values: a!, metadata: { kind: 'incident', state: 'fila_pontuacao_travada' } },
        { id: 'b', values: b!, metadata: { kind: 'incident', state: 'coleta_parada' } },
      ]);
      const again = createLocalMemory({ dir });
      const top = await again.query('farol-sample-incidents', a!, 2);
      assert.equal(top[0]?.id, 'a');
      assert.ok((top[0]?.score ?? 0) > 0.99);
      assert.deepEqual((await again.query('farol-sample-incidents', a!, 5, { state: 'coleta_parada' })).map((x) => x.id), ['b']);
      assert.equal(await again.updateMetadata('farol-sample-incidents', 'a', { grade: 'correct' }), true);
      assert.equal((await again.query('farol-sample-incidents', a!, 1))[0]?.metadata['grade'], 'correct');
      assert.equal(await again.updateMetadata('farol-sample-incidents', 'zz', { grade: 'x' }), false);
      assert.deepEqual(await again.query('farol-live-incidents', a!, 5), [], 'LIVE and SAMPLE namespaces never mix');
      await assert.rejects(again.upsert('farol-sample-incidents', [{ id: 'c', values: [1, 2], metadata: {} }]), /dimension/);
      assert.equal(again.backend, 'local-standin');
      assert.match(again.description, /stand-in/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the stand-in embedding is deterministic and lexical', () => {
    assert.deepEqual(hashedEmbedding('Open-weight model released'), hashedEmbedding('open weight MODEL released'));
    assert.ok(cosine(hashedEmbedding('Sample: MCP server for a developer tool (#1)'), hashedEmbedding('Sample: MCP server for a developer tool (#2)')) > 0.7);
    assert.ok(cosine(hashedEmbedding('Model API pricing change'), hashedEmbedding('Quantization guide for consumer GPUs')) < 0.2);
  });

  it('the stand-in archive writes the same layout and refuses path escapes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'farol-arc-'));
    try {
      const a = createLocalArchive({ dir });
      const r = await a.store(['Farol', 'SAMPLE', '2026-12-26', 'sample-20261226T120000Z-abcd'], [{ name: 'brief.md', contentType: 'text/markdown', data: 'hi' }]);
      assert.equal(readFileSync(r.files[0]!.ref, 'utf8'), 'hi');
      assert.equal(r.path, 'Farol/SAMPLE/2026-12-26/sample-20261226T120000Z-abcd');
      await assert.rejects(a.store(['..'], []), ArchiveError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('config: stand-ins by default; gateway routes derived as the Sprites gateway serves them (index by name, Box uploads under /upload)', () => {
    const d = loadConfig({});
    assert.equal(d.stepFour.pinecone, null);
    assert.equal(d.stepFour.box, null);
    assert.equal(d.stepFour.voice, null);
    assert.throws(() => loadConfig({ FAROL_PINECONE_INDEX_URL: 'http://sprite.internal/v1/gateway/pinecone/c1/indexes/farol' }), /needs FAROL_PINECONE_GATEWAY_URL/);
    assert.throws(() => loadConfig({ FAROL_PINECONE_GATEWAY_URL: 'http://sprite.internal/v1/gateway/pinecone/c1', FAROL_PINECONE_INDEX: '../x' }), /index name/);
    const c = loadConfig({
      FAROL_PINECONE_GATEWAY_URL: 'http://sprite.internal/v1/gateway/pinecone/c1',
      FAROL_BOX_GATEWAY_URL: 'http://sprite.internal/v1/gateway/box/c2/',
      FAROL_BOX_FOLDER_ID: '123',
      FAROL_DEEPGRAM_GATEWAY_URL: 'http://sprite.internal/v1/gateway/deepgram/c3',
    });
    assert.equal(c.stepFour.pinecone?.model, 'llama-text-embed-v2');
    assert.equal(c.stepFour.pinecone?.dimension, 1024);
    assert.equal(c.stepFour.pinecone?.indexUrl, 'http://sprite.internal/v1/gateway/pinecone/c1/indexes/farol');
    assert.deepEqual(c.stepFour.box, { apiRoot: 'http://sprite.internal/v1/gateway/box/c2/2.0', uploadRoot: 'http://sprite.internal/v1/gateway/box/c2/upload', rootFolderId: '123' });
    assert.deepEqual(c.stepFour.voice, { gatewayUrl: 'http://sprite.internal/v1/gateway/deepgram/c3', model: 'flux-haley-en', maxWords: 100 });
    const o = loadConfig({ FAROL_PINECONE_GATEWAY_URL: 'http://sprite.internal/v1/gateway/pinecone/c1', FAROL_PINECONE_INDEX_URL: 'http://localhost:9/idx' });
    assert.equal(o.stepFour.pinecone?.indexUrl, 'http://localhost:9/idx');
    assert.throws(() => loadConfig({ FAROL_BOX_FOLDER_ID: '../1' }), /numeric/);
  });
});

describe('connector probes (one cheap call per run that decides connector or stand-in)', () => {
  it('Pinecone probe reads describe_index_stats and checks the dimension; Box probe reads the root folder; binary files upload byte for byte', async () => {
    let dim = 1024;
    const s = await stub(() => (r) => {
      if (r.path.endsWith('/describe_index_stats')) return { status: 200, body: { dimension: dim, namespaces: {} } };
      if (r.path.startsWith('/box/2.0/folders/777')) return { status: 200, body: { id: '777' } };
      if (r.path === '/box/upload/files/content') return { status: 201, body: { entries: [{ id: '9', size: 4 }] } };
      return { status: 503, body: { error: 'down' } };
    });
    try {
      const pc = createPineconeMemory({ inferenceUrl: `${s.base}/pc`, indexUrl: `${s.base}/pc/indexes/farol`, indexName: 'farol', model: 'm', dimension: 1024, http });
      await pc.probe();
      const probe = s.seen.at(-1)!;
      assert.equal(probe.method, 'POST');
      assert.equal(probe.path, '/pc/indexes/farol/describe_index_stats');
      assert.equal(probe.headers['x-pinecone-api-version'], PINECONE_API_VERSION);
      noKeyHeaders(probe);
      dim = 512;
      await assert.rejects(pc.probe(), /dimension 512, expected 1024/);
      const box = createBoxArchive({ apiRoot: `${s.base}/box/2.0`, uploadRoot: `${s.base}/box/upload`, rootFolderId: '777', http });
      await box.probe();
      assert.equal(s.seen.at(-1)!.path, '/box/2.0/folders/777?fields=id');
      noKeyHeaders(s.seen.at(-1)!);
      const down = createBoxArchive({ apiRoot: `${s.base}/nope/2.0`, rootFolderId: '1', http });
      await assert.rejects(down.probe(), /Box probe: .*503/);
      const bytes = new Uint8Array([0, 255, 1, 254]);
      const stored = await box.store([], [{ name: 'brief-audio.wav', contentType: 'audio/wav', data: bytes }]);
      assert.equal(stored.files[0]?.bytes, 4);
      const up = s.seen.at(-1)!.body;
      assert.ok(up.includes(Buffer.from([0, 255, 1, 254])), 'raw bytes in the multipart body');
    } finally {
      await s.close();
    }
  });
});

describe('Box probe waits out the gateway OAuth refresh gap', () => {
  it('retries a 500 oauth_unreachable (bounded), but not any other error', async () => {
    let gapLeft = 2;
    const s = await stub(() => (r) => {
      if (r.path.startsWith('/gap/')) return gapLeft-- > 0 ? { status: 500, body: { error: 'gateway error: :oauth_unreachable' } } : { status: 200, body: { id: '0' } };
      if (r.path.startsWith('/always/')) return { status: 500, body: { error: 'gateway error: :oauth_unreachable' } };
      return { status: 500, body: { error: 'boom' } };
    });
    const waits: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      waits.push(ms);
    };
    try {
      await createBoxArchive({ apiRoot: `${s.base}/gap/2.0`, rootFolderId: '0', http, sleep }).probe();
      assert.deepEqual(waits, [30_000, 30_000]);
      waits.length = 0;
      await assert.rejects(createBoxArchive({ apiRoot: `${s.base}/always/2.0`, rootFolderId: '0', http, sleep }).probe(), /oauth_unreachable.*after 6 attempts/);
      assert.equal(waits.length, 5);
      waits.length = 0;
      await assert.rejects(createBoxArchive({ apiRoot: `${s.base}/other/2.0`, rootFolderId: '0', http, sleep }).probe(), /boom/);
      assert.equal(waits.length, 0);
    } finally {
      await s.close();
    }
  });
});
