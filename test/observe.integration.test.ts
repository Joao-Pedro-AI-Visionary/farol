// Observer + decision table against the SAMPLE simulator over real HTTP.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { runMorning } from '../src/agent.ts';
import { diagnose, outcomesOf } from '../src/diagnose.ts';
import { createHorizonAdmin } from '../src/horizon/admin.ts';
import { createHorizonReader } from '../src/horizon/reader.ts';
import { observe } from '../src/observe.ts';
import { RunStore } from '../src/store.ts';
import { startSim, type SimFixture } from './support.ts';

// 2026-12-26 09:00 in São Paulo: the 07:30 collection is due and landed.
const NINE_AM = '2026-12-26T12:00:00.000Z';

function observeWith(f: SimFixture, admin: boolean) {
  return observe({
    source: 'SAMPLE',
    reader: f.reader,
    admin: admin ? f.admin : null,
    http: f.http,
    thresholds: f.config.thresholds,
    config: f.config.observe,
    clock: f.clock,
    log: f.log,
  });
}

describe('observe + diagnose against the SAMPLE simulator', () => {
  let f: SimFixture;
  before(async () => {
    f = await startSim(NINE_AM);
  });
  after(async () => {
    await f.close();
  });

  it('labels every simulator response as SAMPLE', async () => {
    const res = await f.http.request('GET', `${f.baseUrl}/api/feed?sort=recent&page_size=5`);
    assert.equal(res.headers.get('x-farol-data'), 'SAMPLE');
  });

  it('diagnoses the undisturbed pipeline as saudavel, by public scan and by admin listing', async () => {
    for (const admin of [false, true]) {
      const obs = await observeWith(f, admin);
      assert.equal(obs.api.reachable, true);
      assert.equal(obs.pending?.method, admin ? 'admin' : 'public-scan');
      assert.equal(obs.pending?.count, 0);
      assert.equal(obs.queueSamples.length, 2);
      const dx = diagnose(obs, f.config.thresholds);
      assert.equal(dx.state, 'saudavel', JSON.stringify(dx.checks));
      assert.equal(dx.ruleId, 'R3');
    }
  });

  it('diagnoses a stalled scorer as fila_pontuacao_travada (R5), not as a collection stall', async () => {
    f.sim.breakPipeline('scoring', { stallAgeMin: 75, healAfterMin: 240 });
    for (const admin of [false, true]) {
      const obs = await observeWith(f, admin);
      const dx = diagnose(obs, f.config.thresholds);
      assert.equal(dx.state, 'fila_pontuacao_travada', JSON.stringify(dx.checks, null, 1));
      assert.equal(dx.ruleId, 'R5');
      const o = outcomesOf(dx.checks);
      assert.equal(o.collection_freshness, 'pass');
      assert.equal(o.unscored_age, 'fail');
      assert.equal(o.queue_trend, 'fail');
      assert.equal(o.scorer_heartbeat, 'fail');
      assert.ok((obs.pending?.count ?? 0) >= 10);
    }
  });

  it('falls back to the public scan when the admin token is rejected, and records why', async () => {
    const wrong = createHorizonAdmin({ mode: 'sample', baseUrl: f.baseUrl, http: f.http, token: 'not-the-sim-token' });
    const obs = await observe({ source: 'SAMPLE', reader: f.reader, admin: wrong, http: f.http, thresholds: f.config.thresholds, config: f.config.observe, clock: f.clock, log: f.log });
    assert.equal(obs.pending?.method, 'public-scan');
    assert.match(obs.api.adminError ?? '', /401.*admin credentials rejected/);
    assert.equal(diagnose(obs, f.config.thresholds).state, 'fila_pontuacao_travada');
    assert.ok(!f.lines.join('\n').includes('not-the-sim-token'), 'a rejected token must not be logged');
  });

  it('runs a full SAMPLE morning without repair: escalates, and logs every check with evidence', async () => {
    const store = new RunStore(f.dataDir, 'SAMPLE');
    const run = await runMorning({
      source: 'SAMPLE',
      trigger: 'manual',
      store,
      observe: { reader: f.reader, admin: f.admin, config: f.config.observe },
      http: f.http,
      thresholds: f.config.thresholds,
      deadlineAfterSlotMin: f.config.deadlineAfterSlotMin,
      clock: f.clock,
      log: f.log,
      repair: null,
    });
    assert.equal(run.outcome, 'escalated');
    assert.equal(run.diagnosis?.state, 'fila_pontuacao_travada');
    assert.equal(run.deadline, null, 'manual runs guard no deadline');
    assert.ok(run.cost.httpRequests > 0);
    assert.deepEqual(store.getRun(run.id), run);
    const log = store.readLog(run.id);
    assert.deepEqual(
      log.filter((e) => e.kind === 'check').map((e) => e.name),
      ['collection_freshness', 'unscored_age', 'queue_trend', 'scorer_heartbeat'],
    );
    assert.equal(log.find((e) => e.kind === 'decision')?.outcome, 'fila_pontuacao_travada');
    assert.ok(log.every((e) => e.runId === run.id));
  });
});

describe('observe + diagnose: collector stall and outage', () => {
  it('diagnoses a missed collection as coleta_parada (R2)', async () => {
    const f = await startSim(NINE_AM);
    try {
      f.sim.breakPipeline('collection', { stallAgeMin: 75, healAfterMin: 240 });
      const obs = await observeWith(f, true);
      const dx = diagnose(obs, f.config.thresholds);
      assert.equal(dx.state, 'coleta_parada', JSON.stringify(dx.checks, null, 1));
      assert.equal(dx.ruleId, 'R2');
      assert.equal(dx.repairable, false);
    } finally {
      await f.close();
    }
  });

  it('diagnoses an unreachable API as indeterminado (R1) instead of guessing', async () => {
    const f = await startSim(NINE_AM);
    const deadReader = createHorizonReader('http://127.0.0.1:9', f.http);
    try {
      const obs = await observe({ source: 'SAMPLE', reader: deadReader, admin: null, http: f.http, thresholds: f.config.thresholds, config: f.config.observe, clock: f.clock, log: f.log });
      assert.equal(obs.api.reachable, false);
      const dx = diagnose(obs, f.config.thresholds);
      assert.equal(dx.state, 'indeterminado');
      assert.equal(dx.ruleId, 'R1');
    } finally {
      await f.close();
    }
  });
});
