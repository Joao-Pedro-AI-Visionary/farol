// Build step 4 end to end against the SAMPLE simulator over real HTTP, with the
// local stand-ins for Pinecone and Box (the same interfaces the partner
// clients implement): incident recall and recurrence, the deduped brief, the
// next-day self-grade (right and wrong calls), the archive, and the rule that
// no follow-up failure can change a diagnosis or a repair.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { runMorning, type RepairFn } from '../src/agent.ts';
import { createLocalArchive, type DocumentArchive } from '../src/archive/archive.ts';
import { createLocalStateCheckpointer } from '../src/checkpoint.ts';
import type { MorningRun } from '../src/domain.ts';
import { createFollowups, namespaces } from '../src/followup.ts';
import { cosine, createLocalMemory, type VectorMemory } from '../src/memory/memory.ts';
import { createRepair } from '../src/repair.ts';
import { createSampleHeuristicScorer } from '../src/scorer.ts';
import type { BreakMode } from '../src/sim/world.ts';
import { RunStore } from '../src/store.ts';
import { HOUR_MS } from '../src/time.ts';
import { fixWavHeader, type VoiceBackend } from '../src/voice/voice.ts';
import { startSim, type SimFixture } from './support.ts';

const NINE_AM = '2026-12-26T12:00:00.000Z';

interface World {
  readonly f: SimFixture;
  readonly store: RunStore;
  readonly memory: VectorMemory;
  run(opts?: {
    mode?: BreakMode;
    repair?: boolean;
    memory?: VectorMemory;
    archive?: DocumentArchive;
    memoryFallback?: VectorMemory;
    archiveFallback?: DocumentArchive;
    voice?: VoiceBackend;
    briefSize?: number;
  }): Promise<MorningRun>;
}

async function world(fn: (w: World) => Promise<void>): Promise<void> {
  const f = await startSim(NINE_AM);
  try {
    const store = new RunStore(f.dataDir, 'SAMPLE');
    const memory = createLocalMemory({ dir: join(store.root, 'memory') });
    const archive = createLocalArchive({ dir: join(store.root, 'archive') });
    const repair: RepairFn = createRepair({
      source: 'SAMPLE',
      admin: f.admin,
      reader: f.reader,
      scorer: createSampleHeuristicScorer(),
      checkpointers: [createLocalStateCheckpointer({ stateDir: store.stateDir, checkpointsDir: join(store.root, 'checkpoints'), clock: f.clock })],
      stateDir: store.stateDir,
      config: f.config.repair,
      clock: f.clock,
      log: f.log,
    });
    await fn({
      f,
      store,
      memory,
      run: async (o = {}) => {
        if (o.mode) f.sim.breakPipeline(o.mode, { stallAgeMin: 75, healAfterMin: 240 });
        const followups = createFollowups({
          source: 'SAMPLE',
          memory: o.memory ?? memory,
          archive: o.archive ?? archive,
          ...(o.memoryFallback ? { memoryFallback: o.memoryFallback } : {}),
          ...(o.archiveFallback ? { archiveFallback: o.archiveFallback } : {}),
          ...(o.voice ? { voice: o.voice } : {}),
          reader: f.reader,
          store,
          thresholds: f.config.thresholds,
          config: { ...f.config.stepFour.followup, ...(o.briefSize ? { briefSize: o.briefSize } : {}) },
          scanMissLimit: f.config.observe.scanMissLimit,
        });
        return runMorning({
          source: 'SAMPLE',
          trigger: 'manual',
          store,
          observe: { reader: f.reader, admin: f.admin, config: f.config.observe },
          http: f.http,
          thresholds: f.config.thresholds,
          deadlineAfterSlotMin: f.config.deadlineAfterSlotMin,
          clock: f.clock,
          log: f.log,
          repair: o.repair === false ? null : repair,
          followups,
        });
      },
    });
  } finally {
    await f.close();
  }
}

