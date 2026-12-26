// The decision table. Code diagnoses, never a model: four typed checks with
// fixed thresholds, each recording the evidence it compared, then an ordered
// table whose first matching row names the state. Pure functions only, so the
// whole diagnosis is reproducible from the logged observation.

import type { Thresholds } from './config.ts';
import type { CheckId, CheckOutcome, CheckResult, Diagnosis, Observation, PipelineState } from './domain.ts';
import { latestSlotAtOrBefore, MINUTE_MS, minutesBetween } from './time.ts';

const t = (iso: string): Date => new Date(iso);

/** The latest slot whose collection should be visible at `at`: slot + grace <= at. */
export function expectedSlot(at: Date, th: Thresholds): Date {
  return latestSlotAtOrBefore(new Date(at.getTime() - th.collectionGraceMin * MINUTE_MS), th.collectionSlots, th.timezone);
}

export function checkCollectionFreshness(obs: Observation, th: Thresholds): CheckResult {
  const thresholds = { tolerance_min: th.collectionToleranceMin, grace_min: th.collectionGraceMin };
  const base = { id: 'collection_freshness' as const, thresholds };
  if (!obs.api.reachable) {
    return { ...base, outcome: 'unknown', summary: 'Horizon API unreachable, collection time unknown.', evidence: { api_error: obs.api.error, expected_slot: obs.expectedSlot } };
  }
  if (obs.lastCollectionAt === null) {
    return { ...base, outcome: 'unknown', summary: 'No item with a fetch time was visible.', evidence: { last_collection_at: null, expected_slot: obs.expectedSlot } };
  }
  const slot = t(obs.expectedSlot);
  const last = t(obs.lastCollectionAt);
  const lagMin = minutesBetween(last, slot);
  const evidence = { last_collection_at: obs.lastCollectionAt, expected_slot: obs.expectedSlot, lag_min: Math.max(0, lagMin) };
  if (last.getTime() >= slot.getTime() - th.collectionToleranceMin * MINUTE_MS) {
    return { ...base, outcome: 'pass', summary: 'The newest fetch covers the latest due collection slot.', evidence };
  }
  return { ...base, outcome: 'fail', summary: `The newest fetch is ${lagMin} min older than the due collection slot.`, evidence };
}

export function checkUnscoredAge(obs: Observation, th: Thresholds): CheckResult {
  const thresholds = { max_unscored_age_min: th.maxUnscoredAgeMin };
  const base = { id: 'unscored_age' as const, thresholds };
  const p = obs.pending;
  if (!obs.api.reachable || p === null) {
    return { ...base, outcome: 'unknown', summary: 'The scoring queue could not be read.', evidence: { method: p?.method ?? null } };
  }
  const evidence = { method: p.method, pending: p.count, truncated: p.truncated, oldest_fetched_at: p.oldestFetchedAt };
  if (p.count === 0) {
    return { ...base, outcome: 'pass', summary: 'No collected item is waiting for a score.', evidence: { ...evidence, oldest_age_min: null } };
  }
  if (p.oldestFetchedAt === null) {
    return { ...base, outcome: 'unknown', summary: `${p.count} items wait, but their fetch time could not be read.`, evidence: { ...evidence, oldest_age_min: null } };
  }
  const age = minutesBetween(t(p.oldestFetchedAt), t(obs.observedAt));
  const ev = { ...evidence, oldest_age_min: age };
  if (age <= th.maxUnscoredAgeMin) {
    return { ...base, outcome: 'pass', summary: `${p.count} items wait; the oldest is ${age} min old, within the limit.`, evidence: ev };
  }
  return { ...base, outcome: 'fail', summary: `${p.count} items wait; the oldest has been unscored for ${age} min.`, evidence: ev };
}

export function checkQueueTrend(obs: Observation): CheckResult {
  const base = { id: 'queue_trend' as const, thresholds: { min_samples: 2 } };
  const s = obs.queueSamples;
  const first = s[0];
  const last = s[s.length - 1];
  if (!obs.api.reachable || s.length < 2 || first === undefined || last === undefined) {
    return { ...base, outcome: 'unknown', summary: 'Fewer than two queue samples, trend unknown.', evidence: { samples: s.length } };
  }
  const windowSec = Math.round((t(last.at).getTime() - t(first.at).getTime()) / 1000);
  const evidence = { first_depth: first.depth, last_depth: last.depth, delta: last.depth - first.depth, window_sec: windowSec, samples: s.length };
  if (last.depth === 0) {
    return { ...base, outcome: 'pass', summary: 'The queue is empty.', evidence };
  }
  if (last.depth < first.depth) {
    return { ...base, outcome: 'pass', summary: `The queue is draining (${first.depth} to ${last.depth} in ${windowSec} s).`, evidence };
  }
  return { ...base, outcome: 'fail', summary: `The queue is not draining (${first.depth} to ${last.depth} in ${windowSec} s).`, evidence };
}

