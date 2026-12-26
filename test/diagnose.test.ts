import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CheckOutcome } from '../src/domain.ts';
import {
  checkCollectionFreshness,
  checkQueueTrend,
  checkScorerHeartbeat,
  checkUnscoredAge,
  decide,
  DECISION_TABLE,
  diagnose,
  expectedSlot,
  outcomesOf,
  type Outcomes,
} from '../src/diagnose.ts';
import { healthyObservation, iso, minutesBefore, pending, samples, TH } from './helpers.ts';

const AT = iso('2026-12-26T12:00:00Z');

describe('expectedSlot (America/Sao_Paulo, slots 07:30 and 16:30, grace 45 min)', () => {
  it('is the 07:30 slot at 09:00 local', () => {
    assert.equal(expectedSlot(new Date('2026-12-26T12:00:00Z'), TH).toISOString(), '2026-12-26T10:30:00.000Z');
  });
  it('is still the previous evening slot until 08:15 local (grace)', () => {
    assert.equal(expectedSlot(new Date('2026-12-26T11:14:00Z'), TH).toISOString(), '2026-12-25T19:30:00.000Z');
    assert.equal(expectedSlot(new Date('2026-12-26T11:15:00Z'), TH).toISOString(), '2026-12-26T10:30:00.000Z');
  });
  it('is yesterday 16:30 for a wake at 06:45 local (before the morning slot)', () => {
    assert.equal(expectedSlot(new Date('2026-12-26T09:45:00Z'), TH).toISOString(), '2026-12-25T19:30:00.000Z');
  });
  it('crosses the year boundary', () => {
    assert.equal(expectedSlot(new Date('2027-01-01T05:00:00Z'), TH).toISOString(), '2026-12-31T19:30:00.000Z');
  });
});

describe('check: collection_freshness', () => {
  it('passes when the newest fetch is at the due slot', () => {
    const r = checkCollectionFreshness(healthyObservation(), TH);
    assert.equal(r.outcome, 'pass');
    assert.equal(r.evidence['expected_slot'], iso('2026-12-26T10:30:00Z'));
  });
  it('passes at exactly the tolerance edge and fails one minute past it', () => {
    const edge = minutesBefore(iso('2026-12-26T10:30:00Z'), TH.collectionToleranceMin);
    assert.equal(checkCollectionFreshness(healthyObservation({ lastCollectionAt: edge }), TH).outcome, 'pass');
    const past = minutesBefore(edge, 1);
    const r = checkCollectionFreshness(healthyObservation({ lastCollectionAt: past }), TH);
    assert.equal(r.outcome, 'fail');
    assert.equal(r.evidence['lag_min'], TH.collectionToleranceMin + 1);
  });
  it('fails when the newest fetch is from the previous evening', () => {
    const r = checkCollectionFreshness(healthyObservation({ lastCollectionAt: iso('2026-12-25T19:30:02Z') }), TH);
    assert.equal(r.outcome, 'fail');
    assert.match(r.summary, /older than the due collection slot/);
  });
  it('is unknown when the API is unreachable or no fetch time is visible', () => {
    const down = healthyObservation({ api: { reachable: false, error: 'HTTP 503', firstResponseMs: null, coldStart: false, adminError: null } });
    assert.equal(checkCollectionFreshness(down, TH).outcome, 'unknown');
    assert.equal(checkCollectionFreshness(healthyObservation({ lastCollectionAt: null }), TH).outcome, 'unknown');
  });
});

