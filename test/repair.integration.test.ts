// The repair loop end to end against the SAMPLE simulator over real HTTP:
// checkpoint -> stage -> verify -> commit -> verify, or rollback + escalate.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { runMorning, type RepairFn } from '../src/agent.ts';
import { createLocalStateCheckpointer, type Checkpointer } from '../src/checkpoint.ts';
import { loadConfig, type RepairConfig } from '../src/config.ts';
import type { DataSource, MorningRun } from '../src/domain.ts';
import { createRepair } from '../src/repair.ts';
import { createSampleHeuristicScorer, type Scorer } from '../src/scorer.ts';
import type { BreakMode } from '../src/sim/world.ts';
import { RunStore } from '../src/store.ts';
import { startSim, type SimFixture } from './support.ts';

const NINE_AM = '2026-12-26T12:00:00.000Z';

const constantScorer = (score: number): Scorer => ({
  kind: 'test:constant',
  score: async () => ({ analysis: { score, reason: 'r', summary: 's', tags: ['t'] }, usage: { promptTokens: 0, completionTokens: 0 }, modelCall: false }),
});
const failingScorer: Scorer = {
  kind: 'test:failing',
  score: async () => {
    throw new Error('model unavailable');
  },
};

interface Scenario {
  readonly mode?: BreakMode;
  readonly scorer?: Scorer | null;
  readonly repair?: Partial<RepairConfig>;
  readonly source?: DataSource;
  readonly checkpointers?: (store: RunStore, f: SimFixture) => Checkpointer[];
  readonly repairSpy?: { called: boolean };
}

interface Result {
  readonly f: SimFixture;
  readonly run: MorningRun;
  readonly store: RunStore;
  readonly pendingBefore: number[];
  readonly pendingAfter: number[];
}

async function scenario(s: Scenario, fn: (r: Result) => void | Promise<void>): Promise<void> {
  const f = await startSim(NINE_AM);
  try {
    if (s.mode) f.sim.breakPipeline(s.mode, { stallAgeMin: 75, healAfterMin: 240 });
    const source = s.source ?? 'SAMPLE';
    const store = new RunStore(f.dataDir, source);
    writeFileSync(join(store.stateDir, 'marker.json'), '{"before":true}');
    const pendingBefore = f.sim.world.pending(f.clock.now(), 100).map((p) => p.id);
    const inner = createRepair({
      source,
      admin: f.admin,
      reader: f.reader,
      scorer: s.scorer === undefined ? createSampleHeuristicScorer() : s.scorer,
      checkpointers: s.checkpointers ? s.checkpointers(store, f) : [createLocalStateCheckpointer({ stateDir: store.stateDir, checkpointsDir: join(store.root, 'checkpoints'), clock: f.clock })],
      stateDir: store.stateDir,
      config: { ...f.config.repair, ...(s.repair ?? {}) },
      clock: f.clock,
      log: f.log,
    });
    const repair: RepairFn = async (ctx) => {
      if (s.repairSpy) s.repairSpy.called = true;
      return inner(ctx);
    };
    const run = await runMorning({
      source,
      trigger: 'manual',
      store,
      observe: { reader: f.reader, admin: f.admin, config: f.config.observe },
      http: f.http,
      thresholds: f.config.thresholds,
      deadlineAfterSlotMin: f.config.deadlineAfterSlotMin,
      clock: f.clock,
      log: f.log,
      repair,
    });
    const pendingAfter = f.sim.world.pending(f.clock.now(), 100).map((p) => p.id);
    await fn({ f, run, store, pendingBefore, pendingAfter });
  } finally {
    await f.close();
  }
}

const stepNames = (run: MorningRun): string[] => run.repair?.steps.map((s) => `${s.step}:${s.status}`) ?? [];

