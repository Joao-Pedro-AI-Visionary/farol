// Verification of a repair, pure functions. Two phases:
//   pre_commit  – the staged scores must look like the pipeline's own last 7 days
//                 before anything is written (the write cannot be undone);
//   post_commit – what Horizon stored must equal what was staged, the items must
//                 have left the queue, and they must reach the feed the video
//                 pipeline reads (frescor restaurado).

import type { DistributionPolicy } from './config.ts';
import type { Verification, VerificationCheck } from './domain.ts';

export interface Stats {
  readonly n: number;
  readonly mean: number;
  readonly sd: number;
}

export function statsOf(values: readonly number[]): Stats {
  const n = values.length;
  if (n === 0) return { n: 0, mean: 0, sd: 0 };
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const variance = n > 1 ? values.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) : 0;
  return { n, mean, sd: Math.sqrt(variance) };
}

const r2 = (x: number): number => Math.round(x * 100) / 100;

export function verifyDistribution(batch: readonly number[], baselineScores: readonly number[], policy: DistributionPolicy): Verification {
  const b = statsOf(batch);
  const base = statsOf(baselineScores);
  const checks: VerificationCheck[] = [];

  const baselineOk = base.n >= policy.minBaseline;
  checks.push({
    id: 'baseline_size',
    passed: baselineOk,
    summary: baselineOk ? `Baseline of ${base.n} scores from the last 7 days.` : `Only ${base.n} scores in the last 7 days; at least ${policy.minBaseline} are needed to verify.`,
    evidence: { baseline_n: base.n, min_baseline: policy.minBaseline },
  });

  const tolerance = Math.max(policy.minMeanTolerance, b.n > 0 ? (policy.sigmaFactor * base.sd) / Math.sqrt(b.n) : Infinity);
  const gap = Math.abs(b.mean - base.mean);
  const meanOk = b.n > 0 && baselineOk && gap <= tolerance;
  checks.push({
    id: 'batch_mean',
    passed: meanOk,
    summary: b.n === 0 ? 'No staged score to compare.' : `Batch mean ${r2(b.mean)} vs 7-day mean ${r2(base.mean)}: gap ${r2(gap)}, allowed ${r2(tolerance)}.`,
    evidence: { batch_n: b.n, batch_mean: r2(b.mean), baseline_mean: r2(base.mean), baseline_sd: r2(base.sd), gap: r2(gap), tolerance: r2(tolerance) },
  });

  const needsSpread = b.n >= policy.minSampleForSpread;
  const spreadOk = !needsSpread || b.sd > 0;
  checks.push({
    id: 'batch_spread',
    passed: spreadOk,
    summary: !needsSpread
      ? `Batch of ${b.n} is below ${policy.minSampleForSpread}, spread not required.`
      : spreadOk
        ? `Scores vary (sd ${r2(b.sd)}).`
        : `All ${b.n} staged scores are identical (${r2(b.mean)}): the model looks broken.`,
    evidence: { batch_sd: r2(b.sd), min_sample_for_spread: policy.minSampleForSpread },
  });

  const inRange = batch.every((s) => Number.isFinite(s) && s >= 0 && s <= 10);
  checks.push({ id: 'range', passed: inRange, summary: inRange ? 'Every score is within 0..10.' : 'A score is outside 0..10.', evidence: {} });

  return { phase: 'pre_commit', passed: checks.every((c) => c.passed), checks };
}

export interface PostCommitInput {
  /** Ids whose save returned saved=true. */
  readonly written: readonly number[];
  readonly staged: ReadonlyMap<number, number>;
  /** Pending ids listed after the writes. */
  readonly pendingAfter: readonly number[];
  /** What Horizon now reports per written id (null = item not found). */
  readonly stored: ReadonlyMap<number, { readonly score: number | null; readonly status: string; readonly publishedAt: string | null } | null>;
  /** Item ids visible in the 7-day feed after the writes. */
  readonly feedIds: ReadonlySet<number>;
  readonly now: Date;
}

export function verifyPostCommit(input: PostCommitInput): Verification {
  const checks: VerificationCheck[] = [];
  const stillPending = input.written.filter((id) => input.pendingAfter.includes(id));
  checks.push({
    id: 'written_left_queue',
    passed: stillPending.length === 0,
    summary: stillPending.length === 0 ? `All ${input.written.length} written items left the scoring queue.` : `${stillPending.length} written items are still in the queue.`,
    evidence: { written: input.written.length, still_pending: stillPending.join(',') || null },
  });

  const mismatched = input.written.filter((id) => {
    const s = input.stored.get(id);
    return !s || s.score === null || Math.abs(s.score - (input.staged.get(id) ?? Number.NaN)) > 1e-9;
  });
  checks.push({
    id: 'stored_matches_staged',
    passed: mismatched.length === 0,
    summary: mismatched.length === 0 ? 'Horizon stored exactly the staged scores.' : `${mismatched.length} stored scores differ from what was staged.`,
    evidence: { mismatched: mismatched.join(',') || null },
  });

  // Terminal = deduped (projected into the feed) or duplicate (correctly kept out of it).
  const weekAgo = input.now.getTime() - 7 * 86_400_000;
  const notProjected = input.written.filter((id) => {
    const s = input.stored.get(id);
    if (!s) return true;
    if (s.status === 'duplicate') return false;
    if (s.status !== 'deduped') return true;
    const inWindow = s.publishedAt === null || Date.parse(s.publishedAt) >= weekAgo;
    return inWindow && !input.feedIds.has(id);
  });
  checks.push({
    id: 'written_in_feed',
    passed: notProjected.length === 0,
    summary:
      notProjected.length === 0
        ? 'Every written item reached the feed (or was correctly marked duplicate): the feed is fresh again.'
        : `${notProjected.length} written items have not reached the feed: scores saved, but the dedup/projection stage is not moving.`,
    evidence: { not_projected: notProjected.join(',') || null },
  });

  return { phase: 'post_commit', passed: checks.every((c) => c.passed), checks };
}
