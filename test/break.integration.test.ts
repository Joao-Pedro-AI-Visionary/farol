// Break it now, through the whole app: form POST -> simulated stall -> Farol
// wakes on the SAMPLE pipeline in the background -> diagnosis -> repair ->
// verification, visible in the control room. LIVE is never touched.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createApp, type App } from '../src/app.ts';
import { memoryLogger } from '../src/log.ts';
import { createAppServer, type ServeHandle } from '../src/serve.ts';
import { fakeClock, type FakeClock } from './support.ts';

interface Room {
  readonly app: App;
  readonly handle: ServeHandle;
  readonly base: string;
  readonly clock: FakeClock;
  close(): Promise<void>;
}

async function room(env: Record<string, string> = {}): Promise<Room> {
  const dir = mkdtempSync(join(tmpdir(), 'farol-break-'));
  const clock = fakeClock('2026-12-26T12:00:00.000Z');
  const app = await createApp({ env: { FAROL_DATA_DIR: dir, FAROL_BREAK_COOLDOWN_SEC: '120', ...env }, clock, log: memoryLogger().logger });
  const handle = createAppServer(app);
  await new Promise<void>((r) => handle.server.listen(0, '127.0.0.1', r));
  const a = handle.server.address();
  if (a === null || typeof a === 'string') throw new Error('no port');
  return {
    app,
    handle,
    base: `http://127.0.0.1:${a.port}`,
    clock,
    close: async () => {
      await handle.idle();
      await new Promise<void>((r) => handle.server.close(() => r()));
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const post = (base: string, mode: string): Promise<Response> =>
  fetch(`${base}/break`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `mode=${encodeURIComponent(mode)}` });

describe('break it now (whole app)', () => {
  it('stalls the SAMPLE queue, and Farol diagnoses, repairs and verifies it; LIVE stays untouched', async () => {
    const r = await room();
    try {
      const html0 = await (await fetch(`${r.base}/`)).text();
      assert.match(html0, /Break the sample pipeline<\/button>/);
      const res = await post(r.base, 'scoring');
      assert.equal(res.status, 303);
      assert.equal(res.headers.get('location'), '/#sample');
      await r.handle.idle();
      const [run] = r.app.stores.SAMPLE.listRuns(5);
      assert.ok(run);
      assert.equal(run.trigger, 'break-it-now');
      assert.equal(run.diagnosis?.state, 'fila_pontuacao_travada');
      assert.equal(run.outcome, 'repaired', JSON.stringify(run.escalation));
      assert.match(run.note ?? '', /SAMPLE scorer stalled/);
      assert.equal(r.app.stores.LIVE.listRuns(5).length, 0, 'break-it-now never creates a LIVE run');
      const html = await (await fetch(`${r.base}/`)).text();
      assert.match(html, /Repaired and verified/);
      assert.match(html, /Farol is awake and working on it below/);
      assert.match(html, /Simulator events/);
      assert.match(html, /1 run, 1 repair attempted, 1 verified, 0 rolled back/);
    } finally {
      await r.close();
    }
  });

  it('shows a rollback for the scoring+projection stall and an escalation for a collector stall', async () => {
    const r = await room({ FAROL_BREAK_COOLDOWN_SEC: '0' });
    try {
      await post(r.base, 'scoring+projection');
      await r.handle.idle();
      assert.equal(r.app.stores.SAMPLE.listRuns(1)[0]?.outcome, 'rolled_back');
      r.clock.advance(25 * 60_000); // let the simulated stall heal
      await post(r.base, 'collection');
      await r.handle.idle();
      const latest = r.app.stores.SAMPLE.listRuns(1)[0];
      assert.equal(latest?.diagnosis?.state, 'coleta_parada');
      assert.equal(latest?.outcome, 'escalated');
      assert.equal(latest?.repair, null);
    } finally {
      await r.close();
    }
  });

  it('refuses cross-site posts, and has no action route at all in read-only mode', async () => {
    const r = await room({ FAROL_BREAK_COOLDOWN_SEC: '0' });
    try {
      const hdr = { 'content-type': 'application/x-www-form-urlencoded' };
      const evil = await fetch(`${r.base}/break`, { method: 'POST', redirect: 'manual', headers: { ...hdr, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }, body: 'mode=scoring' });
      assert.equal(evil.status, 403);
      const evilOrigin = await fetch(`${r.base}/break`, { method: 'POST', redirect: 'manual', headers: { ...hdr, origin: 'https://evil.example' }, body: 'mode=scoring' });
      assert.equal(evilOrigin.status, 403);
      assert.equal(r.app.stores.SAMPLE.listRuns(5).length, 0, 'a refused post creates no run');
      const own = await fetch(`${r.base}/break`, { method: 'POST', redirect: 'manual', headers: { ...hdr, origin: r.base, 'sec-fetch-site': 'same-origin' }, body: 'mode=scoring' });
      assert.equal(own.status, 303);
      await r.handle.idle();
      assert.equal(r.app.stores.SAMPLE.listRuns(5).length, 1);
    } finally {
      await r.close();
    }
    const ro = await room({ FAROL_READONLY: 'on' });
    try {
      const html = await (await fetch(`${ro.base}/`)).text();
      assert.doesNotMatch(html, /<form/);
      assert.equal((await post(ro.base, 'scoring')).status, 404);
      assert.equal(ro.app.stores.SAMPLE.listRuns(5).length, 0);
    } finally {
      await ro.close();
    }
  });

  it('public read-only view: no action route exists, the simulator state is read and never written', async () => {
    // The private room breaks the simulator once, so the state file holds a break event.
    const dir = mkdtempSync(join(tmpdir(), 'farol-view-'));
    const priv = await room({ FAROL_DATA_DIR: dir });
    await post(priv.base, 'scoring');
    await priv.close();
    const statePath = join(dir, 'sample', 'sim-state.json');
    const before = readFileSync(statePath, 'utf8');
    const { ino, mtimeMs } = statSync(statePath);

    const ro = await room({ FAROL_DATA_DIR: dir, FAROL_READONLY: 'on' });
    try {
      const page = await fetch(`${ro.base}/`);
      assert.equal(page.status, 200);
      const html = await page.text();
      assert.match(html, /This is the public read-only view/);
      assert.doesNotMatch(html, /<form/);
      assert.doesNotMatch(html, /<button/);
      assert.match(html, /break/i, 'the SAMPLE lane still shows the simulator events read from the state file');
      for (const [method, path] of [['POST', '/break'], ['POST', '/'], ['PUT', '/api/runs'], ['DELETE', '/api/runs'], ['PATCH', '/break']] as const) {
        const r = await fetch(`${ro.base}${path}`, { method, redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'same-origin' }, body: 'mode=scoring' });
        assert.equal(r.status, 404, `${method} ${path}`);
        assert.deepEqual(await r.json(), { error: 'not found' });
      }
      const runs = await fetch(`${ro.base}/api/runs?source=sample`);
      assert.equal(runs.status, 200);
      assert.equal(((await runs.json()) as { runs: unknown[] }).runs.length, 1, 'the private run is visible');
      assert.equal((await fetch(`${ro.base}/api/decision-table`)).status, 200);
    } finally {
      await ro.close();
    }
    try {
      assert.equal(readFileSync(statePath, 'utf8'), before, 'the view never writes the simulator state');
      const after = statSync(statePath);
      assert.deepEqual([after.ino, after.mtimeMs], [ino, mtimeMs], 'not even an identical rewrite');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is rate limited, validates the mode, and is refused under the kill switch', async () => {
    const r = await room();
    try {
      await post(r.base, 'scoring');
      await r.handle.idle();
      const again = await post(r.base, 'scoring');
      assert.equal(again.headers.get('location'), '/#break');
      assert.match(await (await fetch(`${r.base}/`)).text(), /available again in \d+ s/i);
      assert.equal(r.app.stores.SAMPLE.listRuns(10).length, 1, 'the refused break started no run');
      assert.equal((await post(r.base, 'live')).status, 400);
    } finally {
      await r.close();
    }
    const k = await room({ FAROL_KILL_SWITCH: 'on' });
    try {
      assert.match(await (await fetch(`${k.base}/`)).text(), /<button type="submit" disabled>/);
      await post(k.base, 'scoring');
      await k.handle.idle();
      assert.equal(k.app.stores.SAMPLE.listRuns(10).length, 0);
    } finally {
      await k.close();
    }
  });
});