describe('check: unscored_age', () => {
  it('passes with an empty queue', () => {
    assert.equal(checkUnscoredAge(healthyObservation(), TH).outcome, 'pass');
  });
  it('passes at the age limit and fails just past it', () => {
    const atLimit = healthyObservation({ pending: pending(3, minutesBefore(AT, TH.maxUnscoredAgeMin)) });
    assert.equal(checkUnscoredAge(atLimit, TH).outcome, 'pass');
    const past = healthyObservation({ pending: pending(3, minutesBefore(AT, TH.maxUnscoredAgeMin + 0.5)) });
    const r = checkUnscoredAge(past, TH);
    assert.equal(r.outcome, 'fail');
    assert.equal(r.evidence['oldest_age_min'], TH.maxUnscoredAgeMin + 0.5);
    assert.equal(r.evidence['pending'], 3);
  });
  it('is unknown when items wait but their fetch time is unreadable, or the queue is unreadable', () => {
    assert.equal(checkUnscoredAge(healthyObservation({ pending: pending(4, null) }), TH).outcome, 'unknown');
    assert.equal(checkUnscoredAge(healthyObservation({ pending: null }), TH).outcome, 'unknown');
  });
  it('records which method read the queue', () => {
    const r = checkUnscoredAge(healthyObservation({ pending: pending(0, null, 'public-scan') }), TH);
    assert.equal(r.evidence['method'], 'public-scan');
  });
});

describe('check: queue_trend', () => {
  it('passes when empty or draining, fails when flat or growing', () => {
    assert.equal(checkQueueTrend(healthyObservation({ queueSamples: samples(AT, [0, 0]) })).outcome, 'pass');
    assert.equal(checkQueueTrend(healthyObservation({ queueSamples: samples(AT, [9, 4]) })).outcome, 'pass');
    const flat = checkQueueTrend(healthyObservation({ queueSamples: samples(AT, [9, 9]) }));
    assert.equal(flat.outcome, 'fail');
    assert.equal(flat.evidence['delta'], 0);
    assert.equal(flat.evidence['window_sec'], 60);
    assert.equal(checkQueueTrend(healthyObservation({ queueSamples: samples(AT, [9, 12]) })).outcome, 'fail');
  });
  it('is unknown with fewer than two samples', () => {
    assert.equal(checkQueueTrend(healthyObservation({ queueSamples: samples(AT, [5]) })).outcome, 'unknown');
  });
});

describe('check: scorer_heartbeat', () => {
  it('passes with nothing waiting', () => {
    assert.equal(checkScorerHeartbeat(healthyObservation(), TH).outcome, 'pass');
  });
  it('fails when items wait and the newest score is older than the lag limit and older than the oldest item', () => {
    const obs = healthyObservation({
      pending: pending(6, minutesBefore(AT, 90)),
      newestScoredAt: minutesBefore(AT, 200),
    });
    const r = checkScorerHeartbeat(obs, TH);
    assert.equal(r.outcome, 'fail');
    assert.equal(r.evidence['scored_since_oldest_pending'], false);
  });
  it('passes when the scorer produced a score after the oldest waiting item arrived', () => {
    const obs = healthyObservation({
      pending: pending(6, minutesBefore(AT, 90)),
      newestScoredAt: minutesBefore(AT, 80),
    });
    assert.equal(checkScorerHeartbeat(obs, TH).outcome, 'pass');
  });
  it('fails when items wait and no score time is visible', () => {
    assert.equal(checkScorerHeartbeat(healthyObservation({ pending: pending(2, AT), newestScoredAt: null }), TH).outcome, 'fail');
  });
});

