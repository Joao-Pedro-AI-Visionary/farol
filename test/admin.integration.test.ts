// The admin client against the simulator (same contract as horizon-go
// fallback.go) and against hostile servers.

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { AdminError, createHorizonAdmin } from '../src/horizon/admin.ts';
import { HttpError } from '../src/http.ts';
import { startSim, type SimFixture } from './support.ts';

describe('Horizon admin client', () => {
  let f: SimFixture;
  before(async () => {
    f = await startSim('2026-12-26T12:00:00.000Z');
    f.sim.breakPipeline('scoring', { stallAgeMin: 75, healAfterMin: 240 });
  });
  after(async () => {
    await f.close();
  });

  it('lists pending items in id order, honouring the limit', async () => {
    const all = await f.admin.listPending(100);
    assert.ok(all.length >= 10);
    assert.deepEqual(all.map((p) => p.id), [...all.map((p) => p.id)].sort((a, b) => a - b));
    assert.equal((await f.admin.listPending(3)).length, 3);
    await assert.rejects(f.admin.listPending(0), AdminError);
    await assert.rejects(f.admin.listPending(101), AdminError);
  });

  it('is rejected with the wrong token, and says so', async () => {
    const wrong = createHorizonAdmin({ mode: 'sample', baseUrl: f.baseUrl, http: f.http, token: 'wrong-token-value' });
    await assert.rejects(wrong.listPending(5), (e: unknown) => e instanceof AdminError && e.status === 401 && /credentials rejected/.test(e.message));
  });

  it('saves a valid analysis once; a second save is a no-op (score IS NULL guard)', async () => {
    const [first] = await f.admin.listPending(1);
    assert.ok(first);
    const a = { score: 6, reason: 'r', summary: 's', tags: ['x'] };
    assert.deepEqual(await f.admin.saveScore(first.id, a), { saved: true });
    assert.deepEqual(await f.admin.saveScore(first.id, a), { saved: false });
  });

  it('gets a 400 for an analysis the pipeline parser rejects', async () => {
    const [p] = await f.admin.listPending(1);
    assert.ok(p);
    await assert.rejects(f.admin.saveScore(p.id, { score: 42, reason: '', summary: '', tags: [] }), (e: unknown) => e instanceof AdminError && e.status === 400);
  });

  it('refuses unsafe transports and mismatched credential modes', () => {
    assert.throws(() => createHorizonAdmin({ mode: 'env-token', baseUrl: 'http://horizon.example.com', http: f.http, token: 'abcdef123' }), /plain http/);
    assert.throws(() => createHorizonAdmin({ mode: 'gateway', baseUrl: 'https://evil.example.com', http: f.http }), /sprite.internal/);
    assert.throws(() => createHorizonAdmin({ mode: 'gateway', baseUrl: 'http://sprite.internal/v1/gateway/x/y', http: f.http, token: 'abcdef123' }), /must not hold a token/);
    assert.throws(() => createHorizonAdmin({ mode: 'env-token', baseUrl: 'https://horizon.example.com', http: f.http }), /needs a token/);
    assert.ok(createHorizonAdmin({ mode: 'gateway', baseUrl: 'http://sprite.internal/v1/gateway/custom_api/c1', http: f.http }));
  });

  it('never follows a redirect (which could carry the token elsewhere) and never logs the token', async () => {
    let hits = 0;
    const evil: Server = createServer((_req, res) => {
      hits++;
      res.writeHead(302, { location: 'https://attacker.example.com/steal' });
      res.end();
    });
    await new Promise<void>((r) => evil.listen(0, '127.0.0.1', r));
    const a = evil.address();
    if (a === null || typeof a === 'string') throw new Error('no port');
    const token = 'redirect-test-token-9876';
    try {
      const admin = createHorizonAdmin({ mode: 'env-token', baseUrl: `http://127.0.0.1:${a.port}`, http: f.http, token });
      await assert.rejects(admin.listPending(5), (e: unknown) => e instanceof HttpError && e.kind === 'redirect');
      assert.equal(hits, 1);
      assert.ok(!f.lines.join('\n').includes(token));
    } finally {
      await new Promise<void>((r) => evil.close(() => r()));
    }
  });
});
