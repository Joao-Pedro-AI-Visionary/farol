// The two scheduled wakes (08:15 and 17:15 America/Sao_Paulo) each guard the
// collection slot they follow, and their deadline is that slot + 75 min.

import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { runMorning } from '../src/agent.ts';
import { RunStore } from '../src/store.ts';
import { startSim, type SimFixture } from './support.ts';

async function scheduledRun(f: SimFixture) {
  return runMorning({
    source: 'SAMPLE',
    trigger: 'automation',
    store: new RunStore(f.dataDir, 'SAMPLE'),
    observe: { reader: f.reader, admin: f.admin, config: f.config.observe },
    http: f.http,
    thresholds: f.config.thresholds,
    deadlineAfterSlotMin: f.config.deadlineAfterSlotMin,
    clock: f.clock,
    log: f.log,
    repair: null,
  });
}

describe('scheduled wakes guard the slot they follow', () => {
  const fixtures: SimFixture[] = [];
  after(async () => {
    for (const f of fixtures) await f.close();
  });

  const cases = [
    { wake: '2026-12-26T11:15:00.000Z', label: '08:15', slot: '2026-12-26T10:30:00.000Z', deadline: '2026-12-26T11:45:00.000Z' },
    { wake: '2026-12-26T20:15:00.000Z', label: '17:15', slot: '2026-12-26T19:30:00.000Z', deadline: '2026-12-26T20:45:00.000Z' },
  ];
  for (const c of cases) {
    it(`the ${c.label} wake guards its slot, is healthy on a sound pipeline and meets the deadline`, async () => {
      const f = await startSim(c.wake);
      fixtures.push(f);
      const run = await scheduledRun(f);
      assert.equal(run.guardedSlot, c.slot);
      assert.equal(run.deadline, c.deadline);
      assert.equal(run.diagnosis?.state, 'saudavel', JSON.stringify(run.diagnosis?.checks));
      assert.equal(run.deadlineMet, true);
    });
  }

  it('a run that finishes after the deadline is recorded as missed', async () => {
    const f = await startSim('2026-12-26T11:15:00.000Z', { FAROL_DEADLINE_AFTER_SLOT_MIN: '45' });
    fixtures.push(f);
    const run = await scheduledRun(f); // the trend window alone pushes it past 08:15
    assert.equal(run.deadline, '2026-12-26T11:15:00.000Z');
    assert.equal(run.deadlineMet, false);
  });
});
