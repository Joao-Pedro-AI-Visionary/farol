import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { loadConfig } from '../src/config.ts';
import type { MorningRun } from '../src/domain.ts';
import { memoryLogger } from '../src/log.ts';
import { RunStore } from '../src/store.ts';
import { createControlRoom } from '../src/web/server.ts';
import { healthyObservation } from './helpers.ts';
import { diagnose } from '../src/diagnose.ts';

function fakeRun(source: 'LIVE' | 'SAMPLE', id: string, note: string): MorningRun {
  const observation = { ...healthyObservation(), source };
  return {
    id,
    source,
    trigger: 'manual',
    morning: '2026-12-26',
    startedAt: '2026-12-26T12:00:00.000Z',
    finishedAt: '2026-12-26T12:01:05.000Z',
    guardedSlot: null,
    deadline: null,
    deadlineMet: null,
    observation,
    diagnosis: diagnose(observation, loadConfig({}).thresholds),
    repair: null,
    outcome: 'healthy',
    escalation: null,
    cost: { httpRequests: 32, llmCalls: 0, promptTokens: 0, completionTokens: 0, durationMs: 65_000 },
    selfGrade: null,
    note,
    error: null,
  };
}

describe('control room', () => {
  let dir: string;
  let server: Server;
  let base: string;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'farol-web-'));
    const stores = { LIVE: new RunStore(dir, 'LIVE'), SAMPLE: new RunStore(dir, 'SAMPLE') };
    stores.LIVE.saveRun(fakeRun('LIVE', 'live-20261226T120000Z-aaaa', 'live note'));
    stores.SAMPLE.saveRun(fakeRun('SAMPLE', 'sample-20261226T120000Z-bbbb', '<script>alert(1)</script>'));
    server = createControlRoom({
      config: loadConfig({}),
      stores,
      log: memoryLogger().logger,
      now: () => new Date('2026-12-26T13:00:00Z'),
      fence: ['fence line'],
      pending: ['pending line'],
      breakIt: null,
      breakCooldownLeftSec: () => 0,
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const a = server.address();
    if (a === null || typeof a === 'string') throw new Error('no port');
    base = `http://127.0.0.1:${a.port}`;
  });
  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('renders both lanes, separately labeled, with the decision table and the fence', async () => {
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    const html = await res.text();
    const live = html.indexOf('<section class="lane" id="live">');
    const sample = html.indexOf('<section class="lane" id="sample">');
    assert.ok(live > 0 && sample > live);
    assert.ok(html.slice(live, sample).includes('live note'));
    assert.ok(!html.slice(live, sample).includes('sample-20261226T120000Z-bbbb'), 'SAMPLE runs never appear in the LIVE lane');
    assert.match(html, /<code>fila_pontuacao_travada<\/code>/);
    assert.match(html, /fence line/);
    assert.ok(!html.includes('<script>alert(1)</script>'), 'run text is HTML-escaped');
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(!html.includes('Break the sample pipeline'), 'no break form when disabled');
  });

  it('serves runs, run records and decision logs as JSON', async () => {
    const list = (await (await fetch(`${base}/api/runs?source=sample`)).json()) as { source: string; runs: MorningRun[] };
    assert.equal(list.source, 'SAMPLE');
    assert.equal(list.runs.length, 1);
    assert.equal((await fetch(`${base}/api/runs?source=both`)).status, 400);
    const run = (await (await fetch(`${base}/api/runs/live-20261226T120000Z-aaaa`)).json()) as MorningRun;
    assert.equal(run.source, 'LIVE');
    assert.equal((await fetch(`${base}/api/runs/live-20261226T120000Z-aaaa/log`)).status, 200);
    assert.equal((await fetch(`${base}/api/runs/nope`)).status, 404);
    assert.equal((await fetch(`${base}/api/decision-table`)).status, 200);
  });

  it('refuses unknown routes and break requests when break-it-now is disabled', async () => {
    assert.equal((await fetch(`${base}/admin`)).status, 404);
    assert.equal((await fetch(`${base}/break`, { method: 'POST', body: 'mode=scoring' })).status, 404);
  });

  it('refuses to store a run in the other source\'s store', () => {
    const s = new RunStore(dir, 'LIVE');
    assert.throws(() => s.saveRun(fakeRun('SAMPLE', 'sample-20261226T120000Z-cccc', '')), /refusing/);
  });
});
