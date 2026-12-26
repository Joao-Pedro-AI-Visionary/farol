// The observer turns Horizon reads into an Observation, the only input of the
// decision table. It reads the scoring queue two ways:
//   admin       – GET /api/pipeline/pending-scores (authoritative), plus the
//                 public item detail of the oldest and newest pending ids for
//                 their fetch times;
//   public-scan – probe the public item detail of ids above the newest feed
//                 item (ids are sequential, with gaps), stopping after a run of
//                 misses. Heuristic: it cannot see a raw item older than the
//                 newest projected one. Every Observation records the method.

import type { ObserveConfig, Thresholds } from './config.ts';
import { expectedSlot } from './diagnose.ts';
import type { DataSource, Observation, PendingView, QueueSample } from './domain.ts';
import type { HorizonAdmin } from './horizon/admin.ts';
import type { HorizonReader } from './horizon/reader.ts';
import type { ItemDetail } from './horizon/wire.ts';
import type { HttpClient } from './http.ts';
import type { Logger } from './log.ts';
import type { Clock } from './time.ts';

export interface ObserveDeps {
  readonly source: DataSource;
  readonly reader: HorizonReader;
  readonly admin: HorizonAdmin | null;
  readonly http: HttpClient;
  readonly thresholds: Thresholds;
  readonly config: ObserveConfig;
  readonly clock: Clock;
  readonly log: Logger;
}

interface QueueRead {
  readonly pending: PendingView;
  readonly details: readonly ItemDetail[];
  readonly awaitingProjection: number | null;
}

const maxIso = (values: readonly (string | null | undefined)[]): string | null => {
  let best: string | null = null;
  for (const v of values) {
    if (v && (best === null || Date.parse(v) > Date.parse(best))) best = v;
  }
  return best === null ? null : new Date(best).toISOString();
};

async function scanAbove(reader: HorizonReader, newestId: number, cfg: ObserveConfig): Promise<ItemDetail[]> {
  const found: ItemDetail[] = [];
  let misses = 0;
  let probed = 0;
  let next = newestId + 1;
  const batch = 5;
  while (probed < cfg.scanMaxProbes && misses < cfg.scanMissLimit) {
    const ids = Array.from({ length: Math.min(batch, cfg.scanMaxProbes - probed) }, (_, i) => next + i);
    const results = await Promise.all(ids.map((id) => reader.item(id)));
    for (const r of results) {
      probed++;
      if (r === null) {
        misses++;
        if (misses >= cfg.scanMissLimit) break;
      } else {
        misses = 0;
        found.push(r);
      }
    }
    next += ids.length;
  }
  return found;
}

async function readQueue(deps: ObserveDeps, newestFeedId: number, adminFailure: { error: string | null }): Promise<QueueRead> {
  if (deps.admin && adminFailure.error === null) {
    let listed;
    try {
      listed = await deps.admin.listPending(100);
    } catch (err) {
      adminFailure.error = err instanceof Error ? err.message : String(err);
      deps.log.warn('admin queue read failed, falling back to the public scan', { error: adminFailure.error });
      return readQueue(deps, newestFeedId, adminFailure);
    }
    const ids = listed.map((p) => p.id).sort((a, b) => a - b);
    const lookups = [...new Set([ids[0], ids[ids.length - 1]].filter((v): v is number => v !== undefined))];
    const details = (await Promise.all(lookups.map((id) => deps.reader.item(id)))).filter((d): d is ItemDetail => d !== null);
    const oldest = ids[0] === undefined ? null : (details.find((d) => d.id === ids[0])?.fetched_at ?? null);
    return {
      pending: { method: 'admin', count: ids.length, oldestFetchedAt: oldest ? new Date(oldest).toISOString() : null, itemIds: ids, truncated: ids.length >= 100 },
      details,
      awaitingProjection: null,
    };
  }
  const scanned = await scanAbove(deps.reader, newestFeedId, deps.config);
  const raw = scanned.filter((d) => d.status === 'raw').sort((a, b) => a.id - b.id);
  const oldest = raw.reduce<string | null>((acc, d) => (acc === null || Date.parse(d.fetched_at) < Date.parse(acc) ? d.fetched_at : acc), null);
  return {
    pending: {
      method: 'public-scan',
      count: raw.length,
      oldestFetchedAt: oldest ? new Date(oldest).toISOString() : null,
      itemIds: raw.map((d) => d.id),
      truncated: scanned.length >= deps.config.scanMaxProbes,
    },
    details: scanned,
    awaitingProjection: scanned.filter((d) => d.status === 'scored').length,
  };
}

export async function observe(deps: ObserveDeps): Promise<Observation> {
  const { reader, clock, log, thresholds } = deps;
  const startCount = deps.http.count;
  const startedAt = clock.now();
  const base = {
    source: deps.source,
    baseUrl: reader.baseUrl,
    expectedSlot: expectedSlot(startedAt, thresholds).toISOString(),
  };

  const unreachable = (error: string, firstResponseMs: number | null): Observation => ({
    ...base,
    observedAt: clock.now().toISOString(),
    api: { reachable: false, error, firstResponseMs, coldStart: false, adminError: null },
    lastCollectionAt: null,
    newestScoredAt: null,
    newestFeedItemId: null,
    awaitingProjection: null,
    pending: null,
    queueSamples: [],
    httpRequests: deps.http.count - startCount,
  });

  let firstMs: number;
  let feed: Awaited<ReturnType<HorizonReader['feedRecent']>>;
  try {
    const t0 = Date.now();
    feed = await reader.feedRecent(100);
    firstMs = Date.now() - t0;
    if (firstMs > deps.config.coldStartMs && deps.config.coldStartSettleSec > 0) {
      log.info('cold start detected, letting a boot catch-up collection land', { first_ms: firstMs, settle_sec: deps.config.coldStartSettleSec });
      await clock.sleep(deps.config.coldStartSettleSec * 1000);
      feed = await reader.feedRecent(100);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn('horizon unreachable', { error: msg });
    return unreachable(msg, null);
  }

  try {
    const newestFeedId = feed.items.reduce((m, it) => Math.max(m, it.item_id), 0);
    const newest = newestFeedId > 0 ? await reader.item(newestFeedId) : null;

    const adminFailure: { error: string | null } = { error: null };
    const samples: QueueSample[] = [];
    const first = await readQueue(deps, newestFeedId, adminFailure);
    samples.push({ at: clock.now().toISOString(), depth: first.pending.count });
    if (deps.config.trendWindowSec > 0) {
      await clock.sleep(deps.config.trendWindowSec * 1000);
    }
    const last = await readQueue(deps, newestFeedId, adminFailure);
    samples.push({ at: clock.now().toISOString(), depth: last.pending.count });

    const allDetails = [newest, ...first.details, ...last.details].filter((d): d is ItemDetail => d !== null);
    return {
      ...base,
      observedAt: clock.now().toISOString(),
      api: { reachable: true, error: null, firstResponseMs: firstMs, coldStart: firstMs > deps.config.coldStartMs, adminError: adminFailure.error },
      lastCollectionAt: maxIso(allDetails.map((d) => d.fetched_at)),
      newestScoredAt: maxIso(allDetails.map((d) => d.scored_at)),
      newestFeedItemId: newestFeedId > 0 ? newestFeedId : null,
      awaitingProjection: last.awaitingProjection,
      pending: last.pending,
      queueSamples: samples,
      httpRequests: deps.http.count - startCount,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn('observation failed mid-way', { error: msg });
    return unreachable(msg, firstMs);
  }
}