describe('decision table', () => {
  it('ends with a catch-all row, so every combination decides', () => {
    const last = DECISION_TABLE[DECISION_TABLE.length - 1];
    assert.ok(last);
    assert.equal(last.id, 'R6');
    const values: CheckOutcome[] = ['pass', 'fail', 'unknown'];
    for (const a of values) for (const b of values) for (const c of values) for (const d of values) {
      const o: Outcomes = { collection_freshness: a, unscored_age: b, queue_trend: c, scorer_heartbeat: d };
      assert.ok(DECISION_TABLE.some((r) => r.matches(o)));
    }
  });

  it('only ever marks fila_pontuacao_travada as repairable (the allowlist)', () => {
    const values: CheckOutcome[] = ['pass', 'fail', 'unknown'];
    for (const a of values) for (const b of values) for (const c of values) for (const d of values) {
      const checks = (
        [['collection_freshness', a], ['unscored_age', b], ['queue_trend', c], ['scorer_heartbeat', d]] as const
      ).map(([id, outcome]) => ({ id, outcome, summary: '', evidence: {}, thresholds: {} }));
      const dx = decide(checks, new Date(AT));
      assert.equal(dx.repairable, dx.state === 'fila_pontuacao_travada');
      if (a === 'unknown') assert.equal(dx.state, 'indeterminado', 'R1 must win when collection is unknown');
      if (a === 'fail') assert.equal(dx.state, 'coleta_parada', 'R2 must win when collection fails');
    }
  });

  it('diagnoses a healthy pipeline as saudavel by R3', () => {
    const dx = diagnose(healthyObservation(), TH);
    assert.equal(dx.state, 'saudavel');
    assert.equal(dx.ruleId, 'R3');
    assert.equal(dx.checks.length, 4);
  });

  it('diagnoses a stalled scorer as fila_pontuacao_travada by R5, with the discriminating evidence', () => {
    const dx = diagnose(
      healthyObservation({
        pending: pending(12, minutesBefore(AT, 75)),
        newestScoredAt: minutesBefore(AT, 76),
        queueSamples: samples(AT, [12, 12]),
      }),
      TH,
    );
    assert.equal(dx.state, 'fila_pontuacao_travada');
    assert.equal(dx.ruleId, 'R5');
    assert.equal(dx.repairable, true);
    const o = outcomesOf(dx.checks);
    assert.equal(o.collection_freshness, 'pass', 'collection is fresh: this is not a collection stall');
    assert.equal(o.unscored_age, 'fail');
    assert.equal(o.queue_trend, 'fail');
  });

  it('diagnoses a stalled collector as coleta_parada by R2 even when the scoring queue is also old', () => {
    const dx = diagnose(
      healthyObservation({
        lastCollectionAt: iso('2026-12-25T19:30:01Z'),
        pending: pending(5, iso('2026-12-25T19:30:01Z')),
        queueSamples: samples(AT, [5, 5]),
      }),
      TH,
    );
    assert.equal(dx.state, 'coleta_parada');
    assert.equal(dx.ruleId, 'R2');
    assert.equal(dx.repairable, false);
  });

  it('does not intervene while the scorer is draining an old backlog (R4)', () => {
    const dx = diagnose(
      healthyObservation({
        pending: pending(8, minutesBefore(AT, 70)),
        newestScoredAt: minutesBefore(AT, 1),
        queueSamples: samples(AT, [14, 8]),
      }),
      TH,
    );
    assert.equal(dx.state, 'saudavel');
    assert.equal(dx.ruleId, 'R4');
  });

  it('refuses to guess when the API is down (R1) or the evidence is mixed (R6)', () => {
    const down = diagnose(healthyObservation({ api: { reachable: false, error: 'timeout', firstResponseMs: null, coldStart: false, adminError: null } }), TH);
    assert.equal(down.state, 'indeterminado');
    assert.equal(down.ruleId, 'R1');
    const mixed = diagnose(
      healthyObservation({ pending: pending(4, minutesBefore(AT, 90)), newestScoredAt: minutesBefore(AT, 100), queueSamples: samples(AT, [4]) }),
      TH,
    );
    assert.equal(mixed.state, 'indeterminado');
    assert.equal(mixed.ruleId, 'R6');
  });

  it('is deterministic: same observation, same diagnosis', () => {
    const obs = healthyObservation({ pending: pending(12, minutesBefore(AT, 75)), queueSamples: samples(AT, [12, 12]), newestScoredAt: minutesBefore(AT, 80) });
    assert.deepEqual(diagnose(obs, TH), diagnose(obs, TH));
  });
});