describe('repair loop (SAMPLE simulator, real HTTP)', () => {
  it('repairs a stalled scoring queue, verifies the feed is fresh again, and leaves a clean state', async () => {
    await scenario({ mode: 'scoring' }, ({ f, run, store, pendingBefore, pendingAfter }) => {
      assert.equal(run.diagnosis?.state, 'fila_pontuacao_travada');
      assert.equal(run.outcome, 'repaired', JSON.stringify(run.escalation));
      assert.deepEqual(stepNames(run), ['fence:ok', 'checkpoint:ok', 'list_pending:ok', 'stage:ok', 'pre_commit_verify:ok', 'commit:ok', 'post_commit_verify:ok']);
      const r = run.repair;
      assert.ok(r);
      assert.ok(pendingBefore.length >= 10);
      assert.deepEqual([...r.written].sort((a, b) => a - b), pendingBefore);
      assert.deepEqual(pendingAfter, []);
      assert.equal(r.checkpoints[0]?.kind, 'local-state');
      assert.deepEqual(r.verifications.map((v) => `${v.phase}:${v.passed}`), ['pre_commit:true', 'post_commit:true']);
      assert.equal(r.rolledBack, false);
      assert.deepEqual(r.compensation, []);
      for (const id of r.written) {
        const it = f.sim.world.state.items.find((x) => x.id === id);
        assert.equal(it?.scoredBy, 'fallback');
        assert.ok(it?.status === 'deduped' || it?.status === 'duplicate', `item ${id} reached a terminal status`);
      }
      assert.equal(existsSync(join(store.stateDir, 'staging.json')), false);
      assert.ok(existsSync(join(store.stateDir, 'last-repair.json')));
      const log = store.readLog(run.id);
      assert.ok(log.filter((e) => e.kind === 'repair_step').length >= 7);
      assert.ok(log.some((e) => e.name === 'post_commit.written_in_feed' && e.outcome === 'pass'));
      assert.equal(run.cost.llmCalls, 0, 'the SAMPLE heuristic scorer makes no model call');
    });
  });

  it('blocks a broken model before any write (pre-commit gate) and restores the agent state', async () => {
    await scenario({ mode: 'scoring', scorer: constantScorer(10) }, ({ run, store, pendingBefore, pendingAfter }) => {
      assert.equal(run.outcome, 'rolled_back');
      assert.deepEqual(stepNames(run).slice(-3), ['pre_commit_verify:failed', 'rollback:ok', 'escalate:ok']);
      assert.deepEqual(run.repair?.written, []);
      assert.deepEqual(pendingAfter, pendingBefore, 'nothing was written to the pipeline');
      const pre = run.repair?.verifications[0];
      assert.equal(pre?.passed, false);
      assert.deepEqual(pre?.checks.filter((c) => !c.passed).map((c) => c.id).sort(), ['batch_mean', 'batch_spread']);
      assert.equal(existsSync(join(store.stateDir, 'staging.json')), false, 'rollback removed the staged batch');
      assert.equal(readFileSync(join(store.stateDir, 'marker.json'), 'utf8'), '{"before":true}');
      assert.match(run.escalation?.reason ?? '', /nothing was written/);
    });
  });

  it('rolls back and escalates with the exact written ids when the feed does not recover', async () => {
    await scenario({ mode: 'scoring+projection' }, ({ f, run, store }) => {
      assert.equal(run.outcome, 'rolled_back');
      const r = run.repair;
      assert.ok(r);
      assert.ok(r.written.length > 0);
      assert.deepEqual(r.compensation, r.written);
      assert.equal(r.rolledBack, true);
      const post = r.verifications.find((v) => v.phase === 'post_commit');
      assert.equal(post?.passed, false);
      assert.deepEqual(post?.checks.filter((c) => !c.passed).map((c) => c.id), ['written_in_feed']);
      assert.ok(post?.checks.find((c) => c.id === 'stored_matches_staged')?.passed, 'what was stored is what was staged');
      assert.ok(run.escalation?.actions.some((a) => a.includes(String(r.written[0]))));
      assert.equal(existsSync(join(store.stateDir, 'last-repair.json')), false, 'a failed repair is not recorded as the last good one');
      assert.equal(readFileSync(join(store.stateDir, 'marker.json'), 'utf8'), '{"before":true}');
      const logged = store.readLog(run.id).filter((e) => e.name === 'post_commit.attempt');
      assert.equal(logged.length, f.config.repair.postCommitAttempts, 'it waited and re-checked before giving up');
      assert.equal(store.getRun(run.id)?.outcome, 'rolled_back', 'the audit trail survived the rollback');
    });
  });

  it('honours the batch cap and says the rest waits for the next run', async () => {
    await scenario({ mode: 'scoring', repair: { maxItemsPerRepair: 5 } }, ({ run, pendingBefore, pendingAfter }) => {
      assert.equal(run.outcome, 'repaired');
      assert.equal(run.repair?.written.length, 5);
      assert.equal(pendingAfter.length, pendingBefore.length - 5);
      assert.match(run.escalation?.reason ?? '', /batch cap/);
    });
  });

  it('kill switch: no checkpoint, no model call, no write', async () => {
    await scenario({ mode: 'scoring', repair: { killSwitch: true } }, ({ run, pendingBefore, pendingAfter }) => {
      assert.equal(run.outcome, 'escalated');
      assert.equal(run.repair?.attempted, false);
      assert.deepEqual(stepNames(run), ['fence:failed', 'escalate:ok']);
      assert.deepEqual(pendingAfter, pendingBefore);
    });
  });

  it('LIVE without the explicit opt-in is a dry run: stage and verify, never write', async () => {
    await scenario({ mode: 'scoring', source: 'LIVE', repair: { liveWritesEnabled: false } }, ({ run, pendingBefore, pendingAfter }) => {
      assert.equal(run.outcome, 'escalated');
      assert.ok(stepNames(run).includes('commit:skipped'));
      assert.equal(run.repair?.verifications[0]?.passed, true);
      assert.deepEqual(run.repair?.written, []);
      assert.deepEqual(pendingAfter, pendingBefore);
      assert.match(run.escalation?.reason ?? '', /Dry run/);
    });
  });

  it('never invokes the repair for a collection stall (outside the allowlist)', async () => {
    const spy = { called: false };
    await scenario({ mode: 'collection', repairSpy: spy }, ({ run }) => {
      assert.equal(run.diagnosis?.state, 'coleta_parada');
      assert.equal(spy.called, false);
      assert.equal(run.repair, null);
      assert.equal(run.outcome, 'escalated');
    });
  });

  it('refuses to repair without a recovery point', async () => {
    const broken: Checkpointer = {
      kind: 'sprite',
      required: true,
      create: async () => {
        throw new Error('sprite-env: 409');
      },
      restore: async () => ({ restored: false, detail: '' }),
    };
    await scenario({ mode: 'scoring', checkpointers: () => [broken] }, ({ run, pendingBefore, pendingAfter }) => {
      assert.equal(run.outcome, 'escalated');
      assert.ok(stepNames(run).includes('checkpoint:failed'));
      assert.ok(!stepNames(run).some((s) => s.startsWith('stage')));
      assert.deepEqual(pendingAfter, pendingBefore);
    });
  });

  it('aborts before writing when the scorer fails on most items', async () => {
    await scenario({ mode: 'scoring', scorer: failingScorer }, ({ run, pendingBefore, pendingAfter }) => {
      assert.equal(run.outcome, 'rolled_back');
      assert.ok(stepNames(run).includes('stage:failed'));
      assert.deepEqual(pendingAfter, pendingBefore);
    });
  });

  it('escalates without admin access or without a scorer', async () => {
    await scenario({ mode: 'scoring', scorer: null }, ({ run }) => {
      assert.equal(run.outcome, 'escalated');
      assert.match(run.repair?.steps[0]?.detail ?? '', /No scorer/);
    });
  });
});

describe('repair loop: baseline guard', () => {
  it('makes no model call when the 7-day baseline is too small to verify a batch', async () => {
    let calls = 0;
    const counting: Scorer = { kind: 'llm:test', score: async () => { calls++; throw new Error('should not be called'); } };
    await scenario({ mode: 'scoring', scorer: counting, repair: { distribution: { ...loadConfig({}).repair.distribution, minBaseline: 100_000 } } }, ({ run, pendingBefore, pendingAfter }) => {
      assert.equal(calls, 0);
      assert.equal(run.outcome, 'escalated');
      assert.ok(stepNames(run).includes('stage:skipped'));
      assert.deepEqual(pendingAfter, pendingBefore);
    });
  });
});
