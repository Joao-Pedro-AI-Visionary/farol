import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createLocalStateCheckpointer, createSpriteCheckpointer, parseSpriteCheckpointId } from '../src/checkpoint.ts';
import { loadConfig } from '../src/config.ts';
import { systemClock } from '../src/time.ts';
import { statsOf, verifyDistribution, verifyPostCommit } from '../src/verify.ts';

const POLICY = loadConfig({}).repair.distribution;
// A 7-day baseline shaped like the real feed: mean ~5.2.
const BASELINE = Array.from({ length: 200 }, (_, i) => [3, 4, 5, 5, 6, 6, 7, 8][i % 8] ?? 5);

describe('pre-commit distribution check', () => {
  it('passes a batch that looks like the last 7 days', () => {
    const v = verifyDistribution([4, 6, 5, 7, 5, 6, 3, 5], BASELINE, POLICY);
    assert.equal(v.passed, true, JSON.stringify(v.checks));
  });
  it('fails a batch of identical scores (a broken model), even at a plausible value', () => {
    const v = verifyDistribution([5, 5, 5, 5, 5, 5], BASELINE, POLICY);
    assert.equal(v.passed, false);
    assert.deepEqual(v.checks.filter((c) => !c.passed).map((c) => c.id), ['batch_spread']);
  });
  it('fails a batch whose mean drifted beyond the tolerance', () => {
    const v = verifyDistribution([9, 10, 9, 8, 10, 9, 9, 10], BASELINE, POLICY);
    assert.equal(v.passed, false);
    assert.ok(v.checks.some((c) => c.id === 'batch_mean' && !c.passed));
  });
  it('widens the tolerance for tiny batches instead of rejecting honest noise', () => {
    assert.equal(verifyDistribution([8], BASELINE, POLICY).passed, true, 'one 8 against a mean of 5.5 is within 3 sd');
  });
  it('refuses to verify (and so to write) with too small a baseline', () => {
    const v = verifyDistribution([5, 6, 4], [5, 6], POLICY);
    assert.equal(v.passed, false);
    assert.ok(v.checks.some((c) => c.id === 'baseline_size' && !c.passed));
  });
  it('computes sample statistics', () => {
    const s = statsOf([2, 4, 4, 4, 5, 5, 7, 9]);
    assert.equal(s.mean, 5);
    assert.equal(Math.round(s.sd * 1000) / 1000, 2.138);
  });
});

describe('post-commit verification', () => {
  const now = new Date('2026-12-26T12:00:00Z');
  const staged = new Map([[1, 6], [2, 7], [3, 4]]);
  const stored = (status: string, score = 6) => ({ score, status, publishedAt: '2026-12-26T08:00:00Z' });

  it('passes when stored = staged, the queue is clear and every item reached the feed or was marked duplicate', () => {
    const v = verifyPostCommit({ written: [1, 2, 3], staged, pendingAfter: [9], stored: new Map([[1, stored('deduped')], [2, stored('deduped', 7)], [3, stored('duplicate', 4)]]), feedIds: new Set([1, 2]), now });
    assert.equal(v.passed, true, JSON.stringify(v.checks));
  });
  it('fails when items are stuck before projection', () => {
    const v = verifyPostCommit({ written: [1, 2], staged, pendingAfter: [], stored: new Map([[1, stored('scored')], [2, stored('deduped', 7)]]), feedIds: new Set([2]), now });
    assert.deepEqual(v.checks.filter((c) => !c.passed).map((c) => c.id), ['written_in_feed']);
  });
  it('fails when the stored score differs from the staged one, or an item is still queued', () => {
    const v = verifyPostCommit({ written: [1, 2], staged, pendingAfter: [2], stored: new Map([[1, stored('deduped', 9)], [2, null]]), feedIds: new Set([1]), now });
    assert.deepEqual(v.checks.filter((c) => !c.passed).map((c) => c.id), ['written_left_queue', 'stored_matches_staged', 'written_in_feed']);
  });
});

describe('checkpoints', () => {
  it('local-state: snapshot, then restore exactly, and prune to the keep limit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'farol-cp-'));
    try {
      const stateDir = join(root, 'state');
      mkdirSync(stateDir);
      writeFileSync(join(stateDir, 'a.json'), 'before');
      const cp = createLocalStateCheckpointer({ stateDir, checkpointsDir: join(root, 'checkpoints'), clock: systemClock, keep: 2 });
      const ref = await cp.create('x');
      writeFileSync(join(stateDir, 'a.json'), 'after');
      writeFileSync(join(stateDir, 'staging.json'), 'partial');
      assert.deepEqual(await cp.restore(ref), { restored: true, detail: `state/ restored from ${ref.id}` });
      assert.equal(readFileSync(join(stateDir, 'a.json'), 'utf8'), 'before');
      assert.equal(existsSync(join(stateDir, 'staging.json')), false);
      assert.equal((await cp.restore({ ...ref, id: '../../etc' })).restored, false, 'ids are validated');
      await cp.create('y');
      await cp.create('z');
      assert.equal((await cp.restore(ref)).restored, false, 'the oldest checkpoint was pruned');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('sprite: parses the real sprite-env JSON, the short form, and rejects output without a version', () => {
    // Captured from the real Sprite on 2026-12-26 (volume id shortened).
    const real = '{"checkpoint_id":"cp:czItdXB6:v1","drives":[{"checkpoint_id":null,"id":"cp:czItdXB6:v1","local_id":"v1","volume_id":"s2-upz-rootfs"}],"id":"cp:czItdXB6:v1","type":"checkpoint"}';
    assert.equal(parseSpriteCheckpointId(real), 'v1');
    assert.equal(parseSpriteCheckpointId('{"id":"cp:abc:v12"}'), 'v12');
    assert.equal(parseSpriteCheckpointId('Created checkpoint v3'), 'v3');
    assert.equal(parseSpriteCheckpointId('{"id":"cp:abcv9x"}'), null);
    assert.equal(parseSpriteCheckpointId('ok'), null);
  });

  it('sprite: parses the id printed by sprite-env, surfaces failures, and leaves restore to the operator', async () => {
    const root = mkdtempSync(join(tmpdir(), 'farol-spr-'));
    try {
      const ok = join(root, 'ok.sh');
      writeFileSync(ok, '#!/bin/sh\n[ "$1 $2 $3" = "checkpoints create --comment" ] || exit 9\necho \'{"checkpoint_id":"cp:czItdXB6:v7","drives":[{"id":"cp:czItdXB6:v7","local_id":"v7","volume_id":"s2-x-rootfs"}],"id":"cp:czItdXB6:v7","type":"checkpoint"}\'\n');
      const bad = join(root, 'bad.sh');
      writeFileSync(bad, '#!/bin/sh\necho "409 conflict: not available through the HTTP exec API" >&2\nexit 1\n');
      chmodSync(ok, 0o755);
      chmodSync(bad, 0o755);
      const good = createSpriteCheckpointer({ spriteName: 'farol', clock: systemClock, required: true, bin: ok });
      const ref = await good.create('before scoring repair');
      assert.equal(ref.id, 'v7');
      const r = await good.restore(ref);
      assert.equal(r.restored, false);
      assert.match(r.detail, /fly sprites restore -s farol v7/);
      await assert.rejects(createSpriteCheckpointer({ spriteName: 'farol', clock: systemClock, required: true, bin: bad }).create('x'), /409/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
