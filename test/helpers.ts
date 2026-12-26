import { loadConfig, type Thresholds } from '../src/config.ts';
import type { Observation, PendingView, QueueSample } from '../src/domain.ts';

export const TH: Thresholds = loadConfig({}).thresholds;

export const iso = (s: string): string => new Date(s).toISOString();

export function minutesBefore(at: string, min: number): string {
  return new Date(new Date(at).getTime() - min * 60_000).toISOString();
}

export function pending(count: number, oldestFetchedAt: string | null, method: PendingView['method'] = 'admin'): PendingView {
  return { method, count, oldestFetchedAt, itemIds: Array.from({ length: count }, (_, i) => 1000 + i), truncated: false };
}

export function samples(at: string, depths: readonly number[], gapSec = 60): QueueSample[] {
  const start = new Date(at).getTime() - (depths.length - 1) * gapSec * 1000;
  return depths.map((depth, i) => ({ at: new Date(start + i * gapSec * 1000).toISOString(), depth }));
}

/** A healthy observation at 2026-12-26 09:00 São Paulo (12:00Z): 07:30 collection landed and was scored. */
export function healthyObservation(overrides: Partial<Observation> = {}): Observation {
  const observedAt = iso('2026-12-26T12:00:00Z');
  return {
    source: 'SAMPLE',
    baseUrl: 'http://sample.invalid',
    observedAt,
    api: { reachable: true, error: null, firstResponseMs: 300, coldStart: false, adminError: null },
    expectedSlot: iso('2026-12-26T10:30:00Z'),
    lastCollectionAt: iso('2026-12-26T10:30:01Z'),
    newestScoredAt: iso('2026-12-26T10:30:09Z'),
    newestFeedItemId: 2351,
    awaitingProjection: 0,
    pending: pending(0, null),
    queueSamples: samples(observedAt, [0, 0]),
    httpRequests: 5,
    ...overrides,
  };
}
