import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
    recall: null,
    brief: null,
    selfGrade: null,
    archive: null,
    followupErrors: [],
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
    const voiced: MorningRun = {
      ...fakeRun('LIVE', 'live-20261226T121500Z-bbbb', 'voiced'),
      connectors: [
        { leg: 'memory', service: 'Pinecone', path: 'connector', backend: 'Pinecone index farol', reason: null, probeMs: 160 },
        { leg: 'archive', service: 'Box', path: 'standin', backend: 'local stand-in archive', reason: 'fallback, Box gateway did not answer the probe: timeout', probeMs: 15000 },
        { leg: 'voice', service: 'Deepgram', path: 'connector', backend: 'Deepgram flux-haley-en', reason: null, probeMs: null },
      ],
      audio: { service: 'deepgram', model: 'flux-haley-en', file: 'brief-audio.wav', bytes: 48, seconds: 0, words: 9, stories: 1, script: 'Farol brief <b>x</b>' },
    };
    stores.LIVE.saveRun(voiced);
    mkdirSync(join(stores.LIVE.root, 'audio'), { recursive: true });
    writeFileSync(join(stores.LIVE.root, 'audio', 'live-20261226T121500Z-bbbb.wav'), Buffer.from('RIFF0000WAVE'));
    stores.SAMPLE.saveRun(fakeRun('SAMPLE', 'sample-20261226T120000Z-bbbb', '<script>alert(1)</script>'));
    const graded: MorningRun = {
      ...fakeRun('SAMPLE', 'sample-20261226T125000Z-cccc', 'step four'),
      startedAt: '2026-12-26T12:50:00.000Z',
      recall: { backend: 'local-standin', namespace: 'farol-sample-incidents', query: 'q', matches: [{ runId: 'sample-20261225T120000Z-dddd', at: '2026-12-25T12:00:00.000Z', state: 'fila_pontuacao_travada', outcome: 'repaired', similarity: 0.93, summary: 'Scoring queue stalled by R5', grade: 'correct' }], recurrences: 1, recurring: false, thresholds: { min_similarity: 0.5, window_days: 7, recurring_at: 2 } },
      brief: { confident: true, reason: 'Best 1 of 9 stories.', stories: [{ itemId: 7, title: 'Sample: <b>model</b> story', url: 'javascript:alert(1)', source: 'Sample source A', score: 8, summary: 'sum' }], skipped: [{ itemId: 8, title: 'Sample: dup', duplicateOf: { itemId: 7, title: 'Sample: model story', similarity: 0.9, where: 'this-brief' } }], candidates: 9, window: { from: '2026-12-25T12:50:00.000Z', to: '2026-12-26T12:50:00.000Z' }, memoryBackend: 'local-standin' },
      selfGrade: { gradedRunId: 'sample-20261225T120000Z-dddd', gradedRunAt: '2026-12-25T12:00:00.000Z', gradedAt: '2026-12-26T12:51:00.000Z', call: { state: 'fila_pontuacao_travada', grade: 'correct', why: 'Hindsight agrees.', evidence: { hindsight_state: 'fila_pontuacao_travada' } }, pick: { grade: 'missed', why: 'Item 9 scored 9.', evidence: {} } },
      archive: { backend: 'local-standin', folder: '/x', path: 'Farol/SAMPLE/2026-12-26/sample-20261226T125000Z-cccc', files: [{ name: 'brief.md', bytes: 120, ref: '/x/brief.md' }] },
    };
    stores.SAMPLE.saveRun(graded);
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

  it('shows memory, the brief, the self-grade and the archive, labeled by backend and escaped', async () => {
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /Self-grades: 1 correct, 0 wrong, 0 unverifiable; best-story picks 0 held of 1/);
    assert.match(html, /<h4>Memory<\/h4>/);
    assert.match(html, /that call was graded correct/);
    assert.match(html, /local stand-in/);
    assert.match(html, /Connector paths: not recorded/);
    assert.ok(html.includes('Sample: &lt;b&gt;model&lt;/b&gt; story'));
    assert.ok(!html.includes('javascript:alert'), 'non-http story links are dropped');
    assert.match(html, /was <strong>correct<\/strong>/);
    assert.match(html, /Best-story pick: <strong>missed<\/strong>/);
    assert.match(html, /Farol\/SAMPLE\/2026-12-26\/sample-20261226T125000Z-cccc/);
    assert.match(html, /1 duplicate skipped/);
  });

  it('says which path each connector leg took, and serves the audio brief', async () => {
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /<h4>Connector paths this run<\/h4>/);
    assert.match(html, /<strong>Pinecone connector<\/strong>/);
    assert.match(html, /<strong class="warn">local stand-in<\/strong>.*fallback, Box gateway did not answer the probe: timeout/s);
    assert.match(html, /<audio controls preload="none" src="\/api\/runs\/live-20261226T121500Z-bbbb\/audio">/);
    assert.ok(html.includes('Farol brief &lt;b&gt;x&lt;/b&gt;'));
    const res = await fetch(`${base}/api/runs/live-20261226T121500Z-bbbb/audio`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'audio/wav');
    assert.match(res.headers.get('content-security-policy') ?? '', /media-src 'self'/);
    assert.equal(Buffer.from(await res.arrayBuffer()).toString('ascii'), 'RIFF0000WAVE');
    assert.equal((await fetch(`${base}/api/runs/live-20261226T120000Z-aaaa/audio`)).status, 404);
    assert.equal((await fetch(`${base}/api/runs/live-20990101T000000Z-zzzz/audio`)).status, 404);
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
    assert.equal(list.runs.length, 2);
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