export function checkScorerHeartbeat(obs: Observation, th: Thresholds): CheckResult {
  const base = { id: 'scorer_heartbeat' as const, thresholds: { heartbeat_max_lag_min: th.heartbeatMaxLagMin } };
  const p = obs.pending;
  if (!obs.api.reachable || p === null) {
    return { ...base, outcome: 'unknown', summary: 'The scoring queue could not be read.', evidence: { newest_scored_at: obs.newestScoredAt } };
  }
  if (p.count === 0) {
    return { ...base, outcome: 'pass', summary: 'Nothing is waiting, so the scorer has nothing to prove.', evidence: { newest_scored_at: obs.newestScoredAt, pending: 0 } };
  }
  if (obs.newestScoredAt === null) {
    return { ...base, outcome: 'fail', summary: 'Items wait and no score time is visible at all.', evidence: { newest_scored_at: null, pending: p.count } };
  }
  const lag = minutesBetween(t(obs.newestScoredAt), t(obs.observedAt));
  const scoredSinceOldest = p.oldestFetchedAt !== null && t(obs.newestScoredAt).getTime() >= t(p.oldestFetchedAt).getTime();
  const evidence = { newest_scored_at: obs.newestScoredAt, lag_min: lag, pending: p.count, scored_since_oldest_pending: scoredSinceOldest };
  if (lag <= th.heartbeatMaxLagMin || scoredSinceOldest) {
    return { ...base, outcome: 'pass', summary: `The scorer produced a score ${lag} min ago.`, evidence };
  }
  return { ...base, outcome: 'fail', summary: `No score in ${lag} min while ${p.count} items wait.`, evidence };
}

export function runChecks(obs: Observation, th: Thresholds): CheckResult[] {
  return [checkCollectionFreshness(obs, th), checkUnscoredAge(obs, th), checkQueueTrend(obs), checkScorerHeartbeat(obs, th)];
}

export type Outcomes = Readonly<Record<CheckId, CheckOutcome>>;

export interface DecisionRow {
  readonly id: string;
  /** The row condition, in words, as published in the control room and README. */
  readonly when: string;
  readonly state: PipelineState;
  readonly why: string;
  readonly matches: (o: Outcomes) => boolean;
}

/** Ordered: the first matching row wins. Exported as data so the control room can publish it. */
export const DECISION_TABLE: readonly DecisionRow[] = [
  {
    id: 'R1',
    when: 'collection_freshness is unknown',
    state: 'indeterminado',
    why: 'Without collection timestamps nothing else can be judged; Farol refuses to guess.',
    matches: (o) => o.collection_freshness === 'unknown',
  },
  {
    id: 'R2',
    when: 'collection_freshness fails',
    state: 'coleta_parada',
    why: 'The collector missed its slot. This is outside the repair allowlist, so Farol escalates.',
    matches: (o) => o.collection_freshness === 'fail',
  },
  {
    id: 'R3',
    when: 'unscored_age passes and scorer_heartbeat passes',
    state: 'saudavel',
    why: 'Fresh collection, nothing old waiting, scorer alive.',
    matches: (o) => o.unscored_age === 'pass' && o.scorer_heartbeat === 'pass',
  },
  {
    id: 'R4',
    when: 'queue_trend passes (draining) and scorer_heartbeat passes',
    state: 'saudavel',
    why: 'Old items wait but the scorer is alive and draining them; intervening would only race it.',
    matches: (o) => o.queue_trend === 'pass' && o.scorer_heartbeat === 'pass',
  },
  {
    id: 'R5',
    when: '(unscored_age fails or scorer_heartbeat fails) and queue_trend fails',
    state: 'fila_pontuacao_travada',
    why: 'Collection is fresh but scoring is not keeping up and the queue is not draining. Repairable.',
    matches: (o) => (o.unscored_age === 'fail' || o.scorer_heartbeat === 'fail') && o.queue_trend === 'fail',
  },
  {
    id: 'R6',
    when: 'anything else',
    state: 'indeterminado',
    why: 'Mixed or missing evidence. Farol does not act on a guess.',
    matches: () => true,
  },
];

export function outcomesOf(checks: readonly CheckResult[]): Outcomes {
  const get = (id: CheckId): CheckOutcome => checks.find((c) => c.id === id)?.outcome ?? 'unknown';
  return {
    collection_freshness: get('collection_freshness'),
    unscored_age: get('unscored_age'),
    queue_trend: get('queue_trend'),
    scorer_heartbeat: get('scorer_heartbeat'),
  };
}

export function decide(checks: readonly CheckResult[], decidedAt: Date): Diagnosis {
  const o = outcomesOf(checks);
  const row = DECISION_TABLE.find((r) => r.matches(o));
  if (!row) throw new Error('decision table has no fallback row');
  return {
    state: row.state,
    ruleId: row.id,
    rule: `${row.when}: ${row.why}`,
    checks,
    repairable: row.state === 'fila_pontuacao_travada',
    decidedAt: decidedAt.toISOString(),
  };
}

export function diagnose(obs: Observation, th: Thresholds): Diagnosis {
  return decide(runChecks(obs, th), t(obs.observedAt));
}