describe('memory, brief, self-grade and archive (SAMPLE simulator, local stand-ins)', () => {
  it('briefs the best stories first, drops duplicates, archives the run, and never repeats a briefed story', async () => {
    await world(async ({ f, store, memory, run }) => {
      const a = await run({ briefSize: 12 });
      assert.equal(a.outcome, 'healthy');
      assert.equal(a.recall, null, 'a healthy run is not an incident');
      const b = a.brief;
      assert.ok(b && b.confident, b?.reason);
      assert.equal(b.stories.length, 12);
      assert.ok(b.candidates >= b.stories.length + b.skipped.length);
      const scores = b.stories.map((s) => s.score);
      assert.deepEqual(scores, [...scores].sort((x, y) => y - x), 'best story first, by the pipeline score');
      // No two briefed stories are the same story, by the memory's own embedding.
      const vs = await memory.embed(b.stories.map((s) => `${s.title}. ${s.summary}`), 'passage');
      for (let i = 0; i < vs.length; i++) for (let j = i + 1; j < vs.length; j++) assert.ok(cosine(vs[i]!, vs[j]!) < memory.duplicateSimilarity);
      const kept = new Set(b.stories.map((s) => s.itemId));
      for (const s of b.skipped.filter((x) => x.duplicateOf.where === 'this-brief')) assert.ok(kept.has(s.duplicateOf.itemId));
      assert.ok(b.skipped.some((s) => s.duplicateOf.where === 'this-brief'), 'the simulator re-reports some stories, and the brief caught at least one');

      assert.equal(a.archive?.backend, 'local-standin');
      assert.deepEqual(a.archive?.files.map((x) => x.name), ['brief.md', 'incident-report.md', 'decision-log.jsonl', 'run.json']);
      assert.equal(a.archive?.path, `Farol/SAMPLE/${a.morning}/${a.id}`);
      const briefMd = readFileSync(a.archive!.files[0]!.ref, 'utf8');
      assert.match(briefMd, /SAMPLE data/);
      assert.ok(briefMd.includes(b.stories[0]!.title));
      const logLines = readFileSync(a.archive!.files[2]!.ref, 'utf8').trim().split('\n');
      assert.ok(logLines.some((l) => JSON.parse(l).kind === 'brief'));
      assert.ok(existsSync(join(store.root, 'memory', `${namespaces('SAMPLE').stories}.json`)));
      assert.ok((a.cost.connectorRequests ?? -1) === 0, 'the stand-ins make no connector requests');

      f.clock.advance(HOUR_MS);
      const c = await run();
      assert.ok(c.brief?.confident);
      const again = c.brief.stories.filter((s) => kept.has(s.itemId));
      assert.deepEqual(again, [], 'a story briefed an hour ago is not briefed again');
      assert.ok(c.brief.skipped.some((s) => s.duplicateOf.where === 'memory' && kept.has(s.itemId)));
      assert.deepEqual(c.followupErrors, []);
    });
  });

  it('recalls similar incidents, and escalates the third stall in a week even though its repair verified', async () => {
    await world(async ({ f, store, run }) => {
      const first = await run({ mode: 'scoring' });
      assert.equal(first.outcome, 'repaired');
      assert.equal(first.recall?.matches.length, 0);
      assert.equal(first.recall?.recurring, false);
      assert.equal(first.escalation, null);
      assert.equal(first.brief?.confident, true, 'a verified repair vouches for the feed');

      f.clock.advance(5 * HOUR_MS);
      const second = await run({ mode: 'scoring' });
      assert.equal(second.outcome, 'repaired');
      assert.equal(second.recall?.matches[0]?.runId, first.id);
      assert.equal(second.recall?.recurrences, 1);
      assert.equal(second.recall?.recurring, false);
      assert.equal(second.escalation, null);

      f.clock.advance(5 * HOUR_MS);
      const third = await run({ mode: 'scoring' });
      assert.equal(third.outcome, 'repaired', 'memory never changes the repair outcome');
      assert.equal(third.recall?.recurrences, 2);
      assert.equal(third.recall?.recurring, true);
      assert.match(third.escalation?.reason ?? '', /keeps coming back/);
      assert.ok(third.escalation?.actions.some((x) => x.includes(first.id) || x.includes(second.id)));
      const recallLog = store.readLog(third.id).find((e) => e.kind === 'memory' && e.name === 'recall');
      assert.equal(recallLog?.outcome, 'recurring');
      const report = readFileSync(third.archive!.files[1]!.ref, 'utf8');
      assert.match(report, /Memory: similar past incidents/);
      assert.match(report, /recurring: yes/);
    });
  });

  it('gives no confident brief when the repair rolled back, and stores no story from it', async () => {
    await world(async ({ store, run }) => {
      const r = await run({ mode: 'scoring+projection' });
      assert.equal(r.outcome, 'rolled_back');
      assert.equal(r.brief?.confident, false);
      assert.deepEqual(r.brief?.stories, []);
      assert.match(r.brief?.reason ?? '', /rolled back/);
      assert.equal(existsSync(join(store.root, 'memory', `${namespaces('SAMPLE').stories}.json`)), false);
      assert.ok(existsSync(join(store.root, 'memory', `${namespaces('SAMPLE').incidents}.json`)), 'the failed incident is remembered');
    });
  });

  it('grades a right call the next day: a stall it repaired, and its best-story pick', async () => {
    await world(async ({ f, memory, run }) => {
      const a = await run({ mode: 'scoring' });
      assert.equal(a.diagnosis?.state, 'fila_pontuacao_travada');
      assert.equal(a.selfGrade, null, 'nothing is old enough to grade yet');
      f.clock.advance(24 * HOUR_MS);
      const b = await run();
      const g = b.selfGrade;
      assert.ok(g, 'the next-day run graded the earlier call');
      assert.equal(g.gradedRunId, a.id);
      assert.equal(g.call.grade, 'correct', g.call.why);
      assert.equal(g.call.evidence['hindsight_state'], 'fila_pontuacao_travada');
      assert.ok(Number(g.call.evidence['rescued_by_farol']) > 0);
      assert.ok(g.pick && ['held', 'close', 'missed'].includes(g.pick.grade), JSON.stringify(g.pick));
      assert.equal(g.pick.evidence['pick_item'], a.brief?.stories[0]?.itemId);
      // The grade is attached to the graded incident in memory, where the next recall will see it.
      const [v] = await memory.embed([a.recall!.query], 'passage');
      const stored = (await memory.query(namespaces('SAMPLE').incidents, v!, 5, { kind: 'incident' })).find((m) => m.metadata['run_id'] === a.id);
      assert.equal(stored?.metadata['grade'], 'correct');
      // A call is graded once.
      f.clock.advance(HOUR_MS);
      const c = await run();
      assert.notEqual(c.selfGrade?.gradedRunId, a.id);
    });
  });

  it('grades a wrong call as wrong: a "healthy" call made while the scorer was dead', async () => {
    await world(async ({ f, store, run }) => {
      const a = await run({ mode: 'scoring', repair: false });
      assert.equal(a.diagnosis?.state, 'fila_pontuacao_travada');
      // Forge the mistake: the record now says Farol called it healthy and did nothing.
      const forged: MorningRun = { ...a, diagnosis: { ...a.diagnosis!, state: 'saudavel', ruleId: 'R3' }, outcome: 'healthy', escalation: null };
      store.saveRun(forged);
      f.clock.advance(24 * HOUR_MS);
      const b = await run();
      const g = b.selfGrade;
      assert.equal(g?.gradedRunId, a.id);
      assert.equal(g?.call.grade, 'wrong', g?.call.why);
      assert.equal(g?.call.evidence['hindsight_state'], 'fila_pontuacao_travada');
      assert.match(g?.call.why ?? '', /Hindsight disagrees/);
      assert.ok(Number(g?.call.evidence['waited_too_long']) > 0);
    });
  });

  it('grades a collection stall as correct once the collector is back', async () => {
    await world(async ({ f, run }) => {
      const a = await run({ mode: 'collection' });
      assert.equal(a.diagnosis?.state, 'coleta_parada');
      assert.equal(a.brief?.confident, false);
      f.clock.advance(24 * HOUR_MS);
      const b = await run();
      assert.equal(b.selfGrade?.gradedRunId, a.id);
      assert.equal(b.selfGrade?.call.grade, 'correct', b.selfGrade?.call.why);
      assert.equal(b.selfGrade?.call.evidence['collected_after_slot'], false);
      assert.equal(b.selfGrade?.pick, null, 'no confident brief, no pick to grade');
    });
  });

  it('a memory or archive failure is recorded and changes neither the diagnosis nor the repair', async () => {
    await world(async ({ f, memory, run }) => {
      const broken: VectorMemory = {
        ...memory,
        embed: async () => {
          throw new Error('Pinecone embed: HTTP 503');
        },
      };
      const brokenArchive: DocumentArchive = {
        backend: 'box',
        description: 'failing test double',
        requests: 0,
        probe: async () => {},
        store: async () => {
          throw new Error('Box upload brief.md: HTTP 500');
        },
      };
      const r = await run({ mode: 'scoring', memory: broken, archive: brokenArchive });
      assert.equal(r.diagnosis?.state, 'fila_pontuacao_travada');
      assert.equal(r.outcome, 'repaired');
      assert.equal(r.recall, null);
      assert.equal(r.brief, null);
      assert.equal(r.archive, null);
      assert.equal(r.escalation, null);
      assert.ok(r.followupErrors.some((e) => e.startsWith('recall: Pinecone embed')));
      assert.ok(r.followupErrors.some((e) => e.startsWith('brief:')));
      assert.ok(r.followupErrors.some((e) => e.startsWith('archive: Box upload')));
      assert.ok(r.finishedAt !== null);
      f.clock.advance(HOUR_MS);
      const ok = await run();
      assert.deepEqual(ok.followupErrors, []);
    });
  });
  it('connector legs: a gateway that does not answer its probe sends that run to the labeled stand-in, and the run says so', async () => {
    await world(async ({ f, store, memory, run }) => {
      const deadPinecone: VectorMemory = {
        ...memory,
        backend: 'pinecone',
        description: 'Pinecone test double',
        probe: async () => {
          throw new Error('Pinecone describe_index_stats: network error');
        },
        embed: async () => {
          throw new Error('must not be called after a failed probe');
        },
      };
      const box: DocumentArchive = { ...createLocalArchive({ dir: join(store.root, 'box-double') }), backend: 'box', description: 'Box test double' };
      const r = await run({ memory: deadPinecone, memoryFallback: memory, archive: box, archiveFallback: createLocalArchive({ dir: join(store.root, 'unused') }) });
      assert.deepEqual(r.followupErrors, []);
      const legs = Object.fromEntries((r.connectors ?? []).map((l) => [l.leg, l]));
      assert.equal(legs['memory']?.path, 'standin');
      assert.match(legs['memory']?.reason ?? '', /^fallback, Pinecone gateway did not answer the probe: .*network error/);
      assert.equal(legs['archive']?.path, 'connector');
      assert.equal(legs['archive']?.reason, null);
      assert.equal(legs['voice']?.path, 'off');
      assert.equal(r.brief?.memoryBackend, 'local-standin');
      assert.equal(r.archive?.backend, 'box');
      const log = store.readLog(r.id).find((e) => e.name === 'connectors');
      assert.ok(log, 'the path is in the decision log');
      assert.match(log.summary, /Pinecone: local stand-in \(fallback/);
      // The next run probes again: once the gateway answers, the connector is back.
      f.clock.advance(HOUR_MS);
      const healthyPinecone: VectorMemory = { ...memory, backend: 'pinecone', description: 'Pinecone test double', probe: async () => {} };
      const r2 = await run({ memory: healthyPinecone, memoryFallback: memory, archive: box });
      assert.equal(r2.connectors?.find((l) => l.leg === 'memory')?.path, 'connector');
    });
  });

  it('audio brief: the confident brief is read aloud, kept for the control room and archived next to the brief', async () => {
    await world(async ({ store, run }) => {
      const spoken: string[] = [];
      const wav = (seconds: number): Uint8Array => {
        const b = Buffer.alloc(44 + seconds * 48_000);
        b.write('RIFF', 0, 'ascii');
        b.writeUInt32LE(0x7fffff00, 4);
        b.write('WAVEfmt ', 8, 'ascii');
        b.writeUInt32LE(16, 16);
        b.writeUInt16LE(1, 20);
        b.writeUInt16LE(1, 22);
        b.writeUInt32LE(24_000, 24);
        b.writeUInt32LE(48_000, 28);
        b.writeUInt16LE(2, 32);
        b.writeUInt16LE(16, 34);
        b.write('data', 36, 'ascii');
        b.writeUInt32LE(0x7fffff00, 40);
        return new Uint8Array(b);
      };
      const voice: VoiceBackend = {
        service: 'deepgram',
        model: 'flux-test-en',
        description: 'Deepgram test double',
        requests: 0,
        speak: async (text) => {
          spoken.push(text);
          const data = fixWavHeader(wav(3));
          return { data, contentType: 'audio/wav', seconds: 3 };
        },
      };
      const r = await run({ voice });
      assert.equal(r.brief?.confident, true);
      assert.equal(spoken.length, 1);
      assert.ok(r.audio);
      assert.equal(r.audio.seconds, 3);
      assert.ok(r.audio.words <= 150, `script of ${r.audio.words} words`);
      const first = r.brief?.stories[0];
      assert.ok(first);
      assert.ok(spoken[0]!.indexOf(first.title.replace(/[*_`#>|[\]{}~^]/g, '').slice(0, 20)) > 0, 'best story is read first');
      assert.match(spoken[0]!, /sample data from the simulator/);
      const local = join(store.root, 'audio', `${r.id}.wav`);
      assert.ok(existsSync(local));
      assert.equal(readFileSync(local).readUInt32LE(40), 3 * 48_000, 'WAV data size rewritten to the real size');
      assert.ok(r.archive?.files.some((x) => x.name === 'brief-audio.wav' && x.bytes === 44 + 3 * 48_000));
      assert.equal(r.connectors?.find((l) => l.leg === 'voice')?.path, 'connector');
    });
  });

  it('audio brief: no confident brief means nothing is read aloud; a voice failure is a follow-up error only', async () => {
    await world(async ({ run }) => {
      let calls = 0;
      const voice: VoiceBackend = {
        service: 'deepgram',
        model: 'flux-test-en',
        description: 'Deepgram test double',
        requests: 0,
        speak: async () => {
          calls++;
          throw new Error('Deepgram v2/speak: HTTP 503');
        },
      };
      const stalled = await run({ mode: 'scoring', repair: false, voice });
      assert.notEqual(stalled.brief?.confident, true);
      assert.equal(calls, 0);
      assert.equal(stalled.audio, null);
      const healthy = await run({ voice });
      assert.equal(calls, 1);
      assert.equal(healthy.audio, null);
      assert.equal(healthy.outcome, 'repaired', 'the stall left by the first run is repaired, and the voice failure changes nothing');
      assert.equal(healthy.brief?.confident, true);
      assert.ok(healthy.followupErrors.some((e) => /audio brief: Deepgram v2\/speak: HTTP 503/.test(e)));
      assert.ok(healthy.archive && !healthy.archive.files.some((x) => x.name === 'brief-audio.wav'));
    });
  });
});
